import { RelayMediaPool } from "./relayMediaPool.ts";
// Multi-host E2EE Relay Client for Mobile PWA mode.
// Multiplexes encrypted HTTP & SSE tunnels across paired Clowder daemons over the blind relay hub.

import {
  b64uDecode,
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
import {
  ACTIVE_HOST_STORAGE_KEY,
  RELAY_MAX_SEND_ENVELOPE_BYTES,
  buildHandshakeInitBundle,
  buildRelaySnapshot,
  decodeTunneledHttpResponse,
  encodeTunnelRequestPayload,
  estimateEncryptedEnvelopeBytes,
  formatRelayDropReason,
  formatRelayFrameTooLargeMessage,
  formatRelayHandshakeError,
  parseSSEChunks,
  randomId,
  te,
  toPairedHostRecord,
  toRelayClientWSURL,
  verifyHandshakeRespAndDerive,
  type HandshakeResp,
  type LiveSession,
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
  type PhoneNameNavigatorLike,
  type RelayClientSnapshot,
  type RelayHostState,
  type TunneledResponse,
} from "./relayClientHelpers.ts";

class RelayClientManager {
  private remoteMode = false;
  private identity: ClientIdentity | null = null;
  private hosts = new Map<string, RelayHostState>();
  private activeHostId = "";
  private listeners = new Set<() => void>();
  private snapshot: RelayClientSnapshot = {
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

  isRemoteMode(): boolean { return this.remoteMode; }
  getActiveHostId(): string { return this.activeHostId; }
  getSnapshot(): RelayClientSnapshot { return this.snapshot; }

  private buildSnapshot(): RelayClientSnapshot {
    return buildRelaySnapshot({
      remoteMode: this.remoteMode,
      hosts: this.hosts.values(),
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

  /** Called once at app boot. Detects if served from `clowder relay` or opened with `#pair=`. */
  async bootstrap(): Promise<{ remoteMode: boolean; pairError?: string }> {
    const rawHash = typeof window !== "undefined" ? window.location.hash : "";
    const hashPayload = rawHash.includes("pair=") ? parsePairingInput(rawHash) : null;

    let isRelayOrigin = Boolean(hashPayload);
    if (!isRelayOrigin && typeof fetch === "function") {
      try {
        const res = await fetch("/api/v1/health", { cache: "no-store" });
        if (res.ok) {
          const data = (await res.json()) as { mode?: string };
          if (data.mode === "relay") {
            isRelayOrigin = true;
          }
        }
      } catch {
        // Ignore network errors on boot
      }
    }

    if (!isRelayOrigin) {
      this.remoteMode = false;
      return { remoteMode: false };
    }

    this.remoteMode = true;
    this.installWakeListeners();
    this.identity = await loadOrCreateClientIdentity();
    const saved = await loadPairedHosts();
    for (const h of saved) {
      this.hosts.set(h.deviceId, { ...h, online: false, statusKnown: false, sessionReady: false });
    }

    const storedActive =
      typeof localStorage !== "undefined" ? localStorage.getItem(ACTIVE_HOST_STORAGE_KEY) ?? "" : "";
    if (storedActive && this.hosts.has(storedActive)) {
      this.activeHostId = storedActive;
    } else if (saved.length > 0) {
      this.activeHostId = saved[0].deviceId;
    }

    this.ensureSocketsForAllHosts();
    this.emit();

    let pairError: string | undefined;
    if (hashPayload) {
      // Immediately scrub pairing secret from address bar & history.
      try {
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
      } catch {
        // ignore
      }
      try {
        await this.pairFromPayload(rawHash);
      } catch (err) {
        pairError = err instanceof Error ? err.message : String(err);
      }
    } else if (this.activeHostId) {
      // Best-effort warm up active host session
      void this.ensureSession(this.activeHostId).catch(() => {});
    }

    return { remoteMode: true, pairError };
  }

  setActiveHost(deviceId: string): void {
    if (!this.hosts.has(deviceId)) return;
    if (this.activeHostId === deviceId) return;
    this.activeHostId = deviceId;
    try {
      localStorage.setItem(ACTIVE_HOST_STORAGE_KEY, deviceId);
    } catch {
      // ignore
    }
    this.emit();
    void this.ensureSession(deviceId).catch(() => {});
  }

  async removeHost(deviceId: string): Promise<void> {
    this.dropSession(deviceId, "removed");
    this.hosts.delete(deviceId);
    await deletePairedHost(deviceId);
    if (this.activeHostId === deviceId) {
      const next = Array.from(this.hosts.keys())[0] ?? "";
      this.activeHostId = next;
      try {
        if (next) localStorage.setItem(ACTIVE_HOST_STORAGE_KEY, next);
        else localStorage.removeItem(ACTIVE_HOST_STORAGE_KEY);
      } catch {
        // ignore
      }
    }
    this.sendWatchOnAllSockets();
    this.emit();
  }

  async pairFromPayload(rawInput: string): Promise<RelayHostState> {
    const parsed = parsePairingInput(rawInput);
    if (!parsed) {
      throw new Error(tr("无效的配对链接或二维码内容", "Invalid pairing link or QR code"));
    }
    if (!this.identity) {
      this.identity = await loadOrCreateClientIdentity();
    }
    const now = new Date().toISOString();
    const hostState: RelayHostState = {
      deviceId: parsed.deviceId,
      deviceName: parsed.deviceName,
      relayUrl: parsed.relay,
      token: parsed.token,
      signPubB64: parsed.signPub,
      fingerprint: formatFingerprint(parsed.deviceId),
      pairedAt: now,
      lastConnectedAt: now,
      online: true,
      statusKnown: true,
      sessionReady: false,
    };
    const prevHost = this.hosts.get(parsed.deviceId);
    this.hosts.set(parsed.deviceId, hostState);
    this.emit();

    let sess: LiveSession;
    try {
      const ws = await this.openOrGetSocket(parsed.relay, parsed.token);
      const pairSecret = b64uDecode(parsed.pairSecret);
      sess = await this.performHandshake(ws, hostState, pairSecret);
    } catch (err) {
      if (prevHost) {
        this.hosts.set(parsed.deviceId, prevHost);
      } else {
        this.hosts.delete(parsed.deviceId);
      }
      this.emit();
      throw err;
    }
    this.sessions.set(hostState.deviceId, sess);
    this.sessionById.set(sess.sessionId, sess);

    const savedHost: PairedHost = {
      deviceId: hostState.deviceId,
      deviceName: hostState.deviceName,
      relayUrl: hostState.relayUrl,
      token: hostState.token,
      signPubB64: hostState.signPubB64,
      fingerprint: hostState.fingerprint,
      pairedAt: now,
      lastConnectedAt: now,
    };
    await savePairedHost(savedHost);
    this.activeHostId = hostState.deviceId;
    try {
      localStorage.setItem(ACTIVE_HOST_STORAGE_KEY, hostState.deviceId);
    } catch {
      // ignore
    }
    this.sendWatchOnAllSockets();
    this.emit();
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
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      this.probeIdleSessions();
    }, 25000);
  }

  private probeIdleSessions(): void {
    if (!this.remoteMode || !this.activeHostId) return;
    const sess = this.sessions.get(this.activeHostId);
    const host = this.hosts.get(this.activeHostId);
    if (!sess || !host) return;
    const key = this.socketKey(host.relayUrl, host.token);
    const ws = this.sockets.get(key);
    const last = this.lastActivity.get(key) ?? 0;
    if (ws && ws.readyState === WebSocket.OPEN && Date.now() - last > 30000) {
      void this.probeSessionOrReset(sess, key, ws);
    }
  }

  /** Immediately resumes relay sockets after mobile sleep/backgrounding and checks half-open tunnels. */
  wakeAndVerify(): void {
    if (!this.remoteMode || this.hosts.size === 0) return;
    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();

    const seen = new Set<string>();
    for (const h of this.hosts.values()) {
      const key = this.socketKey(h.relayUrl, h.token);
      if (seen.has(key)) continue;
      seen.add(key);
      const ws = this.sockets.get(key);
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        this.reconnectAttempts.set(key, 0);
        void this.openOrGetSocket(h.relayUrl, h.token).catch(() => {
          this.scheduleSocketReconnect(h.relayUrl, h.token);
        });
      } else if (ws.readyState === WebSocket.OPEN) {
        this.sendWatchForSocket(key, ws);
        // Probe active host's E2EE tunnel to catch silently dead sockets after phone sleep.
        const activeSess = this.activeHostId ? this.sessions.get(this.activeHostId) : undefined;
        if (activeSess && this.socketKey(h.relayUrl, h.token) === key) {
          void this.probeSessionOrReset(activeSess, key, ws);
        }
      }
    }
  }

  private async probeSessionOrReset(sess: LiveSession, key: string, ws: WebSocket): Promise<void> {
    const pingId = randomId("p");
    const ok = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPings.delete(pingId);
        resolve(false);
      }, 4000);
      this.pendingPings.set(pingId, {
        resolve: () => {
          clearTimeout(timer);
          resolve(true);
        },
        timer,
      });
      void this.sendEncrypted(sess, { t: "ping", id: pingId }).catch(() => {
        clearTimeout(timer);
        this.pendingPings.delete(pingId);
        resolve(false);
      });
    });
    if (!ok && this.sockets.get(key) === ws) {
      try { ws.close(); } catch { /* ignore */ }
    }
  }

  private socketKey(relayUrl: string, token?: string): string {
    return `${relayUrl.replace(/\/+$/, "")}|${token ?? ""}`;
  }

  private ensureSocketsForAllHosts(): void {
    const seen = new Set<string>();
    for (const h of this.hosts.values()) {
      const key = this.socketKey(h.relayUrl, h.token);
      if (seen.has(key)) continue;
      seen.add(key);
      void this.openOrGetSocket(h.relayUrl, h.token).catch(() => {});
    }
  }

  private openOrGetSocket(relayUrl: string, token?: string): Promise<WebSocket> {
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
        if (this.sockets.get(key) === ws) {
          this.sockets.delete(key);
        }
        // Mark sessions dropped & status unknown while relay socket reconnects (avoid false "offline" screen).
        for (const h of this.hosts.values()) {
          if (this.socketKey(h.relayUrl, h.token) === key) {
            h.statusKnown = false;
            h.sessionReady = false;
            this.dropSession(h.deviceId, "relay_disconnected");
          }
        }
        this.emit();
        if (!settled) {
          settled = true;
          reject(new Error(tr("中继连接已断开", "Relay connection closed")));
        }
        // Schedule reconnect if hosts still use this relay; planned relay restarts (1001) use jittered quick reconnect.
        this.scheduleSocketReconnect(relayUrl, token, ev.code === 1001);
      });

      ws.addEventListener("error", () => {
        if (!settled) {
          settled = true;
          reject(new Error(tr("无法连接到中继服务器", "Cannot connect to relay server")));
        }
      });
    });
  }

  private scheduleSocketReconnect(relayUrl: string, token?: string, plannedRestart = false): void {
    const key = this.socketKey(relayUrl, token);
    if (this.reconnectTimers.has(key)) return;
    const stillUsed = Array.from(this.hosts.values()).some(
      (h) => this.socketKey(h.relayUrl, h.token) === key,
    );
    if (!stillUsed) return;
    const attempt = plannedRestart ? 0 : (this.reconnectAttempts.get(key) ?? 0);
    const delays = [600, 1200, 2500, 5000];
    const delay = plannedRestart
      ? 300 + Math.floor(Math.random() * 600)
      : delays[Math.min(attempt, delays.length - 1)];
    this.reconnectAttempts.set(key, attempt + 1);
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(key);
      void this.openOrGetSocket(relayUrl, token).catch(() => {
        this.scheduleSocketReconnect(relayUrl, token);
      });
    }, delay);
    this.reconnectTimers.set(key, timer);
  }

  private sendWatchOnAllSockets(): void {
    for (const [key, ws] of this.sockets.entries()) {
      if (ws.readyState === WebSocket.OPEN) {
        this.sendWatchForSocket(key, ws);
      }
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
  ): Promise<LiveSession> {
    if (!this.identity) {
      this.identity = await loadOrCreateClientIdentity();
    }
    const { sessionId, ephPriv, ephPubB64, nonceB64, payload } = await buildHandshakeInitBundle(
      this.identity,
      host.deviceId,
      pairSecret,
    );

    return new Promise<LiveSession>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.handshakes.delete(sessionId);
        reject(new Error(tr("与目标电脑握手超时", "Handshake with host timed out")));
      }, 12000);

      this.handshakes.set(sessionId, {
        deviceId: host.deviceId,
        sessionId,
        clientEphPriv: ephPriv,
        clientEphPubB64: ephPubB64,
        clientNonceB64: nonceB64,
        daemonSignPub: b64uDecode(host.signPubB64),
        resolve: (sess, resp) => {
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

      ws.send(
        JSON.stringify({
          op: "hs_init",
          deviceId: host.deviceId,
          sessionId,
          payload,
        }),
      );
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
    if (!host) throw new Error(tr("未找到目标电脑", "Target computer not found"));

    const promise = (async () => {
      try {
        const ws = await this.openOrGetSocket(host.relayUrl, host.token);
        const sess = await this.performHandshake(ws, host);
        this.sessions.set(targetId, sess);
        this.sessionById.set(sess.sessionId, sess);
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
    const h = this.hosts.get(deviceId);
    if (h) {
      h.sessionReady = false;
    }
  }

  private async handleHandshakeResp(sessionId: string, resp: HandshakeResp): Promise<void> {
    const hs = this.handshakes.get(sessionId);
    if (!hs) return;
    this.handshakes.delete(sessionId);
    clearTimeout(hs.timer);
    try {
      if (!this.identity) throw new Error("missing client identity");
      hs.resolve(await verifyHandshakeRespAndDerive(this.identity, hs, resp), resp);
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
    if (tf.t === "pong" && tf.id) {
      const p = this.pendingPings.get(tf.id);
      if (p) { this.pendingPings.delete(tf.id); p.resolve(); }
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
      if (stream) { sess.sseStreams.delete(tf.id); stream.onClose?.(); }
    }
  }

  private async handleEnvelope(env: WireEnvelope): Promise<void> {
    if (env.op === "device_status" && env.deviceId) {
      const h = this.hosts.get(env.deviceId);
      if (h) {
        const wasReady = h.online && h.statusKnown && h.sessionReady;
        h.online = Boolean(env.online);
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
      const ptBytes = te.encode(JSON.stringify(frame)).byteLength;
      const envelopeMetaBytes = te.encode(
        JSON.stringify({
          op: "frame",
          deviceId: sess.deviceId,
          sessionId: sess.sessionId,
          seq: 9999999999,
          ct: "",
        }),
      ).byteLength;
      if (estimateEncryptedEnvelopeBytes(ptBytes, envelopeMetaBytes) > RELAY_MAX_SEND_ENVELOPE_BYTES) {
        throw new Error(formatRelayFrameTooLargeMessage());
      }
      const ws = await this.openOrGetSocket(host.relayUrl, host.token);
      if (this.sessionById.get(sess.sessionId) !== sess) {
        throw new Error(formatRelayDropReason("session_closed"));
      }
      const { seq, ctB64 } = await sess.cipher.sealJson(frame);
      if (ws.readyState !== (typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1)) {
        throw new Error(formatRelayDropReason("relay_disconnected"));
      }
      ws.send(JSON.stringify({
        op: "frame", deviceId: sess.deviceId, sessionId: sess.sessionId, seq, ct: ctB64,
      }));
    };
    const next = sess.sendChain.catch(() => {}).then(run);
    sess.sendChain = next.catch(() => {});
    return next;
  }

  async request(path: string, init?: RequestInit & { timeoutMs?: number }, deviceId?: string): Promise<TunneledResponse> {
    const payload = await encodeTunnelRequestPayload(init);
    const timeoutMs = init?.timeoutMs && init.timeoutMs > 0 ? init.timeoutMs : 25000;
    const isIdempotent = payload.method === "GET" || payload.method === "HEAD";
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
    const reqId = randomId("r");
    return new Promise<TunneledResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        sess.pendingHttp.delete(reqId);
        const h = this.hosts.get(sess.deviceId);
        if (h) {
          const key = this.socketKey(h.relayUrl, h.token);
          const ws = this.sockets.get(key);
          if (ws && ws.readyState === WebSocket.OPEN) void this.probeSessionOrReset(sess, key, ws);
        }
        reject(new Error(tr("远程请求超时", "Remote request timed out")));
      }, timeoutMs);
      sess.pendingHttp.set(reqId, { resolve, reject, timer });
      void this.sendEncrypted(sess, { t: "http_req", id: reqId, method: payload.method, path, headers: payload.headers, bodyB64: payload.bodyB64 }).catch((err) => {
        clearTimeout(timer);
        sess.pendingHttp.delete(reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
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
        sess.sseStreams.set(sseId, {
          id: sseId,
          path,
          buffer: "",
          onEvent,
          onClose: () => {
            if (!closed) onClose?.();
          },
        });
        await this.sendEncrypted(sess, {
          t: "sse_open",
          id: sseId,
          path,
        });
      })
      .catch(() => {
        if (!closed) onClose?.();
      });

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
    return this.media.acquire(deviceId + "|" + path, retry, () => this.fetchBlob(path, deviceId));
  }

  async fetchBlob(path: string, deviceId?: string): Promise<Blob> {
    const res = await this.request(path, { method: "GET" }, deviceId);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return new Blob([res.bytes.slice()], { type: res.headers["Content-Type"] || "application/octet-stream" });
  }
}

export const relayClient = new RelayClientManager();
