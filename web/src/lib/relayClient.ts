import { RelayMediaPool } from "./relayMediaPool.ts";
// Multi-host E2EE Relay Client for Mobile PWA mode.
// Multiplexes encrypted HTTP & SSE tunnels across paired Clowder daemons over the blind relay hub.

import {
  b64uDecode,
  clearStoredClientIdentity,
  deletePairedHost,
  formatFingerprint,
  loadOrCreateClientIdentity,
  loadPairedHosts,
  parsePairingInput,
  savePairedHost,
  type ClientIdentity,
  type PairedHost,
} from "./relayCrypto.ts";
import { tr } from "./i18n.ts";
import { clearViewCache } from "./viewCache.ts";
import {
  discoverRemoteOwnedNodes,
  establishDirectLanSession,
  fetchLocalOwnedDevices,
  makeVoucherAwareHandshake,
  mergeOwnedNodesIntoHostMap,
  pingTunnelSession,
  signLocalDeviceHandshake,
  type OwnedNodeView,
} from "./relayLanTunnel.ts";
import {
  fetchTunneledMedia,
  tryDirectLanStreamRequest,
} from "./relayLanStream.ts";
import { RelaySocketPool, relaySocketKey } from "./relaySocketPool.ts";
import {
  enqueueEncryptedTunnelFrame,
  installRelayWakeListeners,
  openTunneledSSE,
  openTunneledWS,
  runWithIdempotentRetry,
  type TunnelWSHandlers,
} from "./relayTunnelWS.ts";
import {
  dispatchTunneledHttpFrame,
  encodeTunnelFrameWithinBudget,
  encodeTunnelRequestPayload,
  formatRelayDropReason,
  randomId,
  routeDecryptedTunnelFrame,
  teardownLiveSession,
  type LiveSession,
  type TunnelFrame,
  type TunneledResponse,
  type WireEnvelope,
} from "./relayTunnelCodec.ts";
import {
  buildHandshakeInitBundle,
  buildHostStateFromPaired,
  buildPendingHostStateFromPairing,
  buildRelaySnapshot,
  formatRelayHandshakeError,
  readStoredActiveHostId,
  resolveRelayOrigin,
  shouldAttemptDirectLan,
  shouldSkipHiddenIdleProbe,
  toPairedHostRecord,
  verifyHandshakeRespAndDerive,
  webCryptoHandshakeSigner,
  writeStoredActiveHostId,
  type HandshakeClientOptions,
  type HandshakeResp,
  type PairPayloadOptions,
  type PendingHandshake,
  type RelayClientSnapshot,
  type RelayHostState,
} from "./relayClientHelpers.ts";

export {
  guessPhoneNameFromUA,
  resolvePhoneName,
  type PairPayloadOptions,
  type PhoneNameNavigatorLike,
  type RelayClientSnapshot,
  type RelayHostState,
  type TunneledResponse,
} from "./relayClientHelpers.ts";

class RelayClientManager {
  private relayShell = false;
  private remoteDisabled = false;
  private desktopClientName = "";
  private identity: ClientIdentity | null = null;
  private hosts = new Map<string, RelayHostState>();
  private activeHostId = "";
  private listeners = new Set<() => void>();
  private snapshot: RelayClientSnapshot = {
    relayShell: false,
    remoteMode: false,
    fullControl: true,
    hosts: [],
    activeHostId: "",
    relayConnected: false,
    relayState: "idle",
  };

  private wakeInstalled = false;
  private pendingPings = new Map<string, { resolve: () => void; timer: ReturnType<typeof setTimeout> }>();
  private sessions = new Map<string, LiveSession>(); // deviceId -> live session
  private sessionById = new Map<string, LiveSession>();
  private handshakes = new Map<string, PendingHandshake>(); // sessionId -> pending
  private connectingHost = new Map<string, Promise<LiveSession>>();
  private media = new RelayMediaPool();
  private socketPool = new RelaySocketPool({
    isDisabled: () => this.remoteDisabled,
    getHosts: () => this.hosts.values(),
    onEnvelope: (env) => void this.handleEnvelope(env),
    onSocketClosed: (key) => {
      for (const h of this.hosts.values()) {
        if (relaySocketKey(h.relayUrl, h.token) !== key) continue;
        const active = this.sessions.get(h.deviceId);
        if (active?.directWs && active.directWs.readyState === WebSocket.OPEN) continue;
        h.statusKnown = false;
        h.sessionReady = false;
        this.dropSession(h.deviceId, "relay_disconnected");
      }
    },
    onStateChange: () => this.emit(),
  });

