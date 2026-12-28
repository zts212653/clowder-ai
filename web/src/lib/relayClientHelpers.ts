import {
  BrowserSessionCipher,
  b64StdDecode,
  b64StdEncode,
  b64uDecode,
  b64uEncode,
  buildHandshakeInitTranscript,
  buildHandshakeRespTranscript,
  computePairProof,
  generateEphemeralECDH,
  signRawECDSA,
  verifyRawECDSA,
  type ClientIdentity,
  type PairedHost,
} from "./relayCrypto.ts";
import { isAndroidApp, isAndroidKeepAliveActive } from "./androidBridge.ts";
import { tr } from "./i18n.ts";
import type { Locale } from "./api.ts";

export interface PairPayloadOptions {
  clientName?: string;
  clientKind?: "mobile" | "desktop";
  activate?: boolean;
  localDeviceId?: string;
}

export interface RelayHostState extends PairedHost {
  online: boolean;
  statusKnown: boolean;
  sessionReady: boolean;
  via?: "lan" | "relay";
  latencyMs?: number;
  lastError?: string;
  daemonVersion?: string;
}

export interface RelayClientSnapshot {
  relayShell: boolean;
  remoteMode: boolean;
  hosts: RelayHostState[];
  activeHostId: string;
  activeHostVia?: "lan" | "relay";
  relayConnected: boolean;
  relayState: "idle" | "connecting" | "connected" | "reconnecting";
}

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

export interface HandshakeResp {
  deviceId: string;
  deviceName: string;
  daemonVersion?: string;
  daemonEphPub: string;
  daemonNonce: string;
  paired?: boolean;
  sig: string;
}

export interface TunnelFrame {
  t: "http_req" | "http_res" | "sse_open" | "sse_chunk" | "sse_close" | "ping" | "pong";
  id?: string;
  method?: string;
  path?: string;
  status?: number;
  headers?: Record<string, string>;
  bodyB64?: string;
  bodyEnc?: string;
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
  chunks?: Uint8Array[];
  text: () => string;
  json: <T = unknown>() => T;
}

export interface LiveSession {
  deviceId: string;
  sessionId: string;
  cipher: BrowserSessionCipher;
  directWs?: WebSocket;
  directAddr?: string;
  via?: "lan" | "relay";
  pendingHttp: Map<string, PendingHTTP>;
  sseStreams: Map<string, ActiveSSE>;
  sendChain: Promise<void>;
  recvChain: Promise<void>;
}

export interface PendingHandshake {
  deviceId: string;
  clientId: string;
  sessionId: string;
  clientEphPriv: CryptoKey;
  clientEphPubB64: string;
  clientNonceB64: string;
  daemonSignPub: Uint8Array;
  resolve: (sess: LiveSession, resp: HandshakeResp) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export const ACTIVE_HOST_STORAGE_KEY = "clowder.relay.activeHostId";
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

export interface PhoneNameNavigatorLike {
  userAgent?: string;
  userAgentData?: {
    platform?: string;
    mobile?: boolean;
    getHighEntropyValues?: (hints: string[]) => Promise<{ model?: string }>;
  };
}

const IGNORED_ANDROID_UA_TOKENS = new Set(["k", "wv", "mobile", "tablet", "u", "linux", "android"]);

function cleanAndroidModelCandidate(raw: string): string {
  const cleaned = raw.replace(/\s*Build\/.*$/i, "").trim();
  if (!cleaned || cleaned.length <= 1) return "";
  if (IGNORED_ANDROID_UA_TOKENS.has(cleaned.toLowerCase())) return "";
  if (/^[a-z]{2}(?:-[a-z]{2}|-[A-Z]{2}|-Hans|-Hant)$/.test(cleaned)) return "";
  return cleaned;
}

export function guessPhoneNameFromUA(ua: string, highEntropyModel?: string): string {
  const modelHint = cleanAndroidModelCandidate(highEntropyModel || "");
  if (/iPhone/i.test(ua)) return "iPhone Safari";
  if (/iPad/i.test(ua)) return "iPad";
  if (/Android/i.test(ua)) {
    if (modelHint) return modelHint;
    const m = ua.match(/Android [^;)]*;\s*([^)]+)\)/i);
    if (m && m[1]) {
      for (const part of m[1].split(";")) {
        const candidate = cleanAndroidModelCandidate(part);
        if (candidate) return candidate;
      }
    }
    return tr("Android 手机", "Android phone");
  }
  if (modelHint) return modelHint;
  return tr("远程浏览器", "Remote browser");
}

export async function resolvePhoneName(nav?: PhoneNameNavigatorLike): Promise<string> {
  const source =
    nav ?? (typeof navigator !== "undefined" ? (navigator as PhoneNameNavigatorLike) : undefined);
  if (!source) return tr("手机浏览器", "Mobile browser");
  const ua = source.userAgent || "";
  let modelHint = "";
  if (typeof source.userAgentData?.getHighEntropyValues === "function") {
    try {
      const hints = await source.userAgentData.getHighEntropyValues(["model"]);
      if (typeof hints?.model === "string") {
        modelHint = hints.model;
      }
    } catch {
      // Ignore client-hints permission/browser errors and fall back to UA parsing.
    }
  }
  return guessPhoneNameFromUA(ua, modelHint);
}

