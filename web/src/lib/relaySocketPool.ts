import { tr } from "./i18n.ts";
import { toRelayClientWSURL, type RelayHostState } from "./relayClientHelpers.ts";
import { waitForConnectingSocket } from "./relayLanTunnel.ts";
import { formatRelayDropReason, type WireEnvelope } from "./relayTunnelCodec.ts";
import { computeRelayReconnectDelayMs } from "./relayTunnelWS.ts";

export interface RelaySocketPoolHooks {
  isDisabled: () => boolean;
  getHosts: () => Iterable<RelayHostState>;
  onEnvelope: (env: WireEnvelope) => void;
  onSocketClosed: (key: string) => void;
  onStateChange: () => void;
  createSocket?: (url: string) => WebSocket;
  sockets?: Map<string, WebSocket>;
}

export function relaySocketKey(relayUrl: string, token?: string): string {
  return `${relayUrl.replace(/\/+$/, "")}|${token ?? ""}`;
}

/**
 * Manages multiplexed blind-relay WebSocket connections keyed by (relayUrl, token),
 * including watch subscriptions, idle activity timestamps, and exponential backoff reconnects.
 */
export class RelaySocketPool {
  readonly sockets: Map<string, WebSocket>;
  private lastActivity = new Map<string, number>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private reconnectAttempts = new Map<string, number>();
  private hasEverConnectedFlag = false;
  private hooks: RelaySocketPoolHooks;

  constructor(hooks: RelaySocketPoolHooks) {
    this.hooks = hooks;
    this.sockets = hooks.sockets ?? new Map<string, WebSocket>();
  }

  get hasEverConnected(): boolean {
    return this.hasEverConnectedFlag;
  }

  getSocket(relayUrl: string, token?: string): WebSocket | undefined {
    return this.sockets.get(relaySocketKey(relayUrl, token));
  }

  getLastActivity(relayUrl: string, token?: string): number {
    return this.lastActivity.get(relaySocketKey(relayUrl, token)) ?? 0;
  }

  closeAll(): void {
    this.clearReconnectTimers();
    for (const ws of this.sockets.values()) {
      try {
        ws.close();
      } catch {
        // ignore close errors
      }
    }
  }

  clearReconnectTimers(): void {
    for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
    this.reconnectTimers.clear();
  }

  ensureForAllHosts(): void {
    if (this.hooks.isDisabled()) return;
    const seen = new Set<string>();
    for (const h of this.hooks.getHosts()) {
      if (!h.relayUrl) continue;
      const key = relaySocketKey(h.relayUrl, h.token);
      if (seen.has(key)) continue;
      seen.add(key);
      const ws = this.sockets.get(key);
      if (ws?.readyState === WebSocket.OPEN) {
        this.sendWatchForSocket(key, ws);
      } else if (ws?.readyState !== WebSocket.CONNECTING) {
        this.reconnectAttempts.set(key, 0);
        void this.openOrGet(h.relayUrl, h.token).catch(() =>
          this.scheduleReconnect(h.relayUrl, h.token),
        );
      }
    }
  }

  openOrGet(relayUrl: string, token?: string): Promise<WebSocket> {
    if (this.hooks.isDisabled()) {
      return Promise.reject(new Error(formatRelayDropReason("session_closed")));
    }
    const key = relaySocketKey(relayUrl, token);
    const existing = this.sockets.get(key);
    if (existing && existing.readyState === WebSocket.OPEN) return Promise.resolve(existing);
    if (existing && existing.readyState === WebSocket.CONNECTING) {
      return waitForConnectingSocket(existing);
    }

    const factory = this.hooks.createSocket ?? ((url: string) => new WebSocket(url));
    return new Promise((resolve, reject) => {
      const ws = factory(toRelayClientWSURL(relayUrl, token));
      this.sockets.set(key, ws);
      let settled = false;

      ws.addEventListener("open", () => {
        settled = true;
        this.hasEverConnectedFlag = true;
        this.lastActivity.set(key, Date.now());
        this.reconnectAttempts.set(key, 0);
        this.sendWatchForSocket(key, ws);
        this.hooks.onStateChange();
        resolve(ws);
      });

      ws.addEventListener("message", (ev) => {
        this.lastActivity.set(key, Date.now());
        if (typeof ev.data !== "string") return;
        let env: WireEnvelope;
        try {
          env = JSON.parse(ev.data) as WireEnvelope;
        } catch {
          return;
        }
        this.hooks.onEnvelope(env);
      });

      ws.addEventListener("close", (ev) => {
        const isCurrent = this.sockets.get(key) === ws;
        if (isCurrent) {
          this.sockets.delete(key);
          this.hooks.onSocketClosed(key);
        }
        this.hooks.onStateChange();
        if (!settled) {
          settled = true;
          reject(new Error(tr("中继连接已断开", "Relay connection closed")));
        }
        if (isCurrent) {
          this.scheduleReconnect(relayUrl, token, ev.code === 1001);
        }
      });

      ws.addEventListener("error", () => {
        if (!settled) {
          settled = true;
          reject(new Error(tr("无法连接到中继服务器", "Cannot connect to relay server")));
        }
      });
    });
  }

  scheduleReconnect(relayUrl: string, token?: string, plannedRestart = false): void {
    const key = relaySocketKey(relayUrl, token);
    if (this.hooks.isDisabled() || this.reconnectTimers.has(key)) return;
    let hasHost = false;
    for (const h of this.hooks.getHosts()) {
      if (relaySocketKey(h.relayUrl, h.token) === key) {
        hasHost = true;
        break;
      }
    }
    if (!hasHost) return;
    const attempt = plannedRestart ? 0 : (this.reconnectAttempts.get(key) ?? 0);
    const delay = computeRelayReconnectDelayMs(attempt, plannedRestart);
    this.reconnectAttempts.set(key, attempt + 1);
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(key);
      if (!this.hooks.isDisabled()) {
        void this.openOrGet(relayUrl, token).catch(() => this.scheduleReconnect(relayUrl, token));
      }
    }, delay);
    this.reconnectTimers.set(key, timer);
  }

  sendWatchAll(): void {
    for (const [key, ws] of this.sockets.entries()) {
      if (ws.readyState === WebSocket.OPEN) this.sendWatchForSocket(key, ws);
    }
  }

  private sendWatchForSocket(key: string, ws: WebSocket): void {
    const deviceIds: string[] = [];
    for (const h of this.hooks.getHosts()) {
      if (relaySocketKey(h.relayUrl, h.token) === key) {
        deviceIds.push(h.deviceId);
      }
    }
    ws.send(JSON.stringify({ op: "watch", deviceIds }));
  }
}
