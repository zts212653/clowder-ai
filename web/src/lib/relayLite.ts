// Lightweight, zero-crypto relay helpers safe for synchronous import in the main entry chunk.
// Heavy WebCrypto, E2EE tunnel, LAN probe, and WebSocket framing live in ./relayTransport.ts
// and are dynamically imported only when running in relay shell or paired with remote hosts.

import { isAndroidApp } from "./androidBridge.ts";
import { isHarmonyApp } from "./harmonyBridge.ts";
import { tr } from "./i18n.ts";
import type { Locale } from "./api.ts";
import type { PairedHost } from "./relayCrypto.ts";
import type { OwnedNodesSnapshot } from "./relayLanTunnel.ts";
import type { TunneledResponse } from "./relayTunnelCodec.ts";

export type { PairedHost } from "./relayCrypto.ts";
export type { OwnedNodeView, OwnedNodesSnapshot } from "./relayLanTunnel.ts";
export type { TunneledResponse } from "./relayTunnelCodec.ts";
export type { TunnelWSHandlers } from "./relayTunnelWS.ts";

export const RELAY_MAX_RAW_UPLOAD_BYTES = 8 * 1024 * 1024;
export const ACTIVE_HOST_STORAGE_KEY = "clowder.relay.activeHostId";

const IDB_NAME = "clowder-relay-vault-v1";
const STORE_IDENTITY = "identity";
const STORE_HOSTS = "hosts";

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

export interface PhoneNameNavigatorLike {
  userAgent?: string;
  userAgentData?: {
    platform?: string;
    mobile?: boolean;
    getHighEntropyValues?: (hints: string[]) => Promise<{ model?: string }>;
  };
}

export function formatRemoteUploadTooLargeMessage(fileName?: string, locale?: Locale): string {
  const name = fileName || tr("文件", "File", locale);
  return tr(
    `${name} 超过公网中继 8 MB 上限（局域网/本机直连无限制）`,
    `${name} exceeds the 8 MB public relay limit (unlimited over LAN/local direct)`,
    locale,
  );
}

export function responseToBlob(
  res: TunneledResponse,
  fallbackMime = "application/octet-stream",
): Blob {
  let mime = fallbackMime;
  if (res.headers) {
    for (const [k, v] of Object.entries(res.headers)) {
      if (k.toLowerCase() === "content-type" && v) {
        mime = v;
        break;
      }
    }
  }
  if (typeof res.toBlob === "function") {
    return res.toBlob(mime);
  }
  return new Blob([res.bytes as BlobPart], { type: mime });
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

function openVaultDBLite(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_IDENTITY)) {
          db.createObjectStore(STORE_IDENTITY, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(STORE_HOSTS)) {
          db.createObjectStore(STORE_HOSTS, { keyPath: "deviceId" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function clearStoredVaultIdentityLite(): Promise<void> {
  const db = await openVaultDBLite();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_IDENTITY, "readwrite");
      tx.objectStore(STORE_IDENTITY).delete("self");
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function hasStoredVaultHostsLite(): Promise<boolean> {
  const db = await openVaultDBLite();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_HOSTS, "readonly");
      const req = tx.objectStore(STORE_HOSTS).count();
      req.onsuccess = () => resolve((req.result ?? 0) > 0);
      req.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}