export function toRelayClientWSURL(relayHttpBase: string, token?: string): string {
  const u = new URL(relayHttpBase);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = `${u.pathname.replace(/\/+$/, "")}/relay/client`;
  if (token) {
    u.searchParams.set("token", token);
  }
  return u.toString();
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

export interface ClientVoucher {
  issuerDeviceId: string;
  targetDeviceId: string;
  clientId: string;
  clientSignPub: string;
  clientName?: string;
  clientKind?: string;
  issuedAt: number;
  expiresAt: number;
  sig: string;
}

export interface HandshakeClientOptions {
  clientName?: string;
  clientKind?: "mobile" | "desktop";
  voucher?: ClientVoucher;
}

export interface HandshakeSignResult {
  clientId: string;
  clientSignPub: string;
  sig: string;
}

export type HandshakeInitSigner = (params: {
  deviceId: string;
  clientEphPub: string;
  clientNonce: string;
}) => Promise<HandshakeSignResult>;

export function webCryptoHandshakeSigner(identity: ClientIdentity): HandshakeInitSigner {
  return async ({ deviceId, clientEphPub, clientNonce }) => {
    const t1 = buildHandshakeInitTranscript(deviceId, identity.clientId, clientEphPub, clientNonce);
    const sig = await signRawECDSA(identity.privateKey, t1);
    return {
      clientId: identity.clientId,
      clientSignPub: identity.signPubB64,
      sig: b64uEncode(sig),
    };
  };
}

export async function buildHandshakeInitBundle(
  signer: HandshakeInitSigner,
  deviceId: string,
  pairSecret?: Uint8Array,
  clientOpts?: HandshakeClientOptions,
): Promise<{
  sessionId: string;
  clientId: string;
  ephPriv: CryptoKey;
  ephPubB64: string;
  nonceB64: string;
  payload: Record<string, unknown>;
}> {
  const sessionId = randomId("s");
  const eph = await generateEphemeralECDH();
  const nonce = new Uint8Array(16);
  crypto.getRandomValues(nonce);
  const nonceB64 = b64uEncode(nonce);
  const signed = await signer({
    deviceId,
    clientEphPub: eph.publicRawB64,
    clientNonce: nonceB64,
  });
  const resolvedName = clientOpts?.clientName?.trim() || (await resolvePhoneName());
  const payload: Record<string, unknown> = {
    clientId: signed.clientId,
    clientSignPub: signed.clientSignPub,
    clientEphPub: eph.publicRawB64,
    clientNonce: nonceB64,
    clientName: resolvedName,
    sig: signed.sig,
  };
  if (clientOpts?.clientKind) {
    payload.clientKind = clientOpts.clientKind;
  }
  if (clientOpts?.voucher) {
    payload.voucher = clientOpts.voucher;
  }
  if (pairSecret && pairSecret.length > 0) {
    const t1 = buildHandshakeInitTranscript(deviceId, signed.clientId, eph.publicRawB64, nonceB64);
    payload.pairProof = b64uEncode(await computePairProof(pairSecret, t1));
  }
  return { sessionId, clientId: signed.clientId, ephPriv: eph.privateKey, ephPubB64: eph.publicRawB64, nonceB64, payload };
}

export async function verifyHandshakeRespAndDerive(
  hs: PendingHandshake,
  resp: HandshakeResp,
): Promise<LiveSession> {
  const t2 = buildHandshakeRespTranscript(
    hs.deviceId, hs.clientId, hs.clientEphPubB64, hs.clientNonceB64,
    resp.daemonEphPub, resp.daemonNonce,
  );
  const ok = await verifyRawECDSA(hs.daemonSignPub, t2, b64uDecode(resp.sig));
  if (!ok) {
    throw new Error(tr(
      "设备公钥签名校验失败（疑似中间人攻击，已中止连接）",
      "Host public key signature verification failed (possible MITM attack — connection aborted)",
    ));
  }
  const cipher = await BrowserSessionCipher.derive(hs.sessionId, hs.clientEphPriv, b64uDecode(resp.daemonEphPub), t2);
  return {
    deviceId: hs.deviceId, sessionId: hs.sessionId, cipher,
    pendingHttp: new Map(), sseStreams: new Map(),
    sendChain: Promise.resolve(), recvChain: Promise.resolve(),
  };
}

export function isNotPairedHandshakeError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg === formatRelayHandshakeError("client not paired") || msg === "client not paired";
}

