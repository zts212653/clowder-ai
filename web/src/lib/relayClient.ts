// Multi-host E2EE Relay Client for Mobile PWA & Desktop Multi-Host mode.
// Keeps the synchronous entry footprint minimal for local-only desktop sessions;
// WebCrypto, E2EE tunnel framing, LAN probing, and WebSocket pools live in ./relayTransport.ts
// and are dynamically imported on first remote/relay need.

import { RelayMediaPool } from "./relayMediaPool.ts";
import { tr } from "./i18n.ts";
import { clearViewCache } from "./viewCache.ts";
import {
  buildRelaySnapshot,
  clearStoredVaultIdentityLite,
  fetchLocalOwnedDevices,
  hasStoredVaultHostsLite,
  readStoredActiveHostId,
  resolveRelayOrigin,
  writeStoredActiveHostId,
  type OwnedNodeView,
  type OwnedNodesSnapshot,
  type PairPayloadOptions,
  type RelayClientSnapshot,
  type RelayHostState,
  type TunneledResponse,
  type TunnelWSHandlers,
} from "./relayLite.ts";
import type { ClientIdentity, PairedHost } from "./relayCrypto.ts";
import type {
  HandshakeClientOptions,
  HandshakeResp,
  PendingHandshake,
} from "./relayClientHelpers.ts";
import type { LiveSession, TunnelFrame, WireEnvelope } from "./relayTunnelCodec.ts";
import type { RelaySocketPool } from "./relaySocketPool.ts";

export {
  guessPhoneNameFromUA,
  resolvePhoneName,
  type PairPayloadOptions,
  type PhoneNameNavigatorLike,
  type RelayClientSnapshot,
  type RelayHostState,
  type TunneledResponse,
} from "./relayLite.ts";

