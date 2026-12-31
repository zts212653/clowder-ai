// Dedicated per-request E2EE binary WebSocket streaming channel for direct LAN tunnels.
// Mirrors internal/relay/lan_stream.go byte-for-byte: 256 KiB binary AES-256-GCM chunks,
// zero base64 inflation, constant-memory FormData/Blob streaming, and zero blocking of control/SSE.

import { b64StdEncode, type BrowserStreamCipher } from "./relayCrypto.ts";
import {
  randomId,
  td,
  te,
  type LiveSession,
  type TunneledResponse,
} from "./relayClientHelpers.ts";
import { tr } from "./i18n.ts";

export const STREAM_FLAG_DATA = 0x00;
export const STREAM_FLAG_EOF = 0x01;
export const STREAM_FLAG_META = 0x02;
export const DIRECT_STREAM_CHUNK_BYTES = 256 * 1024;
export const STREAM_BLOB_FOLD_BYTES = 4 * 1024 * 1024;
const WS_HIGH_WATER_BYTES = 2 * 1024 * 1024;
const STREAM_IDLE_TIMEOUT_MS = 60_000;
const sessionStreamSeq = new WeakMap<LiveSession, number>();

function nextDirectStreamId(sess: LiveSession): string {
  const next = (sessionStreamSeq.get(sess) ?? 0) + 1;
  sessionStreamSeq.set(sess, next);
  return `${next}-${randomId("st")}`;
}

export class DirectStreamUnsupportedError extends Error {
  readonly fallbackAllowed = true;
  constructor(message: string) {
    super(message);
    this.name = "DirectStreamUnsupportedError";
  }
}

export function buildLanStreamWSURL(addr: string, pageProtocol?: string): string | null {
  const clean = addr.trim();
  if (!clean) return null;
  const proto =
    pageProtocol ?? (typeof window !== "undefined" ? window.location.protocol : "http:");
  if (proto === "https:") return null;
  return `ws://${clean}/friends/v1/tunnel/stream`;
}

export function shouldUseDirectLanStream(
  init?: RequestInit & { stream?: boolean },
): boolean {
  if (init?.stream) return true;
  const body = init?.body;
  if (body == null) return false;
  if (typeof FormData !== "undefined" && body instanceof FormData) return true;
  if (typeof Blob !== "undefined" && body instanceof Blob) return true;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    return body.byteLength > 256 * 1024;
  }
  if (typeof body === "string") {
    return body.length > 256 * 1024;
  }
  return false;
}

function escapeMultipartQuoted(raw: string): string {
  return raw.replace(/[\r\n]/g, " ").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function waitForSendDrain(ws: WebSocket, onProgress?: () => void): Promise<void> {
  if (ws.bufferedAmount <= WS_HIGH_WATER_BYTES) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let prevBuffered = ws.bufferedAmount;
    const check = () => {
      if (ws.readyState !== WebSocket.OPEN) {
        reject(new Error(tr("局域网直连传输中断", "Direct LAN stream interrupted")));
        return;
      }
      if (ws.bufferedAmount < prevBuffered) {
        prevBuffered = ws.bufferedAmount;
        onProgress?.();
      }
      if (ws.bufferedAmount <= WS_HIGH_WATER_BYTES) {
        resolve();
        return;
      }
      setTimeout(check, 10);
    };
    setTimeout(check, 10);
  });
}

async function sendChunk(
  ws: WebSocket,
  sc: BrowserStreamCipher,
  data: Uint8Array,
  onProgress?: () => void,
): Promise<void> {
  for (let off = 0; off < data.byteLength; off += DIRECT_STREAM_CHUNK_BYTES) {
    if (ws.readyState !== WebSocket.OPEN) {
      throw new Error(tr("局域网直连传输中断", "Direct LAN stream interrupted"));
    }
    await waitForSendDrain(ws, onProgress);
    const slice = data.subarray(off, Math.min(off + DIRECT_STREAM_CHUNK_BYTES, data.byteLength));
    const frame = await sc.sealBinaryFrame(STREAM_FLAG_DATA, slice);
    ws.send(frame);
    onProgress?.();
  }
}

