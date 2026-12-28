import {
  BrowserSessionCipher,
  b64StdDecode,
  b64StdEncode,
  b64uEncode,
} from "./relayCrypto.ts";
import { routeTunnelWSFrame, teardownTunnelWSStreams, type ActiveWS } from "./relayTunnelWS.ts";
import { tr } from "./i18n.ts";
import type { Locale } from "./api.ts";

export type { ActiveWS };

export interface WireEnvelope {
  op: string;
  deviceId?: string;
  sessionId?: string;
  deviceIds?: string[];
  deviceName?: string;
  online?: boolean;
  payload?: unknown;
  seq?: number;
  ct?: string;
  error?: string;
}

export interface TunnelFrame {
  t: "http_req" | "http_res" | "sse_open" | "sse_chunk" | "sse_close" | "ws_open" | "ws_msg" | "ws_close" | "ping" | "pong";
  id?: string;
  method?: string;
  path?: string;
  status?: number;
  headers?: Record<string, string>;
  bodyB64?: string;
  bodyEnc?: string;
  bin?: boolean;
  chunk?: string;
  error?: string;
}

export interface PendingHTTP {
  resolve: (res: TunneledResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ActiveSSE {
  id: string;
  path: string;
  buffer: string;
  onEvent: (eventName: string, data: string) => void;
  onClose?: () => void;
}

export interface TunneledResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  bytes: Uint8Array;
  toBlob?: (mimeType?: string) => Blob;
  text: () => string;
  json: <T = unknown>() => T;
}

export interface LiveSession {
  deviceId: string;
  sessionId: string;
  cipher: BrowserSessionCipher;
  fullControl?: boolean;
  directWs?: WebSocket;
  directAddr?: string;
  via?: "lan" | "relay";
  pendingHttp: Map<string, PendingHTTP>;
  sseStreams: Map<string, ActiveSSE>;
  wsStreams: Map<string, ActiveWS>;
  sendChain: Promise<void>;
  recvChain: Promise<void>;
}

// Keep in sync with internal/relay/ws_transport.go (wsMaxSendEnvelope / MaxTunnelRawMediaBytes).
export const RELAY_MAX_SEND_ENVELOPE_BYTES = 15 * 1024 * 1024;
export const RELAY_MAX_RAW_UPLOAD_BYTES = 8 * 1024 * 1024;
export const td = new TextDecoder();
export const te = new TextEncoder();
export const SUPPORTS_GZIP_STREAM = typeof DecompressionStream !== "undefined";

/**
 * Estimates the serialized outer relay envelope byte size for a UTF-8 plaintext frame.
 * Mirrors internal/relay/daemon_tunnel.go: (len(pt)+64)*4/3+256.
 * When envelopeOverheadBytes exceeds 256 (e.g. unusually long IDs), uses the larger overhead.
 */
function estimateEncryptedEnvelopeBytes(
  plaintextBytes: number,
  envelopeOverheadBytes = 256,
): number {
  const safePt = Math.max(0, plaintextBytes);
  const overhead = Math.max(256, envelopeOverheadBytes);
  return Math.floor(((safePt + 64) * 4) / 3) + overhead;
}

export function formatRelayFrameTooLargeMessage(): string {
  return tr(
    "发送内容超过远程中继 15 MiB 封包上限，未发送（当前连接不受影响）。附件建议控制在 8 MB 以内，或改用局域网/本机直连。",
    "Payload exceeds the 15 MiB remote relay frame limit and was not sent (connection unaffected). Keep attachments within 8 MB or use LAN/local direct mode.",
  );
}

/**
 * Rejects oversized tunnel frames before encryption and seq advancement, so the
 * enclosing session stays usable for concurrent chat/SSE traffic.
 */
export function encodeTunnelFrameWithinBudget(
  frame: TunnelFrame,
  deviceId: string,
  sessionId: string,
): Uint8Array {
  const pt = te.encode(JSON.stringify(frame));
  const envelopeMetaBytes = te.encode(
    JSON.stringify({
      op: "frame",
      deviceId,
      sessionId,
      seq: 9999999999,
      ct: "",
    }),
  ).byteLength;
  if (estimateEncryptedEnvelopeBytes(pt.byteLength, envelopeMetaBytes) > RELAY_MAX_SEND_ENVELOPE_BYTES) {
    throw new Error(formatRelayFrameTooLargeMessage());
  }
  return pt;
}

export function formatRemoteUploadTooLargeMessage(fileName?: string, locale?: Locale): string {
  const name = fileName || tr("文件", "File", locale);
  return tr(
    `${name} 超过公网中继 8 MB 上限（局域网/本机直连无限制）`,
    `${name} exceeds the 8 MB public relay limit (unlimited over LAN/local direct)`,
    locale,
  );
}

function base64EncodedLength(rawBytes: number): number {
  if (rawBytes <= 0) return 0;
  return Math.ceil(rawBytes / 3) * 4;
}

/**
 * Computes a conservative lower bound on raw request body byte length without
 * reading Blob/File contents into memory, so oversized uploads fail before allocation.
 */
function estimateTunnelBodyMinBytes(body: BodyInit): number | null {
  if (typeof body === "string") return body.length;
  if (body instanceof Uint8Array) return body.byteLength;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (typeof Blob !== "undefined" && body instanceof Blob) return body.size;
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    let total = 0;
    for (const [key, value] of body.entries()) {
      total += key.length;
      if (typeof value === "string") {
        total += value.length;
      } else {
        total += value.size;
      }
    }
    return total;
  }
  return null;
}

