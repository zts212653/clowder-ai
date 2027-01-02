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
import { tr } from "./i18n.ts";
import {
  ACTIVE_HOST_STORAGE_KEY,
  buildRelaySnapshot,
  guessPhoneNameFromUA,
  readStoredActiveHostId,
  resolvePhoneName,
  resolveRelayOrigin,
  writeStoredActiveHostId,
  type PairPayloadOptions,
  type PhoneNameNavigatorLike,
  type RelayClientSnapshot,
  type RelayHostState,
} from "./relayLite.ts";
import {
  formatRelayDropReason,
  randomId,
  type LiveSession,
} from "./relayTunnelCodec.ts";

export {
  ACTIVE_HOST_STORAGE_KEY,
  buildRelaySnapshot,
  guessPhoneNameFromUA,
  readStoredActiveHostId,
  resolvePhoneName,
  resolveRelayOrigin,
  writeStoredActiveHostId,
  type PairPayloadOptions,
  type PhoneNameNavigatorLike,
  type RelayClientSnapshot,
  type RelayHostState,
};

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
