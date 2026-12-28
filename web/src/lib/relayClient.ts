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
  signLocalDeviceHandshake,
  type OwnedNodeView,
} from "./relayLanTunnel.ts";
import {
  DirectStreamUnsupportedError,
  sendDirectLanStreamRequest,
  shouldUseDirectLanStream,
} from "./relayLanStream.ts";
import {
  buildHandshakeInitBundle,
  buildHostStateFromPaired,
  buildPendingHostStateFromPairing,
  buildRelaySnapshot,
  detectRelayOrigin,
  dispatchTunneledHttpFrame,
  encodeTunnelFrameWithinBudget,
  encodeTunnelRequestPayload,
  formatRelayDropReason,
  formatRelayHandshakeError,
  parseTunneledMediaResponse,
  randomId,
  readStoredActiveHostId,
  routeDecryptedTunnelFrame,
  shouldAttemptDirectLan,
  shouldSkipHiddenIdleProbe,
  teardownLiveSession,
  toPairedHostRecord,
  toRelayClientWSURL,
  verifyHandshakeRespAndDerive,
  webCryptoHandshakeSigner,
  writeStoredActiveHostId,
  type HandshakeClientOptions,
  type HandshakeResp,
  type LiveSession,
  type PairPayloadOptions,
  type PendingHandshake,
  type RelayClientSnapshot,
  type RelayHostState,
  type TunnelFrame,
  type TunneledResponse,
  type WireEnvelope,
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
    hosts: [],
    activeHostId: "",
    relayConnected: false,
    relayState: "idle",
  };

  // Relay socket keyed by `${relayUrl}|${token || ""}`
  private sockets = new Map<string, WebSocket>();
  private lastActivity = new Map<string, number>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private reconnectAttempts = new Map<string, number>();
  private hasEverConnected = false;
  private wakeInstalled = false;
  private pendingPings = new Map<string, { resolve: () => void; timer: ReturnType<typeof setTimeout> }>();
  private sessions = new Map<string, LiveSession>(); // deviceId -> live session
  private sessionById = new Map<string, LiveSession>();
  private handshakes = new Map<string, PendingHandshake>(); // sessionId -> pending
  private connectingHost = new Map<string, Promise<LiveSession>>();
  private media = new RelayMediaPool();

  isRelayShell(): boolean { return this.relayShell; }
  isRemoteMode(): boolean { return this.relayShell || this.activeHostId !== ""; }
  isDirectLan(deviceId?: string): boolean {
    const targetId = deviceId || this.activeHostId;
    if (!targetId) return false;
    const sess = this.sessions.get(targetId);
    if (sess) return sess.via === "lan";
    return this.hosts.get(targetId)?.via === "lan";
  }
  /** True only when traffic traverses the public/blind relay (false on localhost or direct LAN). */
  isRelayOnlyMode(deviceId?: string): boolean {
    return this.isRemoteMode() && !this.isDirectLan(deviceId);
  }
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
        for (const ws of this.sockets.values()) ws.close();
      }
      this.emit();
    }
    await this.syncOwnedNodes(snap.nodes, snap.relayUrl);
    if (changed && !this.remoteDisabled) this.ensureSocketsForAllHosts();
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
      this.ensureSocketsForAllHosts();
      this.sendWatchOnAllSockets();
      this.emit();
    }
  }

  async syncOwnedNodes(nodes: readonly OwnedNodeView[], fallbackRelayUrl = ""): Promise<void> {
    if (this.relayShell) return;
    if (await mergeOwnedNodesIntoHostMap(this.hosts, nodes, fallbackRelayUrl, (id) => this.removeHost(id))) {
      this.installWakeListeners();
      this.ensureSocketsForAllHosts();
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
      hasEverConnected: this.hasEverConnected,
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
    const hashPayload = rawHash.includes("pair=") ? parsePairingInput(rawHash) : null;
    const isRelayOrigin = await detectRelayOrigin(Boolean(hashPayload));

    if (!isRelayOrigin) {
      this.relayShell = false;
      this.activeHostId = "";
      void clearStoredClientIdentity();
      try {
        const saved = await this.hydrateSavedHosts(false);
        if (saved.length > 0) {
          await this.refreshOwnedNodes();
          this.installWakeListeners();
          this.ensureSocketsForAllHosts();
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
    this.ensureSocketsForAllHosts();
    this.emit();

    let pairError: string | undefined;
    if (hashPayload) {
      try { window.history.replaceState(null, "", window.location.pathname + window.location.search); } catch { /* ignore */ }
      try { await this.pairFromPayload(rawHash); } catch (err) { pairError = err instanceof Error ? err.message : String(err); }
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
    this.sendWatchOnAllSockets();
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
      const ws = await this.openOrGetSocket(parsed.relay, parsed.token);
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
    this.sendWatchOnAllSockets();
    this.emit();
    if (this.relayShell) void this.refreshRemoteOwnedNodes(hostState.deviceId);
    return hostState;
  }

  private installWakeListeners(): void {
    if (this.wakeInstalled || typeof window === "undefined") return;
    this.wakeInstalled = true;
    const onWake = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      this.wakeAndVerify();
    };
    window.addEventListener("online", onWake);
    window.addEventListener("focus", onWake);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onWake);
    window.setInterval(() => {
      if (!shouldSkipHiddenIdleProbe()) this.probeIdleSessions();
    }, 25000);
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
    for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
    this.reconnectTimers.clear();
    const active = this.sessions.get(this.activeHostId);
    if (active) void this.probeSessionOrReset(active);
    this.ensureSocketsForAllHosts();
  }

  private async probeSessionOrReset(sess: LiveSession, idleOnly = false): Promise<void> {
    const host = this.hosts.get(sess.deviceId);
    if (!host || this.sessions.get(sess.deviceId) !== sess) return;
    const key = this.socketKey(host.relayUrl, host.token);
    if (idleOnly && !sess.directWs && Date.now() - (this.lastActivity.get(key) ?? 0) <= 30000) return;
    const ws = sess.directWs ?? this.sockets.get(key);
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const pingId = randomId("p");
    const ok = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => { this.pendingPings.delete(pingId); resolve(false); }, 4000);
      this.pendingPings.set(pingId, { resolve: () => { clearTimeout(timer); resolve(true); }, timer });
      void this.sendEncrypted(sess, { t: "ping", id: pingId }).catch(() => {
        clearTimeout(timer);
        this.pendingPings.delete(pingId);
        resolve(false);
      });
    });
    if (ok || this.sessions.get(sess.deviceId) !== sess) return;
    if (sess.directWs) {
      this.dropSession(sess.deviceId, "session_closed");
      this.emit();
    } else if (this.sockets.get(key) === ws) {
      try { ws.close(); } catch { /* ignore */ }
    }
  }

  private socketKey(relayUrl: string, token?: string): string {
    return `${relayUrl.replace(/\/+$/, "")}|${token ?? ""}`;
  }

  private ensureSocketsForAllHosts(): void {
    if (this.remoteDisabled) return;
    const seen = new Set<string>();
    for (const h of this.hosts.values()) {
      if (!h.relayUrl) continue;
      const key = this.socketKey(h.relayUrl, h.token);
      if (seen.has(key)) continue;
      seen.add(key);
      const ws = this.sockets.get(key);
      if (ws?.readyState === WebSocket.OPEN) this.sendWatchForSocket(key, ws);
      else if (ws?.readyState !== WebSocket.CONNECTING) {
        this.reconnectAttempts.set(key, 0);
        void this.openOrGetSocket(h.relayUrl, h.token).catch(() => this.scheduleSocketReconnect(h.relayUrl, h.token));
      }
    }
  }

  private openOrGetSocket(relayUrl: string, token?: string): Promise<WebSocket> {
    if (this.remoteDisabled) return Promise.reject(new Error(formatRelayDropReason("session_closed")));
    const key = this.socketKey(relayUrl, token);
    const existing = this.sockets.get(key);
    if (existing && existing.readyState === WebSocket.OPEN) return Promise.resolve(existing);
    if (existing && existing.readyState === WebSocket.CONNECTING) {
      return new Promise((resolve, reject) => {
        const cleanup = () => {
          existing.removeEventListener("open", onOpen);
          existing.removeEventListener("error", onErr);
          existing.removeEventListener("close", onErr);
        };
        const onOpen = () => { cleanup(); resolve(existing); };
        const onErr = () => { cleanup(); reject(new Error(tr("无法连接到中继服务器", "Cannot connect to relay server"))); };
        existing.addEventListener("open", onOpen);
        existing.addEventListener("error", onErr);
        existing.addEventListener("close", onErr);
      });
    }

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(toRelayClientWSURL(relayUrl, token));
      this.sockets.set(key, ws);
      let settled = false;

      ws.addEventListener("open", () => {
        settled = true;
        this.hasEverConnected = true;
        this.lastActivity.set(key, Date.now());
        this.reconnectAttempts.set(key, 0);
        this.sendWatchForSocket(key, ws);
        this.emit();
        resolve(ws);
      });

      ws.addEventListener("message", (ev) => {
        this.lastActivity.set(key, Date.now());
        if (typeof ev.data !== "string") return;
        let env: WireEnvelope;
        try { env = JSON.parse(ev.data) as WireEnvelope; } catch { return; }
        void this.handleEnvelope(env);
      });

      ws.addEventListener("close", (ev) => {
        if (this.sockets.get(key) === ws) this.sockets.delete(key);
        for (const h of this.hosts.values()) {
          if (this.socketKey(h.relayUrl, h.token) !== key) continue;
          const active = this.sessions.get(h.deviceId);
          if (active?.directWs && active.directWs.readyState === WebSocket.OPEN) continue;
          h.statusKnown = false;
          h.sessionReady = false;
          this.dropSession(h.deviceId, "relay_disconnected");
        }
        this.emit();
        if (!settled) { settled = true; reject(new Error(tr("中继连接已断开", "Relay connection closed"))); }
        this.scheduleSocketReconnect(relayUrl, token, ev.code === 1001);
      });

      ws.addEventListener("error", () => {
        if (!settled) { settled = true; reject(new Error(tr("无法连接到中继服务器", "Cannot connect to relay server"))); }
      });
    });
  }

  private scheduleSocketReconnect(relayUrl: string, token?: string, plannedRestart = false): void {
    const key = this.socketKey(relayUrl, token);
    if (this.remoteDisabled || this.reconnectTimers.has(key)) return;
    if (!Array.from(this.hosts.values()).some((h) => this.socketKey(h.relayUrl, h.token) === key)) return;
    const attempt = plannedRestart ? 0 : (this.reconnectAttempts.get(key) ?? 0);
    const delays = [600, 1200, 2500, 5000];
    const delay = plannedRestart ? 300 + Math.floor(Math.random() * 600) : delays[Math.min(attempt, delays.length - 1)];
    this.reconnectAttempts.set(key, attempt + 1);
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(key);
      if (this.remoteDisabled) return;
      void this.openOrGetSocket(relayUrl, token).catch(() => this.scheduleSocketReconnect(relayUrl, token));
    }, delay);
    this.reconnectTimers.set(key, timer);
  }

  private sendWatchOnAllSockets(): void {
    for (const [key, ws] of this.sockets.entries()) {
      if (ws.readyState === WebSocket.OPEN) this.sendWatchForSocket(key, ws);
    }
  }

  private sendWatchForSocket(key: string, ws: WebSocket): void {
    const deviceIds = Array.from(this.hosts.values())
      .filter((h) => this.socketKey(h.relayUrl, h.token) === key)
      .map((h) => h.deviceId);
    ws.send(JSON.stringify({ op: "watch", deviceIds }));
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
        const ws = await this.openOrGetSocket(host.relayUrl, host.token);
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
    const run = async (): Promise<void> => {
      if (this.sessionById.get(sess.sessionId) !== sess) {
        throw new Error(formatRelayDropReason("session_closed"));
      }
      const host = this.hosts.get(sess.deviceId);
      if (!host) throw new Error(tr("目标设备不存在", "Target device does not exist"));
      // Pre-check UTF-8 plaintext + outer envelope size BEFORE opening/encrypting so oversized
      // payloads never advance cipher seq or tear down concurrent chat/SSE traffic.
      const pt = encodeTunnelFrameWithinBudget(frame, sess.deviceId, sess.sessionId);
      const ws = sess.directWs ?? (await this.openOrGetSocket(host.relayUrl, host.token));
      if (this.sessionById.get(sess.sessionId) !== sess) {
        throw new Error(formatRelayDropReason("session_closed"));
      }
      const { seq, ctB64 } = await sess.cipher.sealBytes(pt);
      if (ws.readyState !== (typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1)) {
        throw new Error(formatRelayDropReason(sess.directWs ? "session_closed" : "relay_disconnected"));
      }
      ws.send(JSON.stringify({
        op: "frame", deviceId: sess.deviceId, sessionId: sess.sessionId, seq, ct: ctB64,
      }));
    };
    const next = sess.sendChain.catch(() => {}).then(run);
    sess.sendChain = next.catch(() => {});
    return next;
  }

  async request(
    path: string,
    init?: RequestInit & { timeoutMs?: number; stream?: boolean },
    deviceId?: string,
  ): Promise<TunneledResponse> {
    const timeoutMs = init?.timeoutMs && init.timeoutMs > 0 ? init.timeoutMs : 25000;
    const method = (init?.method ?? "GET").toUpperCase();
    const isIdempotent = method === "GET" || method === "HEAD";

    // Prefer the dedicated binary E2EE stream when connected over direct LAN for binary/large
    // uploads and media downloads so payloads bypass the 15 MiB JSON WS envelope and never OOM.
    if (shouldUseDirectLanStream(init)) {
      const sess = await this.ensureSession(deviceId);
      if (sess.via === "lan" && sess.directAddr) {
        try {
          return await sendDirectLanStreamRequest(sess, path, init);
        } catch (err) {
          if (!(err instanceof DirectStreamUnsupportedError)) {
            throw err;
          }
          // Older daemon without /friends/v1/tunnel/stream: seamlessly fall back to control WS.
        }
      }
    }

    const payload = await encodeTunnelRequestPayload(init);
    try {
      return await this.sendTunneledRequest(path, payload, timeoutMs, deviceId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const retryable = isIdempotent && (msg === formatRelayDropReason("relay_disconnected") || msg === formatRelayDropReason("session_closed"));
      if (!retryable) throw err;
      await new Promise((r) => setTimeout(r, 500));
      return this.sendTunneledRequest(path, payload, timeoutMs, deviceId);
    }
  }

  private async sendTunneledRequest(
    path: string,
    payload: { method: string; headers: Record<string, string>; bodyB64?: string },
    timeoutMs: number,
    deviceId?: string,
  ): Promise<TunneledResponse> {
    const sess = await this.ensureSession(deviceId);
    return dispatchTunneledHttpFrame(
      sess,
      path,
      payload,
      timeoutMs,
      (s, frame) => this.sendEncrypted(s, frame),
      (s) => void this.probeSessionOrReset(s),
    );
  }

  openSSE(
    path: string,
    onEvent: (eventName: string, data: string) => void,
    onClose?: () => void,
    deviceId?: string,
  ): () => void {
    const targetId = deviceId || this.activeHostId;
    const sseId = randomId("e");
    let closed = false;
    let activeSess: LiveSession | null = null;

    void this.ensureSession(targetId)
      .then(async (sess) => {
        if (closed) return;
        activeSess = sess;
        sess.sseStreams.set(sseId, { id: sseId, path, buffer: "", onEvent, onClose: () => { if (!closed) onClose?.(); } });
        await this.sendEncrypted(sess, { t: "sse_open", id: sseId, path });
      })
      .catch(() => { if (!closed) onClose?.(); });

    return () => {
      if (closed) return;
      closed = true;
      if (activeSess) {
        activeSess.sseStreams.delete(sseId);
        void this.sendEncrypted(activeSess, { t: "sse_close", id: sseId }).catch(() => {});
      }
    };
  }

  acquireBlobUrl(path: string, deviceId = this.activeHostId, retry = 0) {
    return this.media.acquire(deviceId + "|" + path, retry, () => this.fetchMedia(path, deviceId));
  }

  async fetchMedia(path: string, deviceId?: string) {
    return parseTunneledMediaResponse(await this.request(path, { method: "GET", stream: true }, deviceId));
  }

  async fetchBlob(path: string, deviceId?: string): Promise<Blob> {
    return (await this.fetchMedia(path, deviceId)).blob;
  }
}

export const relayClient = new RelayClientManager();