function assertRawBodyWithinEnvelopeBudget(rawBytes: number): void {
  if (
    estimateEncryptedEnvelopeBytes(base64EncodedLength(rawBytes)) > RELAY_MAX_SEND_ENVELOPE_BYTES
  ) {
    throw new Error(formatRelayFrameTooLargeMessage());
  }
}

export async function gunzipBytes(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  void writer.write(compressed as BufferSource).then(() => writer.close());
  const chunks: Uint8Array[] = [];
  const reader = ds.readable.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export function randomId(prefix: string): string {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return `${prefix}-${b64uEncode(b)}`;
}

export function formatRelayDropReason(reason?: string): string {
  switch (reason) {
    case "device_offline":
      return tr("目标电脑当前离线", "Target computer is currently offline");
    case "relay_disconnected":
      return tr("中继连接已断开", "Relay connection closed");
    case "session_closed":
      return tr("远程会话已断开，正在重连", "Remote session closed — reconnecting");
    case "decryption_failed":
      return tr("远程加密会话异常，正在重连", "Encrypted session interrupted — reconnecting");
    case "client_revoked":
      return tr("该设备配对已被撤销，请重新扫码配对", "This device pairing was revoked — please scan QR code again");
    case "removed":
      return tr("已移除目标电脑", "Target computer removed");
    default:
      return reason || tr("远程连接已断开", "Remote connection closed");
  }
}

export function parseSSEChunks(stream: ActiveSSE, chunk: string): void {
  stream.buffer += chunk.replace(/\r\n/g, "\n");
  let sep = stream.buffer.indexOf("\n\n");
  while (sep >= 0) {
    const block = stream.buffer.slice(0, sep);
    stream.buffer = stream.buffer.slice(sep + 2);
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon >= 0 ? line.slice(0, colon) : line;
      let val = colon >= 0 ? line.slice(colon + 1) : "";
      if (val.startsWith(" ")) val = val.slice(1);
      if (field === "event") eventName = val || "message";
      else if (field === "data") dataLines.push(val);
    }
    if (dataLines.length > 0 || eventName !== "message") {
      stream.onEvent(eventName, dataLines.join("\n"));
    }
    sep = stream.buffer.indexOf("\n\n");
  }
}