  private get sockets(): Map<string, WebSocket> {
    return this.socketPool.sockets;
  }

  isRelayShell(): boolean { return this.relayShell; }
  isRemoteMode(): boolean { return this.relayShell || this.activeHostId !== ""; }
  /** True for local desktop AND mutually-paired same-sovereignty desktop hosts (OwnedNode). */
  isFullControlMode(): boolean {
    if (!this.isRemoteMode()) return true;
    if (this.relayShell) return false;
    const sess = this.sessions.get(this.activeHostId);
    if (sess && typeof sess.fullControl === "boolean") return sess.fullControl;
    const host = this.hosts.get(this.activeHostId);
    return Boolean(host?.fullControl ?? host?.ownedNode);
  }
  /** True only for restricted remote clients (e.g. mobile PWA or older un-upgraded remote hosts). */
  isRestrictedRemoteMode(): boolean { return this.isRemoteMode() && !this.isFullControlMode(); }
  isDirectLan(deviceId?: string): boolean {
    const id = deviceId || this.activeHostId;
    if (!id) return false;
    return (this.sessions.get(id)?.via ?? this.hosts.get(id)?.via) === "lan";
  }
  isRelayOnlyMode(deviceId?: string): boolean { return this.isRemoteMode() && !this.isDirectLan(deviceId); }
  getActiveHostId(): string { return this.activeHostId; }
  getSnapshot(): RelayClientSnapshot { return this.snapshot; }

  private ownedRevision = 0;

  async refreshOwnedNodes() {
    if (this.relayShell) return;
    const revision = ++this.ownedRevision;
    const snap = await fetchLocalOwnedDevices();
    if (!snap || revision !== this.ownedRevision) return;
    this.desktopClientName = snap.localDeviceName;
    const disabled = Boolean(snap.remoteDisabled) || snap.enabled === false;
    const changed = this.remoteDisabled !== disabled;
    if (changed) {
      this.remoteDisabled = disabled;
      if (disabled) {
        this.setActiveHost("");
        for (const id of this.sessions.keys()) this.dropSession(id, "session_closed");
        this.socketPool.closeAll();
        this.media.evict();
      }
      this.emit();
    }
    await this.syncOwnedNodes(snap.nodes, snap.relayUrl);
    if (changed && !this.remoteDisabled) this.socketPool.ensureForAllHosts();
    if (revision === this.ownedRevision) return snap;
  }

  async refreshRemoteOwnedNodes(sourceDeviceId?: string): Promise<void> {
    if (!this.relayShell || this.remoteDisabled) return;
    const srcId = sourceDeviceId || this.activeHostId;
    const changed = await discoverRemoteOwnedNodes({
      sourceDeviceId: srcId, hosts: this.hosts,
      request: (p, init, id) => this.request(p, init, id), remove: (id) => this.removeHost(id),
    });
    if (changed) {
      this.socketPool.ensureForAllHosts();
      this.socketPool.sendWatchAll();
      this.emit();
    }
  }

  async syncOwnedNodes(nodes: readonly OwnedNodeView[], fallbackRelayUrl = ""): Promise<void> {
    if (this.relayShell) return;
    if (await mergeOwnedNodesIntoHostMap(this.hosts, nodes, fallbackRelayUrl, (id) => this.removeHost(id))) {
      this.installWakeListeners();
      this.socketPool.ensureForAllHosts();
      this.emit();
    }
  }