async function streamBlobChunks(
  ws: WebSocket,
  sc: BrowserStreamCipher,
  blob: Blob,
  onProgress?: () => void,
): Promise<void> {
  for (let off = 0; off < blob.size; off += DIRECT_STREAM_CHUNK_BYTES) {
    if (ws.readyState !== WebSocket.OPEN) {
      throw new Error(tr("局域网直连传输中断", "Direct LAN stream interrupted"));
    }
    await waitForSendDrain(ws, onProgress);
    const end = Math.min(off + DIRECT_STREAM_CHUNK_BYTES, blob.size);
    const buf = new Uint8Array(await blob.slice(off, end).arrayBuffer());
    const frame = await sc.sealBinaryFrame(STREAM_FLAG_DATA, buf);
    ws.send(frame);
    onProgress?.();
  }
}

async function streamBodyPayload(
  ws: WebSocket,
  sc: BrowserStreamCipher,
  body: BodyInit,
  multipartBoundary?: string,
  onProgress?: () => void,
): Promise<void> {
  if (typeof FormData !== "undefined" && body instanceof FormData && multipartBoundary) {
    const crlf = te.encode("\r\n");
    for (const [key, value] of body.entries()) {
      const safeName = escapeMultipartQuoted(key);
      if (typeof value === "string") {
        const part = te.encode(
          `--${multipartBoundary}\r\nContent-Disposition: form-data; name="${safeName}"\r\n\r\n${value}\r\n`,
        );
        await sendChunk(ws, sc, part, onProgress);
      } else {
        const filename = escapeMultipartQuoted(
          "name" in value && typeof value.name === "string" && value.name ? value.name : "file",
        );
        const ct = (value.type || "application/octet-stream").replace(/[\r\n]/g, "");
        const header = te.encode(
          `--${multipartBoundary}\r\nContent-Disposition: form-data; name="${safeName}"; filename="${filename}"\r\nContent-Type: ${ct}\r\n\r\n`,
        );
        await sendChunk(ws, sc, header, onProgress);
        await streamBlobChunks(ws, sc, value, onProgress);
        await sendChunk(ws, sc, crlf, onProgress);
      }
    }
    await sendChunk(ws, sc, te.encode(`--${multipartBoundary}--\r\n`), onProgress);
  } else if (typeof Blob !== "undefined" && body instanceof Blob) {
    await streamBlobChunks(ws, sc, body, onProgress);
  } else if (typeof body === "string") {
    await sendChunk(ws, sc, te.encode(body), onProgress);
  } else if (body instanceof Uint8Array) {
    await sendChunk(ws, sc, body, onProgress);
  } else if (body instanceof ArrayBuffer) {
    await sendChunk(ws, sc, new Uint8Array(body), onProgress);
  } else if (ArrayBuffer.isView(body)) {
    await sendChunk(ws, sc, new Uint8Array(body.buffer, body.byteOffset, body.byteLength), onProgress);
  }
  const eofFrame = await sc.sealBinaryFrame(STREAM_FLAG_EOF, new Uint8Array(0));
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(eofFrame);
    onProgress?.();
  }
}

function concatChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(totalBytes);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

export class StreamBlobAccumulator {
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private blobs: Blob[] = [];
  private folded = false;
  private cachedBlob: Blob | null = null;
  private cachedBytes: Uint8Array | null = null;
  private readonly allowFold: boolean;
  private readonly foldThreshold: number;

  constructor(allowFold: boolean, foldThreshold = STREAM_BLOB_FOLD_BYTES) {
    this.allowFold = allowFold;
    this.foldThreshold = foldThreshold;
  }

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.pending.push(chunk);
    this.pendingBytes += chunk.byteLength;
    if (this.allowFold && this.pendingBytes >= this.foldThreshold) {
      this.blobs.push(new Blob(this.pending as BlobPart[]));
      this.pending.length = 0;
      this.pendingBytes = 0;
      this.folded = true;
    }
  }

  get pendingChunkCount(): number {
    return this.pending.length;
  }

  get pendingByteLength(): number {
    return this.pendingBytes;
  }

  finalize(defaultMime = "application/octet-stream"): void {
    if (!this.folded) return;
    if (this.pending.length > 0) {
      this.blobs.push(new Blob(this.pending as BlobPart[]));
      this.pending.length = 0;
      this.pendingBytes = 0;
    }
    this.cachedBlob = new Blob(this.blobs, { type: defaultMime });
    this.blobs.length = 0;
  }

  toBlob(mimeType?: string): Blob {
    const mime = mimeType || "application/octet-stream";
    if (this.cachedBlob) {
      return this.cachedBlob.type === mime
        ? this.cachedBlob
        : this.cachedBlob.slice(0, this.cachedBlob.size, mime);
    }
    const parts: BlobPart[] = [...this.blobs, ...(this.pending as BlobPart[])];
    this.blobs.length = 0;
    this.pending.length = 0;
    this.pendingBytes = 0;
    this.cachedBytes = null;
    this.cachedBlob = new Blob(parts, { type: mime });
    return this.cachedBlob;
  }

  toBytes(): Uint8Array {
    if (this.cachedBytes) return this.cachedBytes;
    if (this.folded || this.blobs.length > 0) return new Uint8Array(0);
    this.cachedBytes = concatChunks(this.pending, this.pendingBytes);
    this.pending.length = 0;
    this.pendingBytes = 0;
    return this.cachedBytes;
  }
}