export async function encodeTunnelRequestPayload(init?: RequestInit): Promise<{
  method: string;
  headers: Record<string, string>;
  bodyB64?: string;
}> {
  const method = (init?.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = {};
  if (SUPPORTS_GZIP_STREAM) {
    headers["X-Clowder-Accept-Gzip"] = "1";
  }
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
  let bodyB64: string | undefined;
  if (init?.body != null) {
    const minRawBytes = estimateTunnelBodyMinBytes(init.body);
    if (minRawBytes !== null) {
      assertRawBodyWithinEnvelopeBudget(minRawBytes);
    }
    if (typeof init.body === "string") {
      const encoded = te.encode(init.body);
      assertRawBodyWithinEnvelopeBudget(encoded.byteLength);
      bodyB64 = b64StdEncode(encoded);
    } else if (init.body instanceof Uint8Array) {
      bodyB64 = b64StdEncode(init.body);
    } else if (init.body instanceof ArrayBuffer) {
      bodyB64 = b64StdEncode(new Uint8Array(init.body));
    } else if (typeof Blob !== "undefined" && init.body instanceof Blob) {
      const buf = new Uint8Array(await init.body.arrayBuffer());
      bodyB64 = b64StdEncode(buf);
    } else if (typeof FormData !== "undefined" && init.body instanceof FormData) {
      const res = new Response(init.body);
      const ct = res.headers.get("Content-Type");
      if (ct) headers["Content-Type"] = ct;
      const buf = new Uint8Array(await res.arrayBuffer());
      assertRawBodyWithinEnvelopeBudget(buf.byteLength);
      bodyB64 = b64StdEncode(buf);
    }
  }
  return { method, headers, bodyB64 };
}

export function routeDecryptedTunnelFrame(
  sess: LiveSession,
  tf: TunnelFrame,
  pendingPings: Map<string, { resolve: () => void; timer: ReturnType<typeof setTimeout> }>,
): void {
  if (tf.t === "pong" && tf.id) {
    const p = pendingPings.get(tf.id);
    if (p) {
      pendingPings.delete(tf.id);
      p.resolve();
    }
  } else if (tf.t === "http_res" && tf.id) {
    const pending = sess.pendingHttp.get(tf.id);
    if (!pending) return;
    sess.pendingHttp.delete(tf.id);
    clearTimeout(pending.timer);
    void decodeTunneledHttpResponse(tf).then(
      (res) => pending.resolve(res),
      (err) => pending.reject(err instanceof Error ? err : new Error(String(err))),
    );
  } else if (tf.t === "sse_chunk" && tf.id && typeof tf.chunk === "string") {
    const stream = sess.sseStreams.get(tf.id);
    if (stream) parseSSEChunks(stream, tf.chunk);
  } else if (tf.t === "sse_close" && tf.id) {
    const stream = sess.sseStreams.get(tf.id);
    if (stream) {
      sess.sseStreams.delete(tf.id);
      stream.onClose?.();
    }
  } else {
    routeTunnelWSFrame(sess.wsStreams, tf);
  }
}

export function dispatchTunneledHttpFrame(
  sess: LiveSession,
  path: string,
  payload: { method: string; headers: Record<string, string>; bodyB64?: string },
  timeoutMs: number,
  sendEncrypted: (sess: LiveSession, frame: TunnelFrame) => Promise<void>,
  onTimeout: (sess: LiveSession) => void,
): Promise<TunneledResponse> {
  const reqId = randomId("r");
  return new Promise<TunneledResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      sess.pendingHttp.delete(reqId);
      onTimeout(sess);
      reject(new Error(tr("远程请求超时", "Remote request timed out")));
    }, timeoutMs);
    sess.pendingHttp.set(reqId, { resolve, reject, timer });
    void sendEncrypted(sess, {
      t: "http_req",
      id: reqId,
      method: payload.method,
      path,
      headers: payload.headers,
      bodyB64: payload.bodyB64,
    }).catch((err) => {
      clearTimeout(timer);
      sess.pendingHttp.delete(reqId);
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

export function teardownLiveSession(sess: LiveSession, reason: string): void {
  if (sess.directWs) {
    try {
      sess.directWs.close();
    } catch {
      // ignore
    }
  }
  const errMsg = formatRelayDropReason(reason);
  for (const p of sess.pendingHttp.values()) {
    clearTimeout(p.timer);
    p.reject(new Error(errMsg));
  }
  sess.pendingHttp.clear();
  for (const s of sess.sseStreams.values()) {
    s.onClose?.();
  }
  sess.sseStreams.clear();
  teardownTunnelWSStreams(sess.wsStreams, reason);
}

export async function decodeTunneledHttpResponse(tf: TunnelFrame): Promise<TunneledResponse> {
  let bytes = tf.bodyB64 ? b64StdDecode(tf.bodyB64) : new Uint8Array(0);
  if (tf.bodyEnc === "gzip" && bytes.byteLength > 0) {
    try {
      bytes = await gunzipBytes(bytes);
    } catch {
      throw new Error(tr("响应解压失败", "Failed to decompress response"));
    }
  }
  const status = tf.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 200 && status < 300 ? "OK" : "Error",
    headers: tf.headers ?? {},
    bytes,
    text: () => td.decode(bytes),
    json: <T = unknown>() => JSON.parse(td.decode(bytes)) as T,
  };
}
