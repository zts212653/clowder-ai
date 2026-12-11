import { randomUUID } from 'node:crypto';

const CLIENT_CAPACITY = 32;
const CLIENT_TTL_MS = 8 * 60 * 60 * 1_000;

interface HomeWindowClient {
  ownerUserId: string;
  clientToken: string;
  expiresAt: number;
  socketId?: string;
  /** Heartbeat used only for stale/LRU eviction; never an authorization input. */
  lastSeen: number;
}

/** The existing bounded, ephemeral window capabilities; no durable data or execution authority lives here. */
export class HomeWindowCapabilities {
  private readonly clients = new Map<string, HomeWindowClient>();

  constructor(private readonly isConnected?: (ownerUserId: string, socketId: string) => boolean) {}

  private isSocketLive(client: HomeWindowClient): boolean {
    return Boolean(client.socketId && this.isConnected?.(client.ownerUserId, client.socketId));
  }

  private removeReleased(now: number, keepClientId?: string): void {
    for (const [id, client] of this.clients) {
      if (id === keepClientId) continue;
      // Expired entries whose socket is still live stay discoverable for owner HTTP renewal.
      const expired = client.expiresAt <= now && (!client.socketId || !this.isConnected || !this.isSocketLive(client));
      // A reconnect replaces the browser's clientId; the old socket binding is not live.
      const socketGone = Boolean(client.socketId) && Boolean(this.isConnected) && !this.isSocketLive(client);
      if (expired || socketGone) this.clients.delete(id);
    }
  }

  /** Prefer expired/disconnected entries, then least-recently-seen live ones so memory stays bounded. */
  private evictOne(now: number, keepClientId: string): void {
    let candidate: [string, HomeWindowClient] | undefined;
    const rank = (client: HomeWindowClient) =>
      client.expiresAt <= now ? 0 : this.isSocketLive(client) ? 2 : 1;
    for (const entry of this.clients) {
      if (entry[0] === keepClientId) continue;
      if (!candidate) {
        candidate = entry;
        continue;
      }
      const current = rank(entry[1]);
      const retained = rank(candidate[1]);
      if (current < retained || (current === retained && entry[1].lastSeen < candidate[1].lastSeen)) candidate = entry;
    }
    if (candidate) this.clients.delete(candidate[0]);
  }

  register(ownerUserId: string, clientId: string, socketId?: string) {
    const now = Date.now();
    this.removeReleased(now);
    // Stable-identity dedupe: one owner socket owns at most one window capability.
    if (socketId)
      for (const [id, client] of this.clients)
        if (id !== clientId && client.ownerUserId === ownerUserId && client.socketId === socketId)
          this.clients.delete(id);
    if (this.clients.size >= CLIENT_CAPACITY && !this.clients.has(clientId)) this.evictOne(now, clientId);
    const client: HomeWindowClient = {
      ownerUserId,
      clientToken: randomUUID(),
      expiresAt: now + CLIENT_TTL_MS,
      socketId,
      lastSeen: now,
    };
    this.clients.set(clientId, client);
    return { clientToken: client.clientToken, expiresAt: client.expiresAt };
  }

  owns(ownerUserId: string, clientId: string, clientToken: string): boolean {
    const client = this.clients.get(clientId);
    if (
      !client ||
      client.ownerUserId !== ownerUserId ||
      client.clientToken !== clientToken ||
      client.expiresAt <= Date.now() ||
      (client.socketId && this.isConnected && !this.isSocketLive(client))
    )
      return false;
    client.lastSeen = Date.now();
    return true;
  }

  unregister(ownerUserId: string, clientId: string, clientToken: string): boolean {
    const client = this.clients.get(clientId);
    // Exact owner cleanup remains valid after expiry; this grants no operation or renewal authority.
    if (!client || client.ownerUserId !== ownerUserId || client.clientToken !== clientToken) return false;
    this.clients.delete(clientId);
    return true;
  }

  connections(ownerUserId: string, clientId?: string): string[] {
    const now = Date.now();
    return [...this.clients].flatMap(([id, client]) => {
      if (client.ownerUserId !== ownerUserId || !client.socketId) return [];
      // Discovery can ask a still-bound socket to renew over owner HTTP; execution requires a live token.
      if (clientId !== undefined && client.expiresAt <= now) return [];
      if (clientId !== undefined && clientId !== id) return [];
      if (this.isConnected && !this.isSocketLive(client)) return [];
      client.lastSeen = now;
      return [client.socketId];
    });
  }

  clear(): void {
    this.clients.clear();
  }
}