export async function sendDirectLanStreamRequest(
  sess: LiveSession,
  path: string,
  init?: RequestInit & { stream?: boolean },
): Promise<TunneledResponse> {
  if (!sess.directAddr) {
    throw new DirectStreamUnsupportedError("missing direct LAN address");
  }
  const url = buildLanStreamWSURL(sess.directAddr);
  if (!url) {
    throw new DirectStreamUnsupportedError("direct LAN stream unavailable under HTTPS origin");
  }

  const method = (init?.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = {};
  if (init?.headers) {
    if (init.headers instanceof Headers) {
      init.headers.forEach((v, k) => {
        headers[k] = v;
      });
    } else if (Array.isArray(init.headers)) {
      for (const [k, v] of init.headers) headers[k] = v;
    } else {
      Object.assign(headers, init.headers);
    }
  }
  let multipartBoundary: string | undefined;
  const hasBody = init?.body != null;
  if (hasBody && typeof FormData !== "undefined" && init.body instanceof FormData) {
    multipartBoundary = `----ClowderStream${randomId("b").replace(/[^A-Za-z0-9]/g, "")}`;
    headers["Content-Type"] = `multipart/form-data; boundary=${multipartBoundary}`;
  }

  const streamId = nextDirectStreamId(sess);
  const sc = await sess.cipher.deriveStreamCipher(streamId);

  const ws = await new Promise<WebSocket>((resolve, reject) => {
    let settled = false;
    const sock = new WebSocket(url);
    sock.binaryType = "arraybuffer";
    const openTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        sock.close();
      } catch {
        // ignore
      }
      reject(new DirectStreamUnsupportedError("direct LAN stream open timeout"));
    }, 3000);
    sock.addEventListener("open", () => {
      if (settled) return;
      settled = true;
      clearTimeout(openTimer);
      resolve(sock);
    });
    const onOpenFail = () => {
      if (settled) return;
      settled = true;
      clearTimeout(openTimer);
      reject(new DirectStreamUnsupportedError("direct LAN stream endpoint unavailable"));
    };
    sock.addEventListener("error", onOpenFail);
    sock.addEventListener("close", onOpenFail);
  });

  const metaBytes = te.encode(JSON.stringify({ method, path, headers, hasBody }));
  const { ct: openCt } = await sc.sealCiphertext(STREAM_FLAG_META, metaBytes);

  return new Promise<TunneledResponse>((resolve, reject) => {
    let settled = false;
    let resStatus = 200;
    let resHeaders: Record<string, string> = {};
    let gotHead = false;
    let acc = new StreamBlobAccumulator(false);
    let recvChain: Promise<void> = Promise.resolve();
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      try {
        ws.close();
      } catch {
        // ignore
      }
    };
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const bumpIdle = () => {
      if (idleTimer !== null) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        finishErr(new Error(tr("局域网直连传输超时", "Direct LAN stream timed out")));
      }, STREAM_IDLE_TIMEOUT_MS);
    };
    bumpIdle();

    ws.addEventListener("message", (ev) => {
      bumpIdle();
      const data = ev.data;
      recvChain = recvChain.then(async () => {
        if (settled) return;
        let raw: Uint8Array;
        if (data instanceof ArrayBuffer) {
          raw = new Uint8Array(data);
        } else if (typeof Blob !== "undefined" && data instanceof Blob) {
          raw = new Uint8Array(await data.arrayBuffer());
        } else {
          throw new Error("unexpected text frame on direct stream");
        }
        const { flag, pt } = await sc.openBinaryFrame(raw);
        if (!gotHead) {
          if (flag !== STREAM_FLAG_META) {
            throw new Error("expected response header frame");
          }
          const parsed = JSON.parse(td.decode(pt)) as {
            status?: number;
            headers?: Record<string, string>;
          };
          resStatus = parsed.status ?? 200;
          resHeaders = parsed.headers ?? {};
          acc = new StreamBlobAccumulator(Boolean(init?.stream) && resStatus >= 200 && resStatus < 300);
          gotHead = true;
          return;
        }
        if (pt.byteLength > 0) {
          acc.push(pt);
        }
        if (flag === STREAM_FLAG_EOF) {
          if (settled) return;
          settled = true;
          cleanup();
          const mime = getResponseContentType(resHeaders);
          acc.finalize(mime);
          resolve({
            ok: resStatus >= 200 && resStatus < 300,
            status: resStatus,
            statusText: resStatus >= 200 && resStatus < 300 ? "OK" : "Error",
            headers: resHeaders,
            get bytes(): Uint8Array {
              return acc.toBytes();
            },
            toBlob: (mimeType?: string) => acc.toBlob(mimeType || mime),
            text: () => td.decode(acc.toBytes()),
            json: <T = unknown>() => JSON.parse(td.decode(acc.toBytes())) as T,
          });
        }
      }).catch((err) => {
        finishErr(err instanceof Error ? err : new Error(String(err)));
      });
    });

    ws.addEventListener("error", () => {
      finishErr(new Error(tr("局域网直连传输失败", "Direct LAN stream failed")));
    });
    ws.addEventListener("close", () => {
      void recvChain.finally(() => {
        if (!settled) {
          finishErr(new Error(tr("局域网直连传输已断开", "Direct LAN stream closed unexpectedly")));
        }
      });
    });

    try {
      ws.send(JSON.stringify({ sessionId: sess.sessionId, streamId, ct: b64StdEncode(openCt) }));
    } catch (err) {
      finishErr(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    if (hasBody && init?.body != null) {
      void streamBodyPayload(ws, sc, init.body, multipartBoundary, bumpIdle)
        .catch((err) => {
          finishErr(err instanceof Error ? err : new Error(String(err)));
        });
    }
  });
}

