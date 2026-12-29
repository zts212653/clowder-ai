// Thin JS <-> Kotlin bridge for the Clowder Android native shell.
// Safe no-op in regular browsers and desktop Wails webviews.

export interface AndroidHostInfo {
  appVersion: string;
  versionCode: number;
  sdkInt: number;
  deviceModel: string;
  keepAliveEnabled: boolean;
  notificationsGranted: boolean;
  canNotify: boolean;
  safeInsetTop?: number;
  safeInsetBottom?: number;
}

export interface AndroidNotificationPayload {
  tag: string;
  title: string;
  body: string;
  hostId?: string;
  topicId?: string;
  kind?: "ping" | "approval" | "error" | "friend" | "done";
}

export interface AndroidSharedFileMeta {
  token: string;
  name: string;
  mimeType: string;
  size: number;
}

export interface AndroidSharePayload {
  text?: string;
  subject?: string;
  files?: AndroidSharedFileMeta[];
}

export type AndroidNetworkTransport = "wifi" | "cellular" | "ethernet" | "none";

export type AndroidUpdateChannel = "stable" | "beta";

export type AndroidUpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "up_to_date"
  | "downloading"
  | "ready"
  | "awaiting_permission"
  | "error";

export interface AndroidUpdateState {
  status: AndroidUpdateStatus;
  channel: AndroidUpdateChannel;
  currentVersion: string;
  latestVersion?: string;
  highlights?: string[];
  downloadedBytes?: number;
  totalBytes?: number;
  error?: string;
}

export type AndroidNativeEvent =
  | { type: "qr_result"; value?: string; error?: string; cancelled?: boolean }
  | { type: "pair_link"; url: string }
  | { type: "notification_click"; hostId?: string; topicId?: string }
  | { type: "network_changed"; transport: AndroidNetworkTransport }
  | { type: "share"; text?: string; subject?: string; files?: AndroidSharedFileMeta[] }
  | { type: "file_save_result"; requestId: string; saved?: boolean; path?: string; error?: string }
  | { type: "state_changed"; keepAliveEnabled: boolean; notificationsGranted: boolean }
  | { type: "insets_changed"; top: number; bottom: number }
  | { type: "update_state"; state: AndroidUpdateState };

export interface AndroidDownloadResult {
  saved?: boolean;
  path?: string;
  error?: string;
}

export interface ClowderAndroidNative {
  getInfo(): string;
  videoAccepted?(draftKey: string, name: string): void;
  prepareVideoCapture?(draftKey: string, direct: boolean): void;
  setSystemBars(bgColorHex: string, isDark: boolean): void;
  openQrScanner(): void;
  showNotification(payloadJson: string): void;
  clearNotification(tag: string): void;
  setKeepAliveEnabled(enabled: boolean): void;
  updateKeepAliveStatus(title: string, subtitle: string): void;
  requestNotificationPermission(): void;
  openBatteryOptimizationSettings(): void;
  beginFileSave(requestId: string, filename: string, mimeType: string): void;
  writeFileChunk(requestId: string, base64Chunk: string): void;
  finishFileSave(requestId: string): void;
  drainPendingEvents(): string;
  releaseSharedFile(token: string): void;
  getUpdateState?(): string;
  checkForUpdate?(manual: boolean): void;
  setUpdateChannel?(channel: string): void;
  startUpdateInstall?(): void;
}

type AndroidWindow = Window & {
  __clowderAndroid?: ClowderAndroidNative;
  __clowderAndroidEvent?: (rawJson: string) => void;
  __clowderAndroidBack?: () => boolean;
};

const FILE_SAVE_CHUNK_BYTES = 256 * 1024;
const FILE_SAVE_TIMEOUT_MS = 45_000;
const QR_SCAN_TIMEOUT_MS = 180_000;

const eventListeners = new Set<(ev: AndroidNativeEvent) => void>();
const backHandlers: Array<() => boolean> = [];
const pendingFileSaves = new Map<
  string,
  { resolve: (res: AndroidDownloadResult) => void; timer: ReturnType<typeof setTimeout> }