  private buildSnapshot(): RelayClientSnapshot {
    return buildRelaySnapshot({
      relayShell: this.relayShell,
      remoteMode: this.isRemoteMode(),
      hosts: this.remoteDisabled ? [] : this.hosts.values(),
      activeHostId: this.activeHostId,
      sockets: this.sockets.values(),
      hasEverConnected: this.socketPool.hasEverConnected,
    });
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private emit(): void {
    this.snapshot = this.buildSnapshot();
    for (const fn of Array.from(this.listeners)) {
      try { fn(); } catch { /* isolate subscriber errors */ }
    }
  }

  private async hydrateSavedHosts(loadBrowserIdentity: boolean): Promise<PairedHost[]> {
    const saved = await loadPairedHosts();
    if (loadBrowserIdentity) {
      this.identity = await loadOrCreateClientIdentity();
    }
    for (const h of saved) {
      this.hosts.set(h.deviceId, buildHostStateFromPaired(h));
    }
    return saved;
  }

  /** Called once at app boot. Detects relay shell vs local desktop and hydrates paired hosts lazily. */
  async bootstrap(): Promise<{ remoteMode: boolean; relayShell: boolean; pairError?: string }> {
    const rawHash = typeof window !== "undefined" ? window.location.hash : "";
    const hasPairHash = rawHash.includes("pair=");
    const hashPayload = hasPairHash ? parsePairingInput(rawHash) : null;
    const { isRelay: isRelayOrigin, confirmedLocal } = await resolveRelayOrigin(hasPairHash);

    if (!isRelayOrigin) {
      this.relayShell = false;
      this.activeHostId = "";
      // Only wipe legacy browser WebCrypto identity when confirmed to be running on local desktop daemon;
      // never destroy a phone/PWA identity on transient 502/offline boot failures.
      if (confirmedLocal) {
        void clearStoredClientIdentity();
      }
      try {
        const saved = await this.hydrateSavedHosts(false);
        if (saved.length > 0) {
          await this.refreshOwnedNodes();
          this.installWakeListeners();
          this.socketPool.ensureForAllHosts();
          this.emit();
        }
      } catch {
        // IndexedDB unavailable in restricted environments — keep pure local mode
      }
      return { remoteMode: false, relayShell: false };
    }

    this.relayShell = true;
    this.installWakeListeners();
    const saved = await this.hydrateSavedHosts(true);
    const storedActive = readStoredActiveHostId();
    this.activeHostId = storedActive && this.hosts.has(storedActive) ? storedActive : (saved[0]?.deviceId ?? "");
    this.socketPool.ensureForAllHosts();
    this.emit();

    let pairError: string | undefined;
    if (hasPairHash) {
      try { window.history.replaceState(null, "", window.location.pathname + window.location.search); } catch { /* ignore */ }
      if (!hashPayload) {
        pairError = tr("无效的配对链接或二维码内容", "Invalid pairing link or QR code");
      } else {
        try { await this.pairFromPayload(rawHash); } catch (err) { pairError = err instanceof Error ? err.message : String(err); }
      }
    } else if (this.activeHostId) {
      void this.ensureSession(this.activeHostId).catch(() => {});
    }
    return { remoteMode: true, relayShell: true, pairError };
  }

  setActiveHost(deviceId: string): void {
    const nextId = deviceId.trim();
    if (nextId === "") {
      if (this.relayShell || this.activeHostId === "") return;
      this.activeHostId = "";
      clearViewCache();
      this.emit();
      return;
    }
    if (this.remoteDisabled || !this.hosts.has(nextId) || this.activeHostId === nextId) return;
    this.activeHostId = nextId;
    clearViewCache();
    if (this.relayShell) writeStoredActiveHostId(nextId);
    this.emit();
    void this.ensureSession(nextId).catch(() => {});
  }

  async renameHost(deviceId: string, name: string): Promise<void> {
    const host = this.hosts.get(deviceId);
    const trimmed = name.trim();
    if (!host || !trimmed) return;
    host.deviceName = trimmed;
    await savePairedHost(toPairedHostRecord(host));
    this.emit();
  }

  async removeHost(deviceId: string): Promise<void> {
    this.dropSession(deviceId, "removed");
    this.hosts.delete(deviceId);
    const deleted = deletePairedHost(deviceId);
    if (this.activeHostId === deviceId) {
      this.activeHostId = this.relayShell ? (Array.from(this.hosts.keys())[0] ?? "") : "";
      clearViewCache();
      if (this.relayShell) writeStoredActiveHostId(this.activeHostId);
    }
    this.socketPool.sendWatchAll();
    this.emit();
    await deleted;
  }

  async pairFromPayload(rawInput: string, opts?: PairPayloadOptions): Promise<RelayHostState> {
    if (this.remoteDisabled) throw new Error(tr("请先启用本机远程互联", "Enable remote access first"));
    const parsed = parsePairingInput(rawInput);
    if (!parsed) throw new Error(tr("无效的配对链接或二维码内容", "Invalid pairing link or QR code"));
    if (opts?.localDeviceId && parsed.deviceId === opts.localDeviceId) {
      throw new Error(tr("不能配对本机自己，请粘贴另一台电脑的配对链接", "Cannot pair with this computer itself — paste a pairing link from another computer"));
    }
    if (this.relayShell && !this.identity) this.identity = await loadOrCreateClientIdentity();
    if (opts?.clientName?.trim()) this.desktopClientName = opts.clientName.trim();
    const handshakeOpts: HandshakeClientOptions = {
      clientName: opts?.clientName?.trim() || (!this.relayShell ? this.desktopClientName || undefined : undefined),
      clientKind: opts?.clientKind ?? (this.relayShell ? "mobile" : "desktop"),
    };

    const now = new Date().toISOString();
    const hostState = buildPendingHostStateFromPairing(parsed, formatFingerprint(parsed.deviceId), now);
    const prevHost = this.hosts.get(parsed.deviceId);
    this.hosts.set(parsed.deviceId, hostState);
    this.emit();

    let sess: LiveSession;
    try {
      const ws = await this.socketPool.openOrGet(parsed.relay, parsed.token);
      sess = await this.performHandshake(ws, hostState, b64uDecode(parsed.pairSecret), handshakeOpts);
    } catch (err) {
      if (prevHost) this.hosts.set(parsed.deviceId, prevHost);
      else this.hosts.delete(parsed.deviceId);
      this.emit();
      throw err;
    }
    this.sessions.set(hostState.deviceId, sess);
    this.sessionById.set(sess.sessionId, sess);
    await savePairedHost(toPairedHostRecord(hostState));
    this.installWakeListeners();
    if (opts?.activate ?? this.relayShell) {
      this.activeHostId = hostState.deviceId;
      clearViewCache();
      if (this.relayShell) writeStoredActiveHostId(hostState.deviceId);
    }
    this.socketPool.sendWatchAll();
    this.emit();
    if (this.relayShell) void this.refreshRemoteOwnedNodes(hostState.deviceId);
    return hostState;
  }

  private installWakeListeners(): void {
    if (this.wakeInstalled) return;
    this.wakeInstalled = true;
    installRelayWakeListeners(
      () => this.wakeAndVerify(),
      () => { if (!shouldSkipHiddenIdleProbe()) this.probeIdleSessions(); },
    );
  }

  private probeIdleSessions(): void {
    const sess = this.sessions.get(this.activeHostId);
    if (sess) void this.probeSessionOrReset(sess, true);
  }

  handleNetworkChange(transport: string): void {
    const host = this.hosts.get(this.activeHostId);
    if (transport === "wifi" && host?.lanAddrs?.length && this.sessions.get(this.activeHostId)?.via === "relay") {
      this.dropSession(host.deviceId, "session_closed");
      this.emit();
      void this.ensureSession(host.deviceId).catch(() => {});
      return;
    }
    this.wakeAndVerify();
  }

  wakeAndVerify(): void {
    this.socketPool.clearReconnectTimers();
    const active = this.sessions.get(this.activeHostId);
    if (active) void this.probeSessionOrReset(active);
    this.socketPool.ensureForAllHosts();
  }

  private async probeSessionOrReset(sess: LiveSession, idleOnly = false): Promise<void> {
    const host = this.hosts.get(sess.deviceId);
    if (!host || this.sessions.get(sess.deviceId) !== sess) return;
    if (idleOnly && !sess.directWs && Date.now() - this.socketPool.getLastActivity(host.relayUrl, host.token) <= 30000) return;
    const ws = sess.directWs ?? this.socketPool.getSocket(host.relayUrl, host.token);
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const pingId = randomId("p");
    const ok = await pingTunnelSession(pingId, this.pendingPings, () =>
      this.sendEncrypted(sess, { t: "ping", id: pingId }),
    );
    if (ok || this.sessions.get(sess.deviceId) !== sess) return;
    if (sess.directWs) {
      this.dropSession(sess.deviceId, "session_closed");
      this.emit();
    } else if (this.socketPool.getSocket(host.relayUrl, host.token) === ws) {
      try { ws.close(); } catch { /* ignore */ }
    }
  }

  private async performHandshake(
    ws: WebSocket,
    host: RelayHostState,
    pairSecret?: Uint8Array,
    clientOpts?: HandshakeClientOptions,
  ): Promise<LiveSession> {
    const signer = this.relayShell
      ? webCryptoHandshakeSigner((this.identity ??= await loadOrCreateClientIdentity()))
      : signLocalDeviceHandshake;
    const resolvedOpts: HandshakeClientOptions = clientOpts ?? {
      clientName: !this.relayShell ? this.desktopClientName || undefined : undefined,
      clientKind: this.relayShell ? "mobile" : "desktop",
    };
    const { sessionId, clientId, ephPriv, ephPubB64, nonceB64, payload } = await buildHandshakeInitBundle(
      signer,
      host.deviceId,
      pairSecret,
      resolvedOpts,
    );

    return new Promise<LiveSession>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.handshakes.delete(sessionId);
        reject(new Error(tr("与目标电脑握手超时", "Handshake with host timed out")));
      }, 12000);

