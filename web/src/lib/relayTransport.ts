// Lazy-loaded E2EE relay transport bundle (crypto, tunnel framing, LAN probe, WebSocket pool).
// Imported dynamically by relayClient.ts only when operating in relay shell or with paired remote hosts.

export {
  b64uDecode,
  clearStoredClientIdentity,
  deletePairedHost,
  formatFingerprint,
  loadOrCreateClientIdentity,
  loadPairedHosts,
  parsePairingInput,
  savePairedHost,
} from "./relayCrypto.ts";

export {
  discoverRemoteOwnedNodes,
  establishDirectLanSession,
  makeVoucherAwareHandshake,
  mergeOwnedNodesIntoHostMap,
  pingTunnelSession,
  signLocalDeviceHandshake,
} from "./relayLanTunnel.ts";

export {
  fetchTunneledMedia,
  tryDirectLanStreamRequest,
} from "./relayLanStream.ts";

export { RelaySocketPool, relaySocketKey } from "./relaySocketPool.ts";

export {
  enqueueEncryptedTunnelFrame,
  installRelayWakeListeners,
  openTunneledSSE,
  openTunneledWS,
  runWithIdempotentRetry,
} from "./relayTunnelWS.ts";

export {
  dispatchTunneledHttpFrame,
  encodeTunnelFrameWithinBudget,
  encodeTunnelRequestPayload,
  formatRelayDropReason,
  randomId,
  routeDecryptedTunnelFrame,
  teardownLiveSession,
} from "./relayTunnelCodec.ts";

export {
  buildHandshakeInitBundle,
  buildHostStateFromPaired,
  buildPendingHostStateFromPairing,
  formatRelayHandshakeError,
  shouldAttemptDirectLan,
  shouldSkipHiddenIdleProbe,
  toPairedHostRecord,
  verifyHandshakeRespAndDerive,
  webCryptoHandshakeSigner,
} from "./relayClientHelpers.ts";