type RelayTransportModule = typeof import("./relayTransport.ts");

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
  private readonly rawSockets = new Map<string, WebSocket>();
  private socketPoolInstance: RelaySocketPool | null = null;
  private transport: RelayTransportModule | null = null;
  private transportPromise: Promise<RelayTransportModule> | null = null;

  private loadTransport(): Promise<RelayTransportModule> {
    if (this.transport) return Promise.resolve(this.transport);
    if (!this.transportPromise) {
      this.transportPromise = import("./relayTransport.ts").then((mod) => {
        this.transport = mod;
        return mod;
      });
    }
    return this.transportPromise;
  }

  private getSocketPool(tx: RelayTransportModule): RelaySocketPool {
    if (!this.socketPoolInstance) {
      this.socketPoolInstance = new tx.RelaySocketPool({
        sockets: this.rawSockets,
        isDisabled: () => this.remoteDisabled,
        getHosts: () => this.hosts.values(),
        onEnvelope: (env) => void this.handleEnvelope(env),
        onSocketClosed: (key) => {
          for (const h of this.hosts.values()) {
            if (tx.relaySocketKey(h.relayUrl, h.token) !== key) continue;
            const active = this.sessions.get(h.deviceId);
            if (active?.directWs && active.directWs.readyState === WebSocket.OPEN) continue;
            h.statusKnown = false;
            h.sessionReady = false;
            this.dropSession(h.deviceId, "relay_disconnected", tx);
          }
        },
        onStateChange: () => this.emit(),
      });
    }
    return this.socketPoolInstance;
  }

  private get sockets(): Map<string, WebSocket> {
    return this.socketPoolInstance ? this.socketPoolInstance.sockets : this.rawSockets;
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

  async refreshOwnedNodes(): Promise<OwnedNodesSnapshot | undefined> {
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
        this.socketPoolInstance?.closeAll();
        this.media.evict();
      }
      this.emit();
    }
    if (snap.nodes.length === 0 && this.hosts.size === 0 && !this.transport) {
      if (revision === this.ownedRevision) return snap;
      return;
    }
    await this.syncOwnedNodes(snap.nodes, snap.relayUrl);
    if (changed && !this.remoteDisabled && this.hosts.size > 0) {
      const tx = await this.loadTransport();
      this.getSocketPool(tx).ensureForAllHosts();
    }
    if (revision === this.ownedRevision) return snap;
  }

  async refreshRemoteOwnedNodes(sourceDeviceId?: string): Promise<void> {
    if (!this.relayShell || this.remoteDisabled) return;
    const tx = await this.loadTransport();
    const srcId = sourceDeviceId || this.activeHostId;
    const changed = await tx.discoverRemoteOwnedNodes({
      sourceDeviceId: srcId, hosts: this.hosts,
      request: (p, init, id) => this.request(p, init, id), remove: (id) => this.removeHost(id),
    });
    if (changed) {
      const pool = this.getSocketPool(tx);
      pool.ensureForAllHosts();
      pool.sendWatchAll();
      this.emit();
    }
  }

  async syncOwnedNodes(nodes: readonly OwnedNodeView[], fallbackRelayUrl = ""): Promise<void> {
    if (this.relayShell) return;
    if (nodes.length === 0 && this.hosts.size === 0 && !this.transport) return;
    const tx = await this.loadTransport();
    if (await tx.mergeOwnedNodesIntoHostMap(this.hosts, nodes, fallbackRelayUrl, (id) => this.removeHost(id))) {
      this.installWakeListeners(tx);
      this.getSocketPool(tx).ensureForAllHosts();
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
      hasEverConnected: this.socketPoolInstance?.hasEverConnected ?? false,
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

  private async hydrateSavedHosts(tx: RelayTransportModule, loadBrowserIdentity: boolean): Promise<PairedHost[]> {
    const saved = await tx.loadPairedHosts();
    if (loadBrowserIdentity) {
      this.identity = await tx.loadOrCreateClientIdentity();
    }
    for (const h of saved) {
      this.hosts.set(h.deviceId, tx.buildHostStateFromPaired(h));
    }
    return saved;
  }

  /** Called once at app boot. Detects relay shell vs local desktop and hydrates paired hosts lazily. */
  async bootstrap(): Promise<{ remoteMode: boolean; relayShell: boolean; pairError?: string }> {
    const rawHash = typeof window !== "undefined" ? window.location.hash : "";
    const hasPairHash = rawHash.includes("pair=");
    const { isRelay: isRelayOrigin, confirmedLocal } = await resolveRelayOrigin(hasPairHash);

    if (!isRelayOrigin) {
      this.relayShell = false;
      this.activeHostId = "";
      // Only wipe legacy browser WebCrypto identity when confirmed to be running on local desktop daemon;
      // never destroy a phone/PWA identity on transient 502/offline boot failures.
      if (confirmedLocal) {
        if (this.transport) void this.transport.clearStoredClientIdentity();
        else void clearStoredVaultIdentityLite();
      }
      try {
        const hasHosts = this.hosts.size > 0 || (await hasStoredVaultHostsLite());
        if (hasHosts) {
          const tx = await this.loadTransport();
          const saved = await this.hydrateSavedHosts(tx, false);
          if (saved.length > 0) {
            await this.refreshOwnedNodes();
            this.installWakeListeners(tx);
            this.getSocketPool(tx).ensureForAllHosts();
            this.emit();
          }
        }
      } catch {
        // IndexedDB unavailable in restricted environments — keep pure local mode
      }
      return { remoteMode: false, relayShell: false };
    }

    const tx = await this.loadTransport();
    const hashPayload = hasPairHash ? tx.parsePairingInput(rawHash) : null;
    this.relayShell = true;
    this.installWakeListeners(tx);
    const saved = await this.hydrateSavedHosts(tx, true);
    const storedActive = readStoredActiveHostId();
    this.activeHostId = storedActive && this.hosts.has(storedActive) ? storedActive : (saved[0]?.deviceId ?? "");
    this.getSocketPool(tx).ensureForAllHosts();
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
    const tx = await this.loadTransport();
    host.deviceName = trimmed;
    await tx.savePairedHost(tx.toPairedHostRecord(host));
    this.emit();
  }

  async removeHost(deviceId: string): Promise<void> {
    this.media.evict(deviceId + "|");
    if (!this.transport && !this.hosts.has(deviceId) && !this.sessions.has(deviceId) && this.activeHostId !== deviceId) {
      return;
    }
    const tx = await this.loadTransport();
    this.dropSession(deviceId, "removed", tx);
    this.hosts.delete(deviceId);
    const deleted = tx.deletePairedHost(deviceId);
    if (this.activeHostId === deviceId) {
      this.activeHostId = this.relayShell ? (Array.from(this.hosts.keys())[0] ?? "") : "";
      clearViewCache();
      if (this.relayShell) writeStoredActiveHostId(this.activeHostId);
    }
    this.socketPoolInstance?.sendWatchAll();
    this.emit();
    await deleted;
  }

  async pairFromPayload(rawInput: string, opts?: PairPayloadOptions): Promise<RelayHostState> {
    if (this.remoteDisabled) throw new Error(tr("请先启用本机远程互联", "Enable remote access first"));
    const tx = await this.loadTransport();
    const parsed = tx.parsePairingInput(rawInput);
    if (!parsed) throw new Error(tr("无效的配对链接或二维码内容", "Invalid pairing link or QR code"));
    if (opts?.localDeviceId && parsed.deviceId === opts.localDeviceId) {
      throw new Error(tr("不能配对本机自己，请粘贴另一台电脑的配对链接", "Cannot pair with this computer itself — paste a pairing link from another computer"));
    }
    if (this.relayShell && !this.identity) this.identity = await tx.loadOrCreateClientIdentity();
    if (opts?.clientName?.trim()) this.desktopClientName = opts.clientName.trim();
    const handshakeOpts: HandshakeClientOptions = {
      clientName: opts?.clientName?.trim() || (!this.relayShell ? this.desktopClientName || undefined : undefined),
      clientKind: opts?.clientKind ?? (this.relayShell ? "mobile" : "desktop"),
    };

    const now = new Date().toISOString();
    const hostState = tx.buildPendingHostStateFromPairing(parsed, tx.formatFingerprint(parsed.deviceId), now);
    const prevHost = this.hosts.get(parsed.deviceId);
    this.hosts.set(parsed.deviceId, hostState);
    this.emit();

    const pool = this.getSocketPool(tx);
    let sess: LiveSession;
    try {
      const ws = await pool.openOrGet(parsed.relay, parsed.token);
      sess = await this.performHandshake(tx, ws, hostState, tx.b64uDecode(parsed.pairSecret), handshakeOpts);
    } catch (err) {
      if (prevHost) this.hosts.set(parsed.deviceId, prevHost);
      else this.hosts.delete(parsed.deviceId);
      this.emit();
      throw err;
    }
    this.sessions.set(hostState.deviceId, sess);
    this.sessionById.set(sess.sessionId, sess);
    await tx.savePairedHost(tx.toPairedHostRecord(hostState));
    this.installWakeListeners(tx);
    if (opts?.activate ?? this.relayShell) {
      this.activeHostId = hostState.deviceId;
      clearViewCache();
      if (this.relayShell) writeStoredActiveHostId(hostState.deviceId);
    }
    pool.sendWatchAll();
    this.emit();
    if (this.relayShell) void this.refreshRemoteOwnedNodes(hostState.deviceId);
    return hostState;
  }

  private installWakeListeners(tx: RelayTransportModule): void {
    if (this.wakeInstalled) return;
    this.wakeInstalled = true;
    tx.installRelayWakeListeners(
      () => this.wakeAndVerify(),
      () => { if (!tx.shouldSkipHiddenIdleProbe()) this.probeIdleSessions(); },
    );
  }

  private probeIdleSessions(): void {
    const sess = this.sessions.get(this.activeHostId);
    if (sess) void this.probeSessionOrReset(sess, true);
  }

  handleNetworkChange(transport: string): void {
    if (!this.transport && this.hosts.size === 0) return;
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
    if (!this.transport && this.hosts.size === 0) return;
    this.socketPoolInstance?.clearReconnectTimers();
    const active = this.sessions.get(this.activeHostId);
    if (active) void this.probeSessionOrReset(active);
    if (this.transport) {
      this.getSocketPool(this.transport).ensureForAllHosts();
    }
  }

  private async probeSessionOrReset(sess: LiveSession, idleOnly = false): Promise<void> {
    const host = this.hosts.get(sess.deviceId);
    if (!host || this.sessions.get(sess.deviceId) !== sess) return;
    const tx = await this.loadTransport();
    const pool = this.getSocketPool(tx);
    if (idleOnly && !sess.directWs && Date.now() - pool.getLastActivity(host.relayUrl, host.token) <= 30000) return;
    const ws = sess.directWs ?? pool.getSocket(host.relayUrl, host.token);
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const pingId = tx.randomId("p");
    const ok = await tx.pingTunnelSession(pingId, this.pendingPings, () =>
      this.sendEncrypted(sess, { t: "ping", id: pingId }),
    );
    if (ok || this.sessions.get(sess.deviceId) !== sess) return;
    if (sess.directWs) {
      this.dropSession(sess.deviceId, "session_closed", tx);
      this.emit();
    } else if (pool.getSocket(host.relayUrl, host.token) === ws) {
      try { ws.close(); } catch { /* ignore */ }
    }
  }

  private async performHandshake(
    tx: RelayTransportModule,
    ws: WebSocket,
    host: RelayHostState,
    pairSecret?: Uint8Array,
    clientOpts?: HandshakeClientOptions,
  ): Promise<LiveSession> {
    const signer = this.relayShell
      ? tx.webCryptoHandshakeSigner((this.identity ??= await tx.loadOrCreateClientIdentity()))
      : tx.signLocalDeviceHandshake;
    const resolvedOpts: HandshakeClientOptions = clientOpts ?? {
      clientName: !this.relayShell ? this.desktopClientName || undefined : undefined,
      clientKind: this.relayShell ? "mobile" : "desktop",
    };
    const { sessionId, clientId, ephPriv, ephPubB64, nonceB64, payload } = await tx.buildHandshakeInitBundle(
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
        daemonSignPub: tx.b64uDecode(host.signPubB64),
        resolve: (sess, resp) => {
          if (this.remoteDisabled || this.hosts.get(host.deviceId) !== host) {
            reject(new Error(tx.formatRelayDropReason("removed")));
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
          void tx.savePairedHost(tx.toPairedHostRecord(host));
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

    const promise = (async () => {
      try {
        const tx = await this.loadTransport();
        const pool = this.getSocketPool(tx);
        const hs = tx.makeVoucherAwareHandshake({
          relayShell: this.relayShell, hosts: this.hosts, sessions: this.sessions,
          performHandshake: (s, target, voucher) =>
            this.performHandshake(tx, s, target, undefined, voucher ? { clientKind: "mobile", voucher } : undefined),
          request: (p, init, devId) => this.request(p, init, devId),
        });
        const lanSess = tx.shouldAttemptDirectLan(this.relayShell) ? await tx.establishDirectLanSession({
          host,
          performHandshake: hs,
          onEnvelope: (env) => void this.handleEnvelope(env),
          onSessionClosed: (s) => {
            if (this.sessionById.get(s.sessionId) === s) { this.dropSession(host.deviceId, "session_closed", tx); this.emit(); }
          },
        }) : null;
        if (lanSess) {
          this.sessions.set(targetId, lanSess);
          this.sessionById.set(lanSess.sessionId, lanSess);
          this.emit();
          return lanSess;
        }
        if (this.remoteDisabled || this.hosts.get(targetId) !== host) throw new Error(tx.formatRelayDropReason("removed"));
        const ws = await pool.openOrGet(host.relayUrl, host.token);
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

  private dropSession(deviceId: string, reason: string, tx?: RelayTransportModule): void {
    this.media.evict(deviceId + "|");
    const sess = this.sessions.get(deviceId);
    if (!sess) return;
    this.sessions.delete(deviceId);
    this.sessionById.delete(sess.sessionId);
    const mod = tx ?? this.transport;
    if (mod) {
      mod.teardownLiveSession(sess, reason);
    } else {
      void this.loadTransport().then((loaded) => loaded.teardownLiveSession(sess, reason));
    }
    const h = this.hosts.get(deviceId);
    if (h) h.sessionReady = false;
  }

  private async handleHandshakeResp(tx: RelayTransportModule, sessionId: string, resp: HandshakeResp): Promise<void> {
    const hs = this.handshakes.get(sessionId);
    if (!hs) return;
    this.handshakes.delete(sessionId);
    clearTimeout(hs.timer);
    try {
      hs.resolve(await tx.verifyHandshakeRespAndDerive(hs, resp), resp);
    } catch (err) {
      hs.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private async handleTunnelFrame(tx: RelayTransportModule, sess: LiveSession, seq: number, ct: string): Promise<void> {
    if (this.sessionById.get(sess.sessionId) !== sess) return;
    let tf: TunnelFrame;
    try {
      tf = await sess.cipher.openJson<TunnelFrame>(seq, ct);
    } catch {
      if (this.sessionById.get(sess.sessionId) === sess) {
        this.dropSession(sess.deviceId, "decryption_failed", tx);
        this.emit();
      }
      return;
    }
    tx.routeDecryptedTunnelFrame(sess, tf, this.pendingPings);
  }

  private async handleEnvelope(env: WireEnvelope): Promise<void> {
    const tx = await this.loadTransport();
    if (env.op === "device_status" && env.deviceId) {
      const h = this.hosts.get(env.deviceId);
      if (h) {
        const activeSess = this.sessions.get(h.deviceId);
        const hasDirectLan = Boolean(activeSess?.directWs && activeSess.directWs.readyState === WebSocket.OPEN);
        const wasReady = h.online && h.statusKnown && h.sessionReady;
        h.online = Boolean(env.online) || hasDirectLan;
        h.statusKnown = true;
        if (env.deviceName) h.deviceName = env.deviceName;
        if (!h.online) this.dropSession(h.deviceId, "device_offline", tx);
        else if (!wasReady && h.deviceId === this.activeHostId) void this.ensureSession(h.deviceId).catch(() => {});
        this.emit();
      }
      return;
    }
    if (env.op === "hs_resp" && env.sessionId) {
      await this.handleHandshakeResp(tx, env.sessionId, env.payload as HandshakeResp);
      return;
    }
    if (env.op === "error" && env.sessionId) {
      const hs = this.handshakes.get(env.sessionId);
      if (hs) {
        this.handshakes.delete(env.sessionId);
        clearTimeout(hs.timer);
        if (env.error === "client_revoked") this.media.evict(hs.deviceId + "|");
        hs.reject(new Error(tx.formatRelayHandshakeError(env.error)));
      }
      return;
    }
    if (env.op === "session_close" && env.sessionId) {
      const sess = this.sessionById.get(env.sessionId);
      if (sess) {
        const reason = env.error || "session_closed";
        sess.recvChain = sess.recvChain.catch(() => {}).then(() => {
          if (this.sessionById.get(sess.sessionId) === sess) {
            this.dropSession(sess.deviceId, reason, tx);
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
        sess.recvChain = sess.recvChain.catch(() => {}).then(() => this.handleTunnelFrame(tx, sess, seq, ct));
      }
    }
  }

  private async sendEncrypted(sess: LiveSession, frame: TunnelFrame): Promise<void> {
    const tx = await this.loadTransport();
    const pool = this.getSocketPool(tx);
    return tx.enqueueEncryptedTunnelFrame({
      sess,
      isCurrent: () => this.sessionById.get(sess.sessionId) === sess,
      encodePlaintext: () => tx.encodeTunnelFrameWithinBudget(frame, sess.deviceId, sess.sessionId),
      resolveSocket: async () => {
        const host = this.hosts.get(sess.deviceId);
        if (!host) throw new Error(tr("目标设备不存在", "Target device does not exist"));
        return sess.directWs ?? pool.openOrGet(host.relayUrl, host.token);
      },
      closedMessage: () => tx.formatRelayDropReason("session_closed"),
      disconnectedMessage: (direct) => tx.formatRelayDropReason(direct ? "session_closed" : "relay_disconnected"),
    });
  }

  async request(
    path: string,
    init?: RequestInit & { timeoutMs?: number; stream?: boolean },
    deviceId?: string,
  ): Promise<TunneledResponse> {
    const tx = await this.loadTransport();
    const streamed = await tx.tryDirectLanStreamRequest(() => this.ensureSession(deviceId), path, init);
    if (streamed) return streamed;
    const payload = await tx.encodeTunnelRequestPayload(init);
    const timeoutMs = init?.timeoutMs && init.timeoutMs > 0 ? init.timeoutMs : 25000;
    const isIdempotent = payload.method === "GET" || payload.method === "HEAD";
    return tx.runWithIdempotentRetry(
      isIdempotent,
      (msg) =>
        msg === tx.formatRelayDropReason("relay_disconnected") ||
        msg === tx.formatRelayDropReason("session_closed") ||
        msg === tx.formatRelayDropReason("decryption_failed"),
      async () =>
        tx.dispatchTunneledHttpFrame(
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
    if (this.transport) {
      const tx = this.transport;
      return tx.openTunneledSSE({
        sseId: tx.randomId("e"),
        path,
        ensureSession: () => this.ensureSession(targetId),
        sendEncrypted: (sess, frame) => this.sendEncrypted(sess, frame),
        onEvent,
        onClose,
      });
    }
    let closed = false;
    let innerClose: (() => void) | null = null;
    void this.loadTransport().then((tx) => {
      if (closed) return;
      innerClose = tx.openTunneledSSE({
        sseId: tx.randomId("e"),
        path,
        ensureSession: () => this.ensureSession(targetId),
        sendEncrypted: (sess, frame) => this.sendEncrypted(sess, frame),
        onEvent,
        onClose,
      });
    }).catch(() => {
      if (!closed) onClose?.();
    });
    return () => {
      closed = true;
      innerClose?.();
    };
  }

  openWS(
    path: string,
    handlers: TunnelWSHandlers,
    deviceId?: string,
  ): { send: (data: string | Uint8Array) => void; close: () => void } {
    const targetId = deviceId || this.activeHostId;
    if (this.transport) {
      const tx = this.transport;
      return tx.openTunneledWS({
        wsId: tx.randomId("w"),
        path,
        handlers,
        ensureSession: () => this.ensureSession(targetId),
        sendEncrypted: (sess, frame) => this.sendEncrypted(sess, frame),
      });
    }
    let closed = false;
    let inner: { send: (data: string | Uint8Array) => void; close: () => void } | null = null;
    const queued: Array<string | Uint8Array> = [];
    void this.loadTransport().then((tx) => {
      if (closed) return;
      inner = tx.openTunneledWS({
        wsId: tx.randomId("w"),
        path,
        handlers,
        ensureSession: () => this.ensureSession(targetId),
        sendEncrypted: (sess, frame) => this.sendEncrypted(sess, frame),
      });
      for (const item of queued.splice(0)) inner.send(item);
    }).catch(() => {
      if (!closed) handlers.onClose?.("transport_load_failed");
    });
    return {
      send: (data) => {
        if (closed) return;
        if (inner) inner.send(data);
        else queued.push(data);
      },
      close: () => {
        closed = true;
        queued.length = 0;
        inner?.close();
      },
    };
  }

  acquireBlobUrl(path: string, deviceId = this.activeHostId, retry = 0) {
    return this.media.acquire(deviceId + "|" + path, retry, () => this.fetchMedia(path, deviceId));
  }

  async fetchMedia(path: string, deviceId?: string) {
    const tx = await this.loadTransport();
    return tx.fetchTunneledMedia((p, init) => this.request(p, init, deviceId), path);
  }

  async fetchBlob(path: string, deviceId?: string): Promise<Blob> {
    return (await this.fetchMedia(path, deviceId)).blob;
  }
}

export const relayClient = new RelayClientManager();
