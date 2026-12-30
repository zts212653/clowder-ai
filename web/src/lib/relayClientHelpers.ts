import {
  BrowserSessionCipher,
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
import { isHarmonyApp } from "./harmonyBridge.ts";
import { tr } from "./i18n.ts";
import {
  formatRelayDropReason,
  randomId,
  type LiveSession,
} from "./relayTunnelCodec.ts";

export {
  RELAY_MAX_RAW_UPLOAD_BYTES,
  RELAY_MAX_SEND_ENVELOPE_BYTES,
  SUPPORTS_GZIP_STREAM,
  decodeTunneledHttpResponse,
  dispatchTunneledHttpFrame,
  encodeTunnelFrameWithinBudget,
  encodeTunnelRequestPayload,
  formatRelayDropReason,
  formatRelayFrameTooLargeMessage,
  formatRemoteUploadTooLargeMessage,
  gunzipBytes,
  parseSSEChunks,
  randomId,
  routeDecryptedTunnelFrame,
  td,
  te,
  teardownLiveSession,
  type ActiveSSE,
  type ActiveWS,
  type LiveSession,
  type PendingHTTP,
  type TunnelFrame,
  type TunneledResponse,
  type WireEnvelope,
} from "./relayTunnelCodec.ts";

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
  fullControl?: boolean;
  via?: "lan" | "relay";
  latencyMs?: number;
  lastError?: string;
  daemonVersion?: string;
}

export interface RelayClientSnapshot {
  relayShell: boolean;
  remoteMode: boolean;
  fullControl: boolean;
  hosts: RelayHostState[];
  activeHostId: string;
  activeHostVia?: "lan" | "relay";
  relayConnected: boolean;
  relayState: "idle" | "connecting" | "connected" | "reconnecting";
}

export interface HandshakeResp {
  deviceId: string;
  deviceName: string;
  daemonVersion?: string;
  daemonEphPub: string;
  daemonNonce: string;
  paired?: boolean;
  fullControl?: boolean;
  sig: string;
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
  if (isHarmonyApp()) return tr("猫咖鸿蒙版", "Clowder for HarmonyOS");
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
    fullControl: Boolean(resp.fullControl),
    pendingHttp: new Map(), sseStreams: new Map(), wsStreams: new Map(),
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
  const fullControl = !params.remoteMode || (!params.relayShell && Boolean(activeHost?.fullControl ?? activeHost?.ownedNode));
  return {
    relayShell: params.relayShell,
    remoteMode: params.remoteMode,
    fullControl,
    hosts,
    activeHostId: params.activeHostId,
    activeHostVia: activeHost?.via,
    relayConnected,
    relayState,
  };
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

function isLoopbackLocation(): boolean {
  if (typeof window === "undefined" || !window.location?.hostname) return true;
  const host = window.location.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
}

export async function resolveRelayOrigin(
  hasHashPayload: boolean,
): Promise<{ isRelay: boolean; confirmedLocal: boolean }> {
  if (isAndroidApp() || hasHashPayload) return { isRelay: true, confirmedLocal: false };
  if (typeof fetch === "function") {
    try {
      const res = await fetch("/api/v1/health", { cache: "no-store" });
      if (res.ok) {
        const data = (await res.json()) as { mode?: string; status?: string };
        if (data.mode === "relay") return { isRelay: true, confirmedLocal: false };
        if (data.status === "ok") return { isRelay: false, confirmedLocal: true };
      }
    } catch {
      // Transient network error or relay 502/503 restart — do not confuse with confirmed local desktop.
    }
  }
  return {
    isRelay: !isLoopbackLocation() || Boolean(readStoredActiveHostId()),
    confirmedLocal: false,
  };
}

export async function detectRelayOrigin(hasHashPayload: boolean): Promise<boolean> {
  return (await resolveRelayOrigin(hasHashPayload)).isRelay;
}

export function shouldOpenDevicesSheetOnBoot(
  hostCount: number,
  initialPairError?: string,
): boolean {
  return Boolean(initialPairError?.trim()) || hostCount === 0;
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