      this.handshakes.set(sessionId, {
        deviceId: host.deviceId,
        clientId,
        sessionId,
        clientEphPriv: ephPriv,
        clientEphPubB64: ephPubB64,
        clientNonceB64: nonceB64,
        daemonSignPub: b64uDecode(host.signPubB64),
        resolve: (sess, resp) => {
          if (this.remoteDisabled || this.hosts.get(host.deviceId) !== host) {
            reject(new Error(formatRelayDropReason("removed")));
            return;
          }
          host.deviceName = resp.deviceName || host.deviceName;
          host.daemonVersion = resp.daemonVersion;
          host.fullControl = !this.relayShell && Boolean(resp.fullControl);
          host.online = true;
          host.statusKnown = true;
          host.sessionReady = true;
          host.lastError = undefined;
          host.lastConnectedAt = new Date().toISOString();
          void savePairedHost(toPairedHostRecord(host));
          this.emit();
          resolve(sess);
        },
        reject: (err) => {
          host.sessionReady = false;
          host.lastError = err.message;
          this.emit();
          reject(err);
        },
        timer,
      });

      ws.send(JSON.stringify({ op: "hs_init", deviceId: host.deviceId, sessionId, payload }));
    });
  }

  async ensureSession(deviceId?: string): Promise<LiveSession> {
    const targetId = deviceId || this.activeHostId;
    if (!targetId) throw new Error(tr("尚未配对任何电脑", "No computer paired yet"));
    const existing = this.sessions.get(targetId);
    if (existing) return existing;
    const inFlight = this.connectingHost.get(targetId);
    if (inFlight) return inFlight;
    const host = this.hosts.get(targetId);
    if (this.remoteDisabled || !host) throw new Error(tr("未找到目标电脑", "Target computer not found"));

    const hs = makeVoucherAwareHandshake({
      relayShell: this.relayShell, hosts: this.hosts, sessions: this.sessions,
      performHandshake: (s, target, voucher) =>
        this.performHandshake(s, target, undefined, voucher ? { clientKind: "mobile", voucher } : undefined),
      request: (p, init, devId) => this.request(p, init, devId),
    });

    const promise = (async () => {
      try {
        const lanSess = shouldAttemptDirectLan(this.relayShell) ? await establishDirectLanSession({
          host,
          performHandshake: hs,
          onEnvelope: (env) => void this.handleEnvelope(env),
          onSessionClosed: (s) => {
            if (this.sessionById.get(s.sessionId) === s) { this.dropSession(host.deviceId, "session_closed"); this.emit(); }
          },
        }) : null;
        if (lanSess) {
          this.sessions.set(targetId, lanSess);
          this.sessionById.set(lanSess.sessionId, lanSess);
          this.emit();
          return lanSess;
        }
        if (this.remoteDisabled || this.hosts.get(targetId) !== host) throw new Error(formatRelayDropReason("removed"));
        const ws = await this.socketPool.openOrGet(host.relayUrl, host.token);
        const sess = await hs(ws, host);
        sess.via = "relay";
        host.via = "relay";
        this.sessions.set(targetId, sess);
        this.sessionById.set(sess.sessionId, sess);
        this.emit();
        return sess;
      } finally {
        this.connectingHost.delete(targetId);
      }
    })();
    this.connectingHost.set(targetId, promise);
    return promise;
  }

  private dropSession(deviceId: string, reason: string): void {
    this.media.evict(deviceId + "|");
    const sess = this.sessions.get(deviceId);
    if (!sess) return;
    this.sessions.delete(deviceId);
    this.sessionById.delete(sess.sessionId);
    teardownLiveSession(sess, reason);
    const h = this.hosts.get(deviceId);
    if (h) h.sessionReady = false;
  }

  private async handleHandshakeResp(sessionId: string, resp: HandshakeResp): Promise<void> {
    const hs = this.handshakes.get(sessionId);
    if (!hs) return;
    this.handshakes.delete(sessionId);
    clearTimeout(hs.timer);
    try {
      hs.resolve(await verifyHandshakeRespAndDerive(hs, resp), resp);
    } catch (err) {
      hs.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private async handleTunnelFrame(sess: LiveSession, seq: number, ct: string): Promise<void> {
    if (this.sessionById.get(sess.sessionId) !== sess) return;
    let tf: TunnelFrame;
    try {
      tf = await sess.cipher.openJson<TunnelFrame>(seq, ct);
    } catch {
      if (this.sessionById.get(sess.sessionId) === sess) {
        this.dropSession(sess.deviceId, "decryption_failed");
        this.emit();
      }
      return;
    }
    routeDecryptedTunnelFrame(sess, tf, this.pendingPings);
  }

  private async handleEnvelope(env: WireEnvelope): Promise<void> {
    if (env.op === "device_status" && env.deviceId) {
      const h = this.hosts.get(env.deviceId);
      if (h) {
        const activeSess = this.sessions.get(h.deviceId);
        const hasDirectLan = Boolean(activeSess?.directWs && activeSess.directWs.readyState === WebSocket.OPEN);
        const wasReady = h.online && h.statusKnown && h.sessionReady;
        h.online = Boolean(env.online) || hasDirectLan;
        h.statusKnown = true;
        if (env.deviceName) h.deviceName = env.deviceName;
        if (!h.online) this.dropSession(h.deviceId, "device_offline");
        else if (!wasReady && h.deviceId === this.activeHostId) void this.ensureSession(h.deviceId).catch(() => {});
        this.emit();
      }
      return;
    }
    if (env.op === "hs_resp" && env.sessionId) {
      await this.handleHandshakeResp(env.sessionId, env.payload as HandshakeResp);
      return;
    }
    if (env.op === "error" && env.sessionId) {
      const hs = this.handshakes.get(env.sessionId);
      if (hs) {
        this.handshakes.delete(env.sessionId);
        clearTimeout(hs.timer);
        if (env.error === "client_revoked") this.media.evict(hs.deviceId + "|");
        hs.reject(new Error(formatRelayHandshakeError(env.error)));
      }
      return;
    }
    if (env.op === "session_close" && env.sessionId) {
      const sess = this.sessionById.get(env.sessionId);
      if (sess) {
        const reason = env.error || "session_closed";
        sess.recvChain = sess.recvChain.catch(() => {}).then(() => {
          if (this.sessionById.get(sess.sessionId) === sess) {
            this.dropSession(sess.deviceId, reason);
            this.emit();
          }
        });
      }
      return;
    }
    if (env.op === "frame" && env.sessionId && typeof env.seq === "number" && env.ct) {
      const sess = this.sessionById.get(env.sessionId);
      if (sess) {
        const { seq, ct } = env;
        sess.recvChain = sess.recvChain.catch(() => {}).then(() => this.handleTunnelFrame(sess, seq, ct));
      }
    }
  }

  private sendEncrypted(sess: LiveSession, frame: TunnelFrame): Promise<void> {
    return enqueueEncryptedTunnelFrame({
      sess,
      isCurrent: () => this.sessionById.get(sess.sessionId) === sess,
      encodePlaintext: () => encodeTunnelFrameWithinBudget(frame, sess.deviceId, sess.sessionId),
      resolveSocket: async () => {
        const host = this.hosts.get(sess.deviceId);
        if (!host) throw new Error(tr("目标设备不存在", "Target device does not exist"));
        return sess.directWs ?? this.socketPool.openOrGet(host.relayUrl, host.token);
      },
      closedMessage: () => formatRelayDropReason("session_closed"),
      disconnectedMessage: (direct) => formatRelayDropReason(direct ? "session_closed" : "relay_disconnected"),
    });
  }

  async request(
    path: string,
    init?: RequestInit & { timeoutMs?: number; stream?: boolean },
    deviceId?: string,
  ): Promise<TunneledResponse> {
    const streamed = await tryDirectLanStreamRequest(() => this.ensureSession(deviceId), path, init);
    if (streamed) return streamed;
    const payload = await encodeTunnelRequestPayload(init);
    const timeoutMs = init?.timeoutMs && init.timeoutMs > 0 ? init.timeoutMs : 25000;
    const isIdempotent = payload.method === "GET" || payload.method === "HEAD";
    return runWithIdempotentRetry(
      isIdempotent,
      (msg) =>
        msg === formatRelayDropReason("relay_disconnected") ||
        msg === formatRelayDropReason("session_closed") ||
        msg === formatRelayDropReason("decryption_failed"),
      async () =>
        dispatchTunneledHttpFrame(
          await this.ensureSession(deviceId),
          path,
          payload,
          timeoutMs,
          (s, frame) => this.sendEncrypted(s, frame),
          (s) => void this.probeSessionOrReset(s),
        ),
    );
  }

  openSSE(
    path: string,
    onEvent: (eventName: string, data: string) => void,
    onClose?: () => void,
    deviceId?: string,
  ): () => void {
    const targetId = deviceId || this.activeHostId;
    return openTunneledSSE({
      sseId: randomId("e"),
      path,
      ensureSession: () => this.ensureSession(targetId),
      sendEncrypted: (sess, frame) => this.sendEncrypted(sess, frame),
      onEvent,
      onClose,
    });
  }

  openWS(
    path: string,
    handlers: TunnelWSHandlers,
    deviceId?: string,
  ): { send: (data: string | Uint8Array) => void; close: () => void } {
    const targetId = deviceId || this.activeHostId;
    return openTunneledWS({
      wsId: randomId("w"),
      path,
      handlers,
      ensureSession: () => this.ensureSession(targetId),
      sendEncrypted: (sess, frame) => this.sendEncrypted(sess, frame),
    });
  }

  acquireBlobUrl(path: string, deviceId = this.activeHostId, retry = 0) {
    return this.media.acquire(deviceId + "|" + path, retry, () => this.fetchMedia(path, deviceId));
  }

  async fetchMedia(path: string, deviceId?: string) {
    return fetchTunneledMedia((p, init) => this.request(p, init, deviceId), path);
  }

  async fetchBlob(path: string, deviceId?: string): Promise<Blob> {
    return (await this.fetchMedia(path, deviceId)).blob;
  }
}

export const relayClient = new RelayClientManager();