>();
let pendingQrScan: {
  resolve: (value: string | null) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
} | null = null;
let cachedKeepAlive = false;
let hooksInstalled = false;
let reqSeq = 0;

function getAndroidWindow(): AndroidWindow | null {
  return typeof window !== "undefined" ? (window as AndroidWindow) : null;
}

function getNativeBridge(): ClowderAndroidNative | null {
  const win = getAndroidWindow();
  const bridge = win?.__clowderAndroid;
  return bridge && typeof bridge.getInfo === "function" ? bridge : null;
}

function parseJsonSafe<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function prepareAndroidVideoCapture(draftKey: string, direct: boolean) {
  try { getNativeBridge()?.prepareVideoCapture?.(draftKey, direct); }
  catch { /* Older Android shells still support the regular file input. */ }
}

export function acceptAndroidVideo(draftKey: string, name: string) {
  try { getNativeBridge()?.videoAccepted?.(draftKey, name); }
  catch { /* Optional on older shells. */ }
}

export function isAndroidApp(): boolean {
  return getNativeBridge() !== null;
}

export function getAndroidHostInfo(): AndroidHostInfo | null {
  const bridge = getNativeBridge();
  if (!bridge) return null;
  try {
    const info = parseJsonSafe<AndroidHostInfo>(bridge.getInfo());
    if (info) cachedKeepAlive = Boolean(info.keepAliveEnabled);
    return info;
  } catch {
    return null;
  }
}

export function isAndroidKeepAliveActive(): boolean {
  if (!isAndroidApp()) return false;
  return cachedKeepAlive;
}

function applySafeInsetsToDocument(top?: number, bottom?: number): void {
  if (typeof document === "undefined" || !document.documentElement?.style) return;
  if (typeof top === "number" && Number.isFinite(top) && top >= 0) {
    document.documentElement.style.setProperty("--clowder-inset-top", `${Math.round(top)}px`);
  }
  if (typeof bottom === "number" && Number.isFinite(bottom) && bottom >= 0) {
    document.documentElement.style.setProperty("--clowder-inset-bottom", `${Math.round(bottom)}px`);
  }
}

function dispatchNativeEvent(ev: AndroidNativeEvent): void {
  if (ev.type === "insets_changed") {
    applySafeInsetsToDocument(ev.top, ev.bottom);
    return;
  }
  if (ev.type === "state_changed") {
    cachedKeepAlive = Boolean(ev.keepAliveEnabled);
  } else if (ev.type === "qr_result" && pendingQrScan) {
    const req = pendingQrScan;
    pendingQrScan = null;
    clearTimeout(req.timer);
    if (ev.cancelled) req.resolve(null);
    else if (ev.error) req.reject(new Error(ev.error));
    else req.resolve(ev.value ?? null);
    return;
  } else if (ev.type === "file_save_result") {
    const pending = pendingFileSaves.get(ev.requestId);
    if (pending) {
      pendingFileSaves.delete(ev.requestId);
      clearTimeout(pending.timer);
      pending.resolve({ saved: ev.saved, path: ev.path, error: ev.error });
    }
    return;
  }

  for (const fn of Array.from(eventListeners)) {
    try {
      fn(ev);
    } catch {
      // isolate subscriber failures
    }
  }
}

export function installAndroidBridgeHooks(): void {
  const win = getAndroidWindow();
  if (!win || !getNativeBridge()) return;
  if (!hooksInstalled) {
    hooksInstalled = true;
    const info = getAndroidHostInfo();
    if (info) {
      cachedKeepAlive = Boolean(info.keepAliveEnabled);
      applySafeInsetsToDocument(info.safeInsetTop, info.safeInsetBottom);
    }
  }
  win.__clowderAndroidEvent = (rawJson: string) => {
    const ev = parseJsonSafe<AndroidNativeEvent>(rawJson);
    if (ev && typeof ev.type === "string") {
      dispatchNativeEvent(ev);
    }
  };
  win.__clowderAndroidBack = (): boolean => {
    for (let i = backHandlers.length - 1; i >= 0; i -= 1) {
      try {
        if (backHandlers[i]()) return true;
      } catch {
        // ignore handler error
      }
    }
    return false;
  };
}

