import { formatFingerprint, savePairedHost, type PairedHost } from "./relayCrypto.ts";
import {
  buildHostStateFromPaired,
  toPairedHostRecord,
  type LiveSession,
  type RelayHostState,
  type WireEnvelope,
} from "./relayClientHelpers.ts";

export interface OwnedNodeView {
  deviceId: string;
  fingerprint: string;
  signPub: string;
  name: string;
  relayUrl?: string;
  lanAddrs: string[];
  manualLanAddrs: string[];
  addedAt: string;
  lastSeenAt?: string;
  status: "lan" | "relay" | "offline";
  latencyMs?: number;
  activeAddr?: string;
  via?: "lan" | "relay" | "offline";
}

export interface OwnedNodesSnapshot {
  localDeviceId: string;
  enabled?: boolean;
  remoteDisabled?: boolean;
  localDeviceName: string;
  fingerprint: string;
  effectivePort: number;
  detectedLan: string[];
  lanListening: boolean;
  relayUrl: string;
  relayConnected: boolean;
  nodes: OwnedNodeView[];
}

const SAFE_LAN_HOSTPORT_RE = /^[A-Za-z0-9.\-:[\]]+:\d{1,5}$/;

export function cleanLanAddrs(addrs?: readonly string[]): string[] {
  if (!addrs || addrs.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of addrs) {
    const trimmed = raw.trim();
    if (!trimmed || !SAFE_LAN_HOSTPORT_RE.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Builds a ws:// direct LAN tunnel URL for the isolated LAN thin listener.
 * Returns null under HTTPS origins (e.g. mobile PWA) where mixed-content ws:// is blocked.
 */
export function buildLanTunnelWSURL(addr: string, pageProtocol?: string): string | null {
  const clean = addr.trim();
  if (!SAFE_LAN_HOSTPORT_RE.test(clean)) return null;
  const proto =
    pageProtocol ?? (typeof window !== "undefined" ? window.location.protocol : "http:");
  if (proto === "https:") return null;
  return `ws://${clean}/friends/v1/tunnel`;
}

/**
 * Races all candidate LAN addresses in parallel with a short timeout.
 * Returns the fastest open WebSocket (closing slower losers) or null to fall back to relay.
 */
export function openDirectLanTunnelSocket(
  lanAddrs: readonly string[],
  timeoutMs = 450,
): Promise<{ ws: WebSocket; addr: string; latencyMs: number } | null> {
  if (typeof WebSocket === "undefined") return Promise.resolve(null);
  const candidates = cleanLanAddrs(lanAddrs)
    .map((addr) => ({ addr, url: buildLanTunnelWSURL(addr) }))
    .filter((c): c is { addr: string; url: string } => Boolean(c.url));
  if (candidates.length === 0) return Promise.resolve(null);

  return new Promise((resolve) => {
    let settled = false;
    let remaining = candidates.length;
    const sockets: WebSocket[] = [];
    const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();

    const finish = (winner: { ws: WebSocket; addr: string; latencyMs: number } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const s of sockets) {
        if (!winner || s !== winner.ws) {
          try {
            s.close();
          } catch {
            // ignore
          }
        }
      }
      resolve(winner);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);

    for (const c of candidates) {
      let ws: WebSocket;
      try {
        ws = new WebSocket(c.url);
      } catch {
        remaining -= 1;
        if (remaining <= 0) finish(null);
        continue;
      }
      sockets.push(ws);
      ws.addEventListener("open", () => {
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        const latencyMs = Math.max(1, Math.round(now - startedAt));
        finish({ ws, addr: c.addr, latencyMs });
      });
      const onFail = () => {
        remaining -= 1;
        if (remaining <= 0) finish(null);
      };
      ws.addEventListener("error", onFail);
      ws.addEventListener("close", onFail);
    }
  });
}

export function ownedNodeToPairedHost(node: OwnedNodeView, fallbackRelayUrl = ""): PairedHost {
  const mergedLan = cleanLanAddrs([...(node.manualLanAddrs ?? []), ...(node.lanAddrs ?? [])]);
  return {
    deviceId: node.deviceId,
    ownedNode: true,
    deviceName: node.name || node.deviceId,
    relayUrl: (node.relayUrl || fallbackRelayUrl || "").replace(/\/+$/, ""),
    signPubB64: node.signPub,
    fingerprint: node.fingerprint || formatFingerprint(node.deviceId),
    lanAddrs: mergedLan.length > 0 ? mergedLan : undefined,
    pairedAt: node.addedAt || new Date().toISOString(),
    lastConnectedAt: node.lastSeenAt,
  };
}

export async function fetchLocalOwnedDevices(): Promise<OwnedNodesSnapshot | null> {
  if (typeof fetch !== "function") return null;
  try {
    const res = await fetch("/api/v1/devices", { cache: "no-store" });
    if (!res.ok) return null;
    const snap = (await res.json()) as OwnedNodesSnapshot;
    return snap.localDeviceId && Array.isArray(snap.nodes) ? snap : null;
  } catch {
    return null;
  }
}

function parseFetchErrorMessage(text: string, status: number): string {
  let msg = text;
  try {
    const parsed = JSON.parse(text) as { error?: string };
    if (parsed.error) msg = parsed.error;
  } catch {
    // plain text error
  }
  return msg || `HTTP ${status}`;
}

export async function pairLocalOwnedDevice(payload: {
  pairingUrl: string;
  clientId?: string;
  clientSignPub?: string;
  clientName?: string;
}): Promise<OwnedNodeView> {
  const res = await fetch("/api/v1/devices/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(parseFetchErrorMessage(text, res.status));
  return JSON.parse(text) as OwnedNodeView;
}

export async function signLocalDeviceHandshake(params: {
  deviceId: string;
  clientEphPub: string;
  clientNonce: string;
}): Promise<{ clientId: string; clientSignPub: string; sig: string }> {
  const res = await fetch("/api/v1/devices/handshake-sign", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(parseFetchErrorMessage(text, res.status));
  const signed = JSON.parse(text) as { clientId?: string; clientSignPub?: string; sig?: string };
  if (!signed.clientId || !signed.clientSignPub || !signed.sig) {
    throw new Error("invalid local handshake signature response");
  }
  return { clientId: signed.clientId, clientSignPub: signed.clientSignPub, sig: signed.sig };
}

export async function removeLocalOwnedDevice(deviceId: string): Promise<void> {
  const res = await fetch(`/api/v1/devices/${encodeURIComponent(deviceId)}`, { method: "DELETE" });
  if (!res.ok && res.status !== 404) throw new Error((await res.text()) || `HTTP ${res.status}`);
}

export async function mergeOwnedNodesIntoHostMap(
  hosts: Map<string, RelayHostState>,
  nodes: readonly OwnedNodeView[],
  fallbackRelayUrl: string,
  remove: (id: string) => Promise<void>,
): Promise<boolean> {
  let changed = false;
  const writes: Promise<void>[] = [];
  const ids = new Set(nodes.map((n) => n.deviceId));
  for (const h of hosts.values()) {
    if (h.ownedNode && !ids.has(h.deviceId)) writes.push(remove(h.deviceId));
  }
  for (const node of nodes) {
    const rec = ownedNodeToPairedHost(node, fallbackRelayUrl);
    const existing = hosts.get(node.deviceId);
    if (!existing) {
      const next = buildHostStateFromPaired(rec);
      if (node.status === "lan" || node.status === "relay") {
        next.online = true;
        next.statusKnown = true;
        next.via = node.status;
        if (node.latencyMs) next.latencyMs = node.latencyMs;
      }
      hosts.set(node.deviceId, next);
      writes.push(savePairedHost(rec));
      changed = true;
      continue;
    }
    const nextLan = cleanLanAddrs([...(rec.lanAddrs ?? []), ...(existing.lanAddrs ?? [])]);
    const lanDiff = nextLan.join(",") !== (existing.lanAddrs ?? []).join(",");
    const relayDiff = Boolean(rec.relayUrl && !existing.relayUrl);
    const nameDiff = Boolean(rec.deviceName && rec.deviceName !== existing.deviceName);
    if (!existing.ownedNode || lanDiff || relayDiff || nameDiff) {
      existing.ownedNode = true;
      existing.lanAddrs = nextLan.length > 0 ? nextLan : undefined;
      if (relayDiff) existing.relayUrl = rec.relayUrl;
      if (nameDiff) existing.deviceName = rec.deviceName;
      writes.push(savePairedHost(toPairedHostRecord(existing)));
      changed = true;
    }
    if (node.status === "lan" && (!existing.online || !existing.statusKnown || !existing.via)) {
      existing.online = true;
      existing.statusKnown = true;
      if (!existing.via) existing.via = "lan";
      if (node.latencyMs && !existing.latencyMs) existing.latencyMs = node.latencyMs;
      changed = true;
    }
  }
  await Promise.all(writes);
  return changed;
}

export async function establishDirectLanSession(params: {
  host: RelayHostState;
  performHandshake: (ws: WebSocket, host: RelayHostState) => Promise<LiveSession>;
  onEnvelope: (env: WireEnvelope) => void;
  onSessionClosed: (sess: LiveSession) => void;
}): Promise<LiveSession | null> {
  const { host, performHandshake, onEnvelope, onSessionClosed } = params;
  if (!host.lanAddrs?.length) return null;
  const hit = await openDirectLanTunnelSocket(host.lanAddrs);
  if (!hit) return null;
  const { ws, latencyMs } = hit;
  ws.addEventListener("message", (ev) => {
    if (typeof ev.data !== "string") return;
    try {
      onEnvelope(JSON.parse(ev.data) as WireEnvelope);
    } catch {
      // ignore malformed frames
    }
  });
  let boundSess: LiveSession | null = null;
  ws.addEventListener("close", () => {
    if (boundSess) onSessionClosed(boundSess);
  });
  try {
    const sess = await performHandshake(ws, host);
    sess.directWs = ws;
    sess.via = "lan";
    boundSess = sess;
    host.via = "lan";
    host.latencyMs = latencyMs;
    return sess;
  } catch {
    try {
      ws.close();
    } catch {
      // ignore
    }
    return null;
  }
}