export function formatRelayHandshakeError(code?: string): string {
  if (code === "device_offline") return tr("目标电脑当前离线", "Target computer is currently offline");
  if (code === "client_revoked") return formatRelayDropReason("client_revoked");
  if (code === "client not paired") return tr("配对已失效，请重新扫码配对", "Pairing expired — please scan QR code again");
  if (code === "client voucher expired") return tr("同主权授权已过期，请重试连接", "Same-owner authorization expired — please retry");
  if (code === "client voucher already used") return tr("同主权授权已失效，请重试连接", "Same-owner authorization already used — please retry");
  return code || tr("连接失败", "Connection failed");
}

export function buildRelaySnapshot(params: {
  relayShell: boolean;
  remoteMode: boolean;
  hosts: Iterable<RelayHostState>;
  activeHostId: string;
  sockets: Iterable<WebSocket>;
  hasEverConnected: boolean;
}): RelayClientSnapshot {
  const hosts = Array.from(params.hosts, (h) => ({ ...h }));
  let relayConnected = false;
  const openState = typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1;
  for (const ws of params.sockets) {
    if (ws.readyState === openState) {
      relayConnected = true;
      break;
    }
  }
  let relayState: RelayClientSnapshot["relayState"] = "idle";
  if (relayConnected) {
    relayState = "connected";
  } else if (hosts.length > 0) {
    relayState = params.hasEverConnected ? "reconnecting" : "connecting";
  }
  const activeHost = params.activeHostId
    ? hosts.find((h) => h.deviceId === params.activeHostId)
    : undefined;
  return {
    relayShell: params.relayShell,
    remoteMode: params.remoteMode,
    hosts,
    activeHostId: params.activeHostId,
    activeHostVia: activeHost?.via,
    relayConnected,
    relayState,
  };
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

export function toPairedHostRecord(host: RelayHostState): PairedHost {
  return {
    deviceId: host.deviceId,
    ownedNode: host.ownedNode,
    vouchedByHostId: host.vouchedByHostId,
    deviceName: host.deviceName,
    relayUrl: host.relayUrl,
    token: host.token,
    signPubB64: host.signPubB64,
    fingerprint: host.fingerprint,
    lanAddrs: host.lanAddrs,
    pairedAt: host.pairedAt,
    lastConnectedAt: host.lastConnectedAt,
  };
}

export function buildHostStateFromPaired(h: PairedHost): RelayHostState {
  return { ...h, online: false, statusKnown: false, sessionReady: false };
}

export function buildPendingHostStateFromPairing(
  parsed: {
    deviceId: string;
    deviceName: string;
    relay: string;
    token?: string;
    signPub: string;
    lanAddrs?: string[];
  },
  fingerprint: string,
  now: string,
): RelayHostState {
  return {
    deviceId: parsed.deviceId,
    deviceName: parsed.deviceName,
    relayUrl: parsed.relay,
    token: parsed.token,
    signPubB64: parsed.signPub,
    fingerprint,
    lanAddrs: parsed.lanAddrs,
    pairedAt: now,
    lastConnectedAt: now,
    online: true,
    statusKnown: true,
    sessionReady: false,
  };
}

export function readStoredActiveHostId(): string {
  try {
    return typeof localStorage !== "undefined" ? (localStorage.getItem(ACTIVE_HOST_STORAGE_KEY) ?? "") : "";
  } catch {
    return "";
  }
}

export function writeStoredActiveHostId(deviceId: string): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (deviceId) localStorage.setItem(ACTIVE_HOST_STORAGE_KEY, deviceId);
    else localStorage.removeItem(ACTIVE_HOST_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

export async function detectRelayOrigin(hasHashPayload: boolean): Promise<boolean> {
  if (isAndroidApp()) return true;
  if (hasHashPayload || typeof fetch !== "function") return hasHashPayload;
  try {
    const res = await fetch("/api/v1/health", { cache: "no-store" });
    if (res.ok) {
      const data = (await res.json()) as { mode?: string };
      return data.mode === "relay";
    }
  } catch {
    // Ignore network errors on boot
  }
  return false;
}

export function shouldAttemptDirectLan(relayShell: boolean): boolean {
  return !relayShell || isAndroidApp();
}

export function shouldSkipHiddenIdleProbe(): boolean {
  return (
    typeof document !== "undefined" &&
    document.visibilityState === "hidden" &&
    !isAndroidKeepAliveActive()
  );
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

export function parseTunneledMediaResponse(
  res: TunneledResponse,
): { blob: Blob; mimeType: string; resized: boolean } {
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  let contentType = "";
  let resized = false;
  for (const [k, v] of Object.entries(res.headers)) {
    const lk = k.toLowerCase();
    if (lk === "content-type") contentType = v;
    else if (lk === "x-clowder-resized") resized = v.trim() === "1";
  }
  const mimeType = contentType || "application/octet-stream";
  const parts: BlobPart[] = res.chunks
    ? res.chunks.map((c) => c.slice())
    : [res.bytes.slice()];
  return {
    blob: new Blob(parts, { type: mimeType }),
    mimeType,
    resized,
  };
}