export function subscribeAndroidEvents(fn: (ev: AndroidNativeEvent) => void): () => void {
  installAndroidBridgeHooks();
  eventListeners.add(fn);
  return () => {
    eventListeners.delete(fn);
  };
}

export function registerAndroidBackHandler(fn: () => boolean): () => void {
  installAndroidBridgeHooks();
  backHandlers.push(fn);
  return () => {
    const idx = backHandlers.lastIndexOf(fn);
    if (idx >= 0) backHandlers.splice(idx, 1);
  };
}

export function drainPendingAndroidEvents(): AndroidNativeEvent[] {
  const bridge = getNativeBridge();
  if (!bridge) return [];
  installAndroidBridgeHooks();
  try {
    const parsed = parseJsonSafe<AndroidNativeEvent[]>(bridge.drainPendingEvents());
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function syncAndroidSystemBars(bgColorHex: string, isDark: boolean): void {
  const bridge = getNativeBridge();
  if (!bridge) return;
  try {
    bridge.setSystemBars(bgColorHex, isDark);
  } catch {
    // ignore bridge errors
  }
}

export function requestAndroidQrScan(): Promise<string | null> {
  const bridge = getNativeBridge();
  if (!bridge) return Promise.resolve(null);
  installAndroidBridgeHooks();
  if (pendingQrScan) {
    clearTimeout(pendingQrScan.timer);
    pendingQrScan.resolve(null);
    pendingQrScan = null;
  }
  return new Promise<string | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingQrScan = null;
      resolve(null);
    }, QR_SCAN_TIMEOUT_MS);
    pendingQrScan = { resolve, reject, timer };
    try {
      bridge.openQrScanner();
    } catch (err) {
      clearTimeout(timer);
      pendingQrScan = null;
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export function sendAndroidNotification(payload: AndroidNotificationPayload): void {
  const bridge = getNativeBridge();
  if (!bridge) return;
  try {
    bridge.showNotification(JSON.stringify(payload));
  } catch {
    // ignore
  }
}

export function clearAndroidNotification(tag: string): void {
  const bridge = getNativeBridge();
  if (!bridge || !tag) return;
  try {
    bridge.clearNotification(tag);
  } catch {
    // ignore
  }
}

export function setAndroidKeepAlive(enabled: boolean): void {
  const bridge = getNativeBridge();
  if (!bridge) return;
  cachedKeepAlive = enabled;
  try {
    bridge.setKeepAliveEnabled(enabled);
  } catch {
    // ignore
  }
}

export function updateAndroidKeepAliveStatus(title: string, subtitle: string): void {
  const bridge = getNativeBridge();
  if (!bridge) return;
  try {
    bridge.updateKeepAliveStatus(title, subtitle);
  } catch {
    // ignore
  }
}

export function requestAndroidNotificationPermission(): void {
  const bridge = getNativeBridge();
  if (!bridge) return;
  try {
    bridge.requestNotificationPermission();
  } catch {
    // ignore
  }
}

export function openAndroidBatterySettings(): void {
  const bridge = getNativeBridge();
  if (!bridge) return;
  try {
    bridge.openBatteryOptimizationSettings();
  } catch {
    // ignore
  }
}

export function supportsAndroidSelfUpdate(): boolean {
  const bridge = getNativeBridge();
  return Boolean(
    bridge &&
      typeof bridge.getUpdateState === "function" &&
      typeof bridge.checkForUpdate === "function" &&
      typeof bridge.setUpdateChannel === "function" &&
      typeof bridge.startUpdateInstall === "function",
  );
}

export function getAndroidUpdateState(): AndroidUpdateState | null {
  const bridge = getNativeBridge();
  if (!bridge || typeof bridge.getUpdateState !== "function") return null;
  try {
    const parsed = parseJsonSafe<AndroidUpdateState>(bridge.getUpdateState());
    if (parsed && typeof parsed.status === "string") return parsed;
  } catch {
    // ignore bridge errors
  }
  return null;
}

export function hasAndroidUpdateReady(state: AndroidUpdateState | null): boolean {
  if (!state?.latestVersion) return false;
  return (
    state.status === "available" ||
    state.status === "downloading" ||
    state.status === "ready" ||
    state.status === "awaiting_permission"
  );
}

export function checkAndroidUpdate(manual = false): void {
  const bridge = getNativeBridge();
  if (!bridge || typeof bridge.checkForUpdate !== "function") return;
  installAndroidBridgeHooks();
  try {
    bridge.checkForUpdate(Boolean(manual));
  } catch {
    // ignore
  }
}

export function setAndroidUpdateChannel(channel: AndroidUpdateChannel): void {
  const bridge = getNativeBridge();
  if (!bridge || typeof bridge.setUpdateChannel !== "function") return;
  installAndroidBridgeHooks();
  try {
    bridge.setUpdateChannel(channel);
  } catch {
    // ignore
  }
}

export function startAndroidUpdateInstall(): void {
  const bridge = getNativeBridge();
  if (!bridge || typeof bridge.startUpdateInstall !== "function") return;
  installAndroidBridgeHooks();
  try {
    bridge.startUpdateInstall();
  } catch {
    // ignore
  }
}

function uint8ToBase64(bytes: Uint8Array): string {
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

export async function saveAndroidDownloadBlob(
  blob: Blob,
  filename: string,
): Promise<AndroidDownloadResult> {
  const bridge = getNativeBridge();
  if (!bridge) return { error: "Android bridge unavailable" };
  installAndroidBridgeHooks();
  const requestId = `dl_${Date.now()}_${++reqSeq}`;
  const safeName = (filename || "download").trim() || "download";
  const mimeType = blob.type || "application/octet-stream";

  return new Promise<AndroidDownloadResult>((resolve) => {
    const timer = setTimeout(() => {
      pendingFileSaves.delete(requestId);
      resolve({ error: "Save timed out" });
    }, FILE_SAVE_TIMEOUT_MS);
    pendingFileSaves.set(requestId, { resolve, timer });

    void blob
      .arrayBuffer()
      .then((buf) => {
        const bytes = new Uint8Array(buf);
        bridge.beginFileSave(requestId, safeName, mimeType);
        for (let offset = 0; offset < bytes.length; offset += FILE_SAVE_CHUNK_BYTES) {
          const slice = bytes.subarray(offset, offset + FILE_SAVE_CHUNK_BYTES);
          bridge.writeFileChunk(requestId, uint8ToBase64(slice));
        }
        bridge.finishFileSave(requestId);
      })
      .catch((err) => {
        clearTimeout(timer);
        pendingFileSaves.delete(requestId);
        resolve({ error: err instanceof Error ? err.message : String(err) });
      });
  });
}

export async function fetchAndroidSharedFiles(
  files: readonly AndroidSharedFileMeta[],
): Promise<File[]> {
  const bridge = getNativeBridge();
  if (!bridge || files.length === 0) return [];
  const out: File[] = [];
  for (const item of files) {
    if (!item.token) continue;
    try {
      const res = await fetch(`/__android_share/${encodeURIComponent(item.token)}`, {
        cache: "no-store",
      });
      if (!res.ok) continue;
      const blob = await res.blob();
      const name = item.name || "shared-file";
      const mimeType = item.mimeType || blob.type || "application/octet-stream";
      out.push(new File([blob], name, { type: mimeType }));
    } catch {
      // skip unreadable share item
    } finally {
      try {
        bridge.releaseSharedFile(item.token);
      } catch {
        // ignore cleanup error
      }
    }
  }
  return out;
}

export function resetAndroidBridgeForTest(): void {
  eventListeners.clear();
  backHandlers.length = 0;
  for (const p of pendingFileSaves.values()) clearTimeout(p.timer);
  pendingFileSaves.clear();
  if (pendingQrScan) {
    clearTimeout(pendingQrScan.timer);
    pendingQrScan = null;
  }
  cachedKeepAlive = false;
  hooksInstalled = false;
  reqSeq = 0;
}