export async function tryDirectLanStreamRequest(
  ensureSession: () => Promise<LiveSession>,
  path: string,
  init?: RequestInit & { stream?: boolean },
): Promise<TunneledResponse | null> {
  if (!shouldUseDirectLanStream(init)) return null;
  const sess = await ensureSession();
  if (sess.via !== "lan" || !sess.directAddr) return null;
  try {
    return await sendDirectLanStreamRequest(sess, path, init);
  } catch (err) {
    if (err instanceof DirectStreamUnsupportedError) return null;
    throw err;
  }
}

function getResponseHeader(headers: Record<string, string> | undefined, name: string): string {
  if (!headers) return "";
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name && v) return v;
  }
  return "";
}

function getResponseContentType(headers?: Record<string, string>, fallback = "application/octet-stream"): string {
  return getResponseHeader(headers, "content-type") || fallback;
}

function isImmutableCacheControl(value: string): boolean {
  if (!value) return false;
  const parts = value.toLowerCase().split(",").map((d) => d.trim());
  const tokens = parts.map((d) => d.split("=")[0].trim());
  if (!tokens.includes("immutable") || tokens.includes("no-store") || tokens.includes("no-cache")) return false;
  const maxAge = parts.find((d) => d.startsWith("max-age="));
  return !maxAge || Number(maxAge.slice(8).trim()) > 0;
}

export function responseToBlob(
  res: TunneledResponse,
  fallbackMime = "application/octet-stream",
): Blob {
  const mime = getResponseContentType(res.headers, fallbackMime);
  if (typeof res.toBlob === "function") {
    return res.toBlob(mime);
  }
  return new Blob([res.bytes as BlobPart], { type: mime });
}

export const RELAY_RANGE_MEDIA_CHUNK_BYTES = 2 * 1024 * 1024;
export const RELAY_MAX_RANGE_MEDIA_BYTES = 48 * 1024 * 1024;

function isPolicyBlocked413(res: TunneledResponse): boolean {
  try {
    const parsed = JSON.parse(res.text()) as { code?: unknown };
    return parsed?.code === "remote_video_too_large";
  } catch {
    return false;
  }
}

export function parseTunneledMediaResponse(
  res: TunneledResponse,
): { blob: Blob; mimeType: string; resized: boolean; cacheable: boolean } {
  if (!res.ok) {
    if (res.status === 413) {
      throw new Error(
        tr(
          "文件超过公网中继传输上限，请改用局域网直连或电脑端查看",
          "File exceeds the public relay transfer limit; use LAN direct or desktop",
        ),
      );
    }
    let detail = "";
    try {
      const parsed = JSON.parse(res.text()) as { error?: unknown };
      if (typeof parsed?.error === "string") detail = parsed.error.trim();
    } catch {
      // ignore non-JSON error body
    }
    throw new Error(detail || `HTTP ${res.status}`);
  }
  const mimeType = getResponseContentType(res.headers);
  return {
    blob: responseToBlob(res, mimeType),
    mimeType,
    resized: getResponseHeader(res.headers, "x-clowder-resized").trim() === "1",
    cacheable: isImmutableCacheControl(getResponseHeader(res.headers, "cache-control")),
  };
}

function parseContentRangeTotal(value: string): number | null {
  const match = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(value.trim());
  return match ? Number(match[1]) : null;
}

/**
 * Fetches tunneled media over the existing request channel, falling back to standard
 * HTTP Range chunks (compatible with http.ServeContent on older daemons) when a single
 * public-relay frame hits 413. Enforces an uncompressed byte ceiling matching RelayMediaPool.
 */
export async function fetchTunneledMedia(
  request: (path: string, init?: RequestInit & { stream?: boolean }) => Promise<TunneledResponse>,
  path: string,
  opts?: { chunkBytes?: number; maxBytes?: number },
): Promise<{ blob: Blob; mimeType: string; resized: boolean; cacheable: boolean }> {
  const first = await request(path, { method: "GET", stream: true });
  if (first.ok || first.status !== 413 || isPolicyBlocked413(first)) {
    return parseTunneledMediaResponse(first);
  }
  const chunkBytes = Math.max(1, opts?.chunkBytes ?? RELAY_RANGE_MEDIA_CHUNK_BYTES);
  const maxBytes = Math.max(chunkBytes, opts?.maxBytes ?? RELAY_MAX_RANGE_MEDIA_BYTES);
  const acc = new StreamBlobAccumulator(true);
  let headHeaders: Record<string, string> | null = null;
  let etag = "";
  let expectedTotal: number | null = null;
  let total = 0;

  for (let offset = 0; ; ) {
    const res = await request(path, {
      method: "GET",
      headers: { Range: `bytes=${offset}-${offset + chunkBytes - 1}` },
    });
    if (res.status === 200) return parseTunneledMediaResponse(res);
    if (res.status === 416 && headHeaders) break;
    if (!res.ok || res.status !== 206) return parseTunneledMediaResponse(res);
    const curEtag = getResponseHeader(res.headers, "etag");
    const curTotal = parseContentRangeTotal(getResponseHeader(res.headers, "content-range"));
    if (curTotal !== null && curTotal > maxBytes) {
      throw new Error(
        tr(
          "文件超过公网中继预览上限，请改用局域网直连或电脑端查看",
          "File exceeds the public relay preview limit; use LAN direct or desktop",
        ),
      );
    }
    if (!headHeaders) {
      headHeaders = res.headers;
      etag = curEtag;
      expectedTotal = curTotal;
    } else if (
      (etag && curEtag && etag !== curEtag) ||
      (expectedTotal !== null && curTotal !== null && curTotal !== expectedTotal)
    ) {
      throw new Error(tr("文件在传输过程中已变化，请重试", "File changed during transfer — please retry"));
    }
    const chunk = res.bytes;
    if (chunk.byteLength === 0) break;
    total += chunk.byteLength;
    if (total > maxBytes) {
      throw new Error(
        tr(
          "文件超过公网中继预览上限，请改用局域网直连或电脑端查看",
          "File exceeds the public relay preview limit; use LAN direct or desktop",
        ),
      );
    }
    acc.push(chunk);
    offset += chunk.byteLength;
    if (chunk.byteLength < chunkBytes || (expectedTotal !== null && offset >= expectedTotal)) break;
  }

  const mimeType = getResponseContentType(headHeaders ?? undefined);
  acc.finalize(mimeType);
  return {
    blob: acc.toBlob(mimeType),
    mimeType,
    resized: getResponseHeader(headHeaders ?? undefined, "x-clowder-resized").trim() === "1",
    cacheable: isImmutableCacheControl(getResponseHeader(headHeaders ?? undefined, "cache-control")),
  };
}
