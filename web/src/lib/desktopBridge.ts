import { bridgeStorageKey as DESKTOP_BRIDGE_STORAGE_KEY } from "./factoryReset.ts";
import {
  canUseWindowsWebViewFileDrop,
  dispatchWindowsWebViewFileDrop,
  installWailsFileDropBridge,
  type DesktopDroppedPathItem,
  type DesktopFilesDroppedEvent,
} from "./desktopFileDrop.ts";
import { tr } from "./i18n.ts";
export { canUseWindowsWebViewFileDrop, dispatchWindowsWebViewFileDrop };
export type { DesktopDroppedPathItem, DesktopFilesDroppedEvent };
export type {
  ChangelogCategory,
  ChangelogEntry,
  ChangelogItem,
  ChangelogResponse,
  DesktopUpdateState,
  UpdateChannel,
  UpdateProgress,
  UpdateProgressEvent,
  UpdateProgressPhase,
  UpdateReleaseNote,
  UpdateStatus,
  UpdateTarget,
} from "./updateTypes.ts";
import type { UpdateProgressEvent, UpdateStatus } from "./updateTypes.ts";

export type NativePermissionState = "granted" | "denied" | "default" | "unsupported";

export interface DesktopBridgeInfo {
  freshReset?: boolean;
  bridgeUrl: string;
  token: string;
  platform: string;
  canOpenSettings: boolean;
  supportsUpdate?: boolean;
  supportsFileDrop?: boolean;
  supportsBadge?: boolean;
  supportsEmbeddedBrowser?: boolean;
  supportsSystemControls?: boolean;
  supportsPluginAuth?: boolean;
  supportsDownload?: boolean;
  supportsSystemFonts?: boolean;
  customTitlebar?: boolean;
}

export interface DesktopSystemFont {
  family: string;
  displayName?: string;
  monospace?: boolean;
}

export interface DesktopSystemFontsResponse {
  supported: boolean;
  fonts: DesktopSystemFont[];
}

export interface DesktopSystemState {
  mode: "embedded" | "attached";
  backendUrl?: string;
  dataDir?: string;
  logPath?: string;
  autostartSupported: boolean;
  autostartEnabled: boolean;
  supportsHotHandover: boolean;
  canRestart: boolean;
  canFactoryReset?: boolean;
  resetDisabledReason?: string;
  pendingIdleRestart?: boolean;
  workingTopics?: string[];
}

export interface DesktopWindowState {
  maximised: boolean;
  fullscreen: boolean;
  focused: boolean;
}

export interface DesktopBackendRecoveryResult {
  status: "healthy" | "recovered" | "failed";
  url?: string;
  attached?: boolean;
  navigated?: boolean;
  error?: string;
}

export interface DesktopNotificationPayload {
  id?: string;
  title: string;
  body?: string;
  tag?: string;
  silent?: boolean;
  kind?: string;
  topicId?: string;
  workId?: string;
  workVersion?: number;
}

export interface DesktopNotificationClickEvent {
  kind?: string;
  topicId?: string;
  workId?: string;
  workVersion?: number;
}

const DESKTOP_BRIDGE_HASH_PREFIX = "#__clowder_desktop=";

const DESKTOP_BRIDGE_TOKEN_HEADER = "X-Clowder-Desktop-Token";

let cachedBridge: DesktopBridgeInfo | null | undefined;

function isLoopbackBridgeURL(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:") return false;
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
  } catch {
    return false;
  }
}

const BRIDGE_BOOL_FLAGS = [
  "supportsUpdate",
  "supportsFileDrop",
  "supportsBadge",
  "supportsSystemControls",
  "supportsPluginAuth",
  "supportsDownload",
  "supportsSystemFonts",
  "customTitlebar",
] as const;

function normalizeBridgeInfo(raw: unknown): DesktopBridgeInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const bridgeUrl = typeof obj.bridgeUrl === "string" ? obj.bridgeUrl.replace(/\/+$/, "") : "";
  const token = typeof obj.token === "string" ? obj.token.trim() : "";
  const platform = typeof obj.platform === "string" ? obj.platform : "";
  const canOpenSettings = Boolean(obj.canOpenSettings);
  if (!bridgeUrl || !token || !isLoopbackBridgeURL(bridgeUrl)) return null;
  const out: DesktopBridgeInfo = { bridgeUrl, token, platform, canOpenSettings };
  if (obj.freshReset === true) out.freshReset = true;
  if (obj.supportsEmbeddedBrowser === true) out.supportsEmbeddedBrowser = true;
  for (const key of BRIDGE_BOOL_FLAGS) {
    if (typeof obj[key] === "boolean") out[key] = obj[key];
  }
  return out;
}

function decodeBase64URL(encoded: string): string {
  const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4;
  const padded = pad === 0 ? normalized : normalized + "=".repeat(4 - pad);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export function parseDesktopBridgeHash(hash: string): DesktopBridgeInfo | null {
  if (!hash || !hash.startsWith(DESKTOP_BRIDGE_HASH_PREFIX)) {
    return null;
  }
  const encoded = hash.slice(DESKTOP_BRIDGE_HASH_PREFIX.length).trim();
  if (!encoded) return null;
  try {
    const jsonText = decodeBase64URL(encoded);
    return normalizeBridgeInfo(JSON.parse(jsonText));
  } catch {
    return null;
  }
}

function normalizePermissionState(raw: unknown): NativePermissionState {
  if (raw === "granted" || raw === "denied" || raw === "default" || raw === "unsupported") {
    return raw;
  }
  return "unsupported";
}

export function stripDesktopReloadParam(search: string): string {
  if (!search || !search.includes("_desktop_reload")) return search;
  try {
    const params = new URLSearchParams(search);
    params.delete("_desktop_reload");
    const next = params.toString();
    return next ? `?${next}` : "";
  } catch {
    return search;
  }
}

function loadDesktopBridgeInfo(): DesktopBridgeInfo | null {
  if (typeof window === "undefined") return null;

  const fromHash = parseDesktopBridgeHash(window.location.hash || "");
  if (fromHash) {
    try {
      window.sessionStorage.setItem(DESKTOP_BRIDGE_STORAGE_KEY, JSON.stringify({ ...fromHash, freshReset: undefined }));
    } catch {
      // ignore storage errors
    }
    try {
      const cleanUrl = `${window.location.pathname}${stripDesktopReloadParam(window.location.search)}`;
      window.history.replaceState(null, "", cleanUrl);
    } catch {
      // ignore history errors
    }
    return fromHash;
  }

  try {
    const stored = window.sessionStorage.getItem(DESKTOP_BRIDGE_STORAGE_KEY);
    if (!stored) return null;
    return normalizeBridgeInfo(JSON.parse(stored));
  } catch {
    return null;
  }
}

function applyDesktopChromeDataset(info: DesktopBridgeInfo | null): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (!root?.dataset) return;
  if (info?.customTitlebar && info.platform) {
    root.dataset.desktopChrome = info.platform;
  } else {
    delete root.dataset.desktopChrome;
  }
}

export function isWindowsDesktopChrome(): boolean {
  const info = getDesktopBridgeInfo();
  return Boolean(info?.customTitlebar && info.platform === "windows");
}

export function getDesktopBridgeInfo(): DesktopBridgeInfo | null {
  if (cachedBridge === undefined) {
    cachedBridge = loadDesktopBridgeInfo();
    applyDesktopChromeDataset(cachedBridge);
    syncDesktopFileDropBridge(cachedBridge);
  }
  return cachedBridge;
}

export const isDesktopApp = (): boolean => getDesktopBridgeInfo() !== null;
export const hasCustomDesktopTitlebar = (): boolean => Boolean(getDesktopBridgeInfo()?.customTitlebar);
export const supportsDesktopFileDrop = (): boolean => Boolean(getDesktopBridgeInfo()?.supportsFileDrop);
export const supportsDesktopSystemControls = (): boolean => Boolean(getDesktopBridgeInfo()?.supportsSystemControls);
export const supportsDesktopPluginAuth = (): boolean => Boolean(getDesktopBridgeInfo()?.supportsPluginAuth);
export const supportsDesktopDownload = (): boolean => Boolean(getDesktopBridgeInfo()?.supportsDownload);
export const supportsDesktopSystemFonts = (): boolean => Boolean(getDesktopBridgeInfo()?.supportsSystemFonts);
export const getDesktopPlatform = (): string => getDesktopBridgeInfo()?.platform ?? "";

export const fetchDesktopSystemFonts = (refresh = false): Promise<DesktopSystemFontsResponse | null> =>
  bridgeJson<DesktopSystemFontsResponse>(refresh ? "/fonts?refresh=1" : "/fonts", { method: "GET" });

export interface DesktopDownloadSaveResult {
  saved?: boolean;
  cancelled?: boolean;
  busy?: boolean;
  path?: string;
  fileName?: string;
  bytes?: number;
  revealToken?: string;
  error?: string;
}

async function parseDesktopDownloadResponse(res: Response | null): Promise<DesktopDownloadSaveResult> {
  if (!res) {
    return { error: tr("无法连接桌面端保存服务", "Cannot connect to desktop save service") };
  }
  const data = (await res.json().catch(() => null)) as Partial<DesktopDownloadSaveResult> | null;
  if (res.status === 409) {
    return { busy: true, error: data?.error };
  }
  if (!res.ok) {
    return {
      error: data?.error || tr(`保存失败（HTTP ${res.status}）`, `Save failed (HTTP ${res.status})`),
    };
  }
  if (data?.cancelled) {
    return { cancelled: true };
  }
  return {
    saved: Boolean(data?.saved),
    path: typeof data?.path === "string" ? data.path : undefined,
    fileName: typeof data?.fileName === "string" ? data.fileName : undefined,
    bytes: typeof data?.bytes === "number" ? data.bytes : undefined,
    revealToken: typeof data?.revealToken === "string" ? data.revealToken : undefined,
  };
}

export async function saveDesktopDownloadFromBackend(
  path: string,
  fileName?: string,
): Promise<DesktopDownloadSaveResult> {
  const res = await bridgeFetch("/download/save", {
    method: "POST",
    body: { path, fileName: fileName ?? "" },
  });
  return parseDesktopDownloadResponse(res);
}

export async function saveDesktopDownloadBlob(
  blob: Blob,
  fileName?: string,
): Promise<DesktopDownloadSaveResult> {
  const info = getDesktopBridgeInfo();
  if (!info) {
    return { error: tr("桌面端保存服务不可用", "Desktop save service unavailable") };
  }
  const qs = fileName ? `?name=${encodeURIComponent(fileName)}` : "";
  try {
    const res = await fetch(`${info.bridgeUrl}/download/save${qs}`, {
      method: "POST",
      headers: {
        [DESKTOP_BRIDGE_TOKEN_HEADER]: info.token,
        "Content-Type": blob.type || "application/octet-stream",
      },
      body: blob,
    });
    return parseDesktopDownloadResponse(res);
  } catch {
    return { error: tr("无法连接桌面端保存服务", "Cannot connect to desktop save service") };
  }
}

export const revealDesktopDownload = (token: string): Promise<boolean> =>
  token ? bridgeOk("/download/reveal", { token }) : Promise.resolve(false);

export async function readDesktopDroppedFile(item: DesktopDroppedPathItem): Promise<File | null> {
  if (item.isDir || !item.readToken) return null;
  const res = await bridgeFetch(`/dropped-file/${encodeURIComponent(item.readToken)}`, { method: "GET" });
  if (!res || !res.ok) return null;
  const blob = await res.blob().catch(() => null);
  if (!blob) return null;
  const mimeType = (res.headers.get("Content-Type") || blob.type || "application/octet-stream")
    .split(";")[0]
    ?.trim() || "application/octet-stream";
  const name = item.name?.trim() || item.path.split(/[\\/]/).pop() || "file";
  return new File([blob], name, { type: mimeType });
}

export interface DesktopPluginAuthResult { ok: boolean; cancelled?: boolean; capturedAt?: string; }

async function captureDesktopPluginAuthRequest(body: Record<string, unknown>): Promise<DesktopPluginAuthResult> {
  const res = await bridgeFetch("/plugin-auth/capture", { method: "POST", body });
  if (!res) throw new Error(tr("当前环境不支持内置浏览器登录", "Built-in browser sign-in is unavailable here"));
  const data = (await res.json().catch(() => ({}))) as Partial<DesktopPluginAuthResult> & { error?: string };
  if (!res.ok) throw new Error(data.error || tr("登录失败", "Sign-in failed"));
  return { ok: Boolean(data.ok), cancelled: Boolean(data.cancelled), capturedAt: typeof data.capturedAt === "string" ? data.capturedAt : undefined };
}

export const captureDesktopPluginSourceAuth = (pluginId: string, sourceId: string): Promise<DesktopPluginAuthResult> =>
  captureDesktopPluginAuthRequest({ kind: "plugin_source", pluginId, sourceId });

export const captureDesktopFeedbackAuth = (pluginId: string): Promise<DesktopPluginAuthResult> =>
  captureDesktopPluginAuthRequest({ kind: "feedback", pluginId });

/** Test-only override hook for simulating desktop bridge in unit tests. */
export function setDesktopBridgeForTest(info: DesktopBridgeInfo | null): void {
  cachedBridge = info;
  applyDesktopChromeDataset(info);
  closeSharedDesktopBridgeES();
  browserRevLedger.reset();
  syncDesktopFileDropBridge(info);
}

export async function desktopBridgeFetch(
  path: string,
  init: { method?: "GET" | "POST"; body?: unknown } = {},
): Promise<Response | null> {
  return bridgeFetch(path, init);
}

async function bridgeFetch(
  path: string,
  init: { method?: "GET" | "POST"; body?: unknown } = {},
): Promise<Response | null> {
  const info = getDesktopBridgeInfo();
  if (!info) return null;
  const headers: Record<string, string> = {
    [DESKTOP_BRIDGE_TOKEN_HEADER]: info.token,
  };
  let body: string | undefined;
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  try {
    return await fetch(`${info.bridgeUrl}${path}`, {
      method: init.method ?? "GET",
      headers,
      body,
    });
  } catch {
    return null;
  }
}

async function bridgeOk(path: string, body?: unknown): Promise<boolean> {
  const res = await bridgeFetch(path, { method: "POST", body });
  return Boolean(res && res.ok);
}

async function bridgeJson<T>(
  path: string,
  init: { method?: "GET" | "POST"; body?: unknown } = {},
): Promise<T | null> {
  const res = await bridgeFetch(path, init);
  if (!res || !res.ok) return null;
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function fetchPermissionEndpoint(path: string, method: "GET" | "POST"): Promise<NativePermissionState> {
  const data = await bridgeJson<{ state?: unknown }>(path, { method });
  return normalizePermissionState(data?.state);
}

export const fetchDesktopNotificationPermission = (): Promise<NativePermissionState> =>
  fetchPermissionEndpoint("/permission", "GET");

export const requestDesktopNativePermission = (): Promise<NativePermissionState> =>
  fetchPermissionEndpoint("/permission/request", "POST");

export const sendDesktopNativeNotification = (payload: DesktopNotificationPayload): Promise<boolean> =>
  bridgeOk("/notify", payload);

export async function clearDesktopNativeNotification(tag: string): Promise<void> {
  if (tag) await bridgeFetch("/notify/clear", { method: "POST", body: { tag } });
}

export function setDesktopBadgeCount(count: number, extra?: { workCount?: number; social?: unknown }): Promise<boolean> {
  const normalized = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  if (!extra) return bridgeOk("/badge", { count: normalized });
  const body: Record<string, unknown> = { count: normalized };
  if (extra.workCount !== undefined) body.workCount = Number.isFinite(extra.workCount) ? Math.max(0, Math.floor(extra.workCount)) : 0;
  if (extra.social !== undefined) body.social = extra.social;
  return bridgeOk("/badge", body);
}

export const openDesktopNotificationSettings = (): Promise<boolean> => bridgeOk("/settings");

export const recoverDesktopBackend = (): Promise<DesktopBackendRecoveryResult | null> =>
  bridgeJson<DesktopBackendRecoveryResult>("/backend/recover", { method: "POST" });

export const fetchDesktopUpdateStatus = (): Promise<UpdateStatus | null> =>
  bridgeJson<UpdateStatus>("/update/status", { method: "GET" });

export const checkDesktopUpdate = (automatic = false): Promise<UpdateStatus | null> =>
  bridgeJson<UpdateStatus>(automatic ? "/update/check?automatic=1" : "/update/check", { method: "POST" });

async function postDesktopUpdateAction(
  path: string,
  connectError: string,
): Promise<{ ok: boolean; status?: UpdateStatus; error?: string }> {
  const res = await bridgeFetch(path, { method: "POST" });
  if (!res) return { ok: false, error: connectError };
  const data = (await res.json().catch(() => null)) as (UpdateStatus & { error?: string; status?: UpdateStatus }) | null;
  if (!res.ok) {
    return {
      ok: false,
      status: data?.status,
      error: data?.error || tr(`请求失败（HTTP ${res.status}）`, `Request failed (HTTP ${res.status})`),
    };
  }
  return { ok: true, status: data ?? undefined };
}

export const applyDesktopUpdate = () =>
  postDesktopUpdateAction("/update/apply", tr("无法连接桌面端更新服务", "Cannot connect to desktop update service"));

export const restartDesktopUpdate = () =>
  postDesktopUpdateAction("/update/restart", tr("无法连接桌面端重启服务", "Cannot connect to desktop restart service"));

export const openDesktopReleasePage = (): Promise<boolean> => bridgeOk("/update/open-release");

export async function openDesktopExternalURL(url: string): Promise<{ ok: boolean; code?: string; error?: string } | null> {
  const res = await bridgeFetch("/open-url", { method: "POST", body: { url } });
  if (!res || res.status === 401 || res.status === 404 || res.status === 503) return null;
  if (res.ok) return { ok: true };
  const data = await res.json().catch(() => null);
  return { ok: false, code: data?.code, error: data?.error };
}

export async function fetchDesktopWindowState(): Promise<DesktopWindowState | null> {
  const raw = await bridgeJson<Partial<DesktopWindowState>>("/window/state", { method: "GET" });
  if (!raw) return null;
  return { maximised: Boolean(raw.maximised), fullscreen: Boolean(raw.fullscreen), focused: raw.focused !== false };
}

export const minimiseDesktopWindow = (): Promise<boolean> => bridgeOk("/window/minimise");

export const toggleMaximiseDesktopWindow = (): Promise<boolean> => bridgeOk("/window/toggle-maximise");

export const closeDesktopWindow = (): Promise<boolean> => bridgeOk("/window/close");

export function syncDesktopWindowAppearance(dark: boolean, backgroundColor: string): Promise<boolean> {
  if (!hasCustomDesktopTitlebar()) return Promise.resolve(false);
  return bridgeOk("/window/appearance", { dark, backgroundColor });
}

function postNativeWailsMessage(message: string): boolean {
  if (typeof window === "undefined") return false;
  const w = window as unknown as {
    webkit?: { messageHandlers?: { external?: { postMessage?: (m: string) => void } } };
    chrome?: { webview?: { postMessage?: (m: string) => void } };
  };
  try {
    if (typeof w.webkit?.messageHandlers?.external?.postMessage === "function") {
      w.webkit.messageHandlers.external.postMessage(message);
      return true;
    }
    if (typeof w.chrome?.webview?.postMessage === "function") {
      w.chrome.webview.postMessage(message);
      return true;
    }
  } catch {
    // ignore native bridge errors
  }
  return false;
}

export type NativeResizeEdge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

export const triggerNativeResize = (edge: NativeResizeEdge): boolean =>
  postNativeWailsMessage(`wails:resize:${edge}-resize`);
export const triggerNativeWindowDrag = (): boolean => postNativeWailsMessage("wails:drag");
export const triggerNativeTitlebarDoubleClick = (): boolean => postNativeWailsMessage("wails:drag:doubleclick");

export type { BrowserDownloadEvent, BrowserEvents, BrowserFrontEvent, BrowserState } from "./desktopBrowserBridge.ts";
import { browserRevLedger, type BrowserEvents, type BrowserState } from "./desktopBrowserBridge.ts";

export const supportsEmbeddedBrowser = () => getDesktopBridgeInfo()?.supportsEmbeddedBrowser === true;

// All close paths (including topic removal) share this local bridge.
const capacityWaiters = new Set<() => void>();

export function retryLimitedPage(state: BrowserState | undefined, retry: (next: BrowserState) => void) {
  if (!state?.limit || !state.url) return;
  const resume = () => { capacityWaiters.delete(resume); retry({ ...state, limit: undefined, loading: true }); };
  capacityWaiters.add(resume);
  return () => { capacityWaiters.delete(resume); };
}

export class BrowserCommandError extends Error {
  readonly status?: number;
  readonly disconnected: boolean;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "BrowserCommandError";
    this.status = status;
    this.disconnected = status === undefined || status === 503;
  }
}

export async function browserCommand(action: string, tabId: string, data = {}): Promise<BrowserState> {
  const res = await bridgeFetch("/quick-browser/command", { method: "POST", body: { action, tabId, ...data } });
  if (!res?.ok) {
    const msg = (await res?.json().catch(() => null))?.error || "Desktop bridge unavailable";
    throw new BrowserCommandError(msg, res?.status);
  }
  if (action === "destroy") capacityWaiters.forEach((resume) => resume());
  return res.json();
}

export const browserControl = (action: "pause" | "resume" | "keep", tabId: string): Promise<BrowserState> =>
  browserCommand(action, tabId);
export const subscribeBrowser = (events: BrowserEvents) => subscribeDesktopBridge(events);
export const emitBrowserSynced = (tabs?: readonly BrowserState[]): void => emitDesktopBridge((sub) => sub.synced?.(tabs));

export function reconnectDesktopBridge(): void {
  const info = getDesktopBridgeInfo();
  if (!info || typeof EventSource === "undefined") return;
  closeSharedDesktopBridgeES();
  ensureSharedDesktopBridgeES(`${info.bridgeUrl}/events?token=${encodeURIComponent(info.token)}`);
}

interface DesktopBridgeSub extends BrowserEvents {
  onUpdateState?: (st: UpdateStatus) => void;
  onUpdateProgress?: (ev: UpdateProgressEvent) => void;
  onOpenModal?: () => void;
  onNotificationClick?: (ev: DesktopNotificationClickEvent) => void;
  onWindowState?: (st: DesktopWindowState) => void;
  onSystemState?: (st: DesktopSystemState) => void;
  onTrayPrivacyChange?: (hidePreview: boolean) => void;
}

const desktopBridgeSubs = new Set<DesktopBridgeSub>();
const desktopFileDropSubs = new Set<(ev: DesktopFilesDroppedEvent) => void>();
let cleanupDesktopFileDropBridge: (() => void) | null = null;
let sharedDesktopBridgeES: EventSource | null = null;
let sharedDesktopBridgeUrl = "";

function emitDesktopFilesDropped(ev: DesktopFilesDroppedEvent): void {
  for (const sub of Array.from(desktopFileDropSubs)) {
    try {
      sub(ev);
    } catch {
      // isolate subscriber errors
    }
  }
}

function syncDesktopFileDropBridge(info: DesktopBridgeInfo | null): void {
  if (cleanupDesktopFileDropBridge) {
    cleanupDesktopFileDropBridge();
    cleanupDesktopFileDropBridge = null;
  }
  if (!info?.supportsFileDrop) return;
  cleanupDesktopFileDropBridge = installWailsFileDropBridge({
    resolveDroppedFiles: (paths, target, targetId) =>
      bridgeJson<DesktopFilesDroppedEvent>("/dropped-files", {
        method: "POST",
        body: { paths, target, targetId },
      }),
    onFilesDropped: emitDesktopFilesDropped,
    postNativeMessage: postNativeWailsMessage,
  });
}

function closeSharedDesktopBridgeES(): void {
  if (sharedDesktopBridgeES) {
    sharedDesktopBridgeES.close();
    sharedDesktopBridgeES = null;
  }
  sharedDesktopBridgeUrl = "";
}

function emitDesktopBridge(fn: (sub: DesktopBridgeSub) => void): void {
  for (const sub of Array.from(desktopBridgeSubs)) {
    try {
      fn(sub);
    } catch {
      // isolate subscriber errors
    }
  }
}

function parseDesktopJsonEvent<T>(raw: Event): T | null {
  try {
    const parsed = JSON.parse((raw as MessageEvent<string>).data);
    return parsed && typeof parsed === "object" ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function ensureSharedDesktopBridgeES(url: string): void {
  if (typeof EventSource === "undefined") return;
  if (sharedDesktopBridgeES && sharedDesktopBridgeUrl === url) return;
  closeSharedDesktopBridgeES();
  const es = new EventSource(url);
  sharedDesktopBridgeES = es;
  sharedDesktopBridgeUrl = url;
  es.addEventListener("open", () => {
    for (const sub of desktopBridgeSubs) sub.reconnect?.();
  });
  es.addEventListener("error", () => {
    browserRevLedger.reset();
    for (const sub of desktopBridgeSubs) sub.disconnect?.();
  });
  for (const name of ["browser_state", "browser_closed", "browser_front", "browser_download", "browser_key", "browser_open"] as const) {
    es.addEventListener(name, (event) => {
      try {
        const data = JSON.parse((event as MessageEvent<string>).data);
        if (!data || typeof data.tabId !== "string") return;
        if (name === "browser_state") {
          if (!browserRevLedger.acceptState(data)) return;
        } else if (name === "browser_closed") {
          if (!browserRevLedger.acceptClosed(data)) return;
        }
        for (const sub of desktopBridgeSubs) sub[name]?.(data);
      } catch (err) {
        console.warn("Invalid desktop browser event", err);
      }
    });
  }
  es.addEventListener("update_state", (raw: Event) => {
    const parsed = parseDesktopJsonEvent<UpdateStatus>(raw);
    if (parsed) emitDesktopBridge((sub) => sub.onUpdateState?.(parsed));
  });
  es.addEventListener("update_progress", (raw: Event) => {
    const parsed = parseDesktopJsonEvent<UpdateProgressEvent>(raw);
    if (parsed && parsed.progress) emitDesktopBridge((sub) => sub.onUpdateProgress?.(parsed));
  });
  es.addEventListener("open_update_modal", () => {
    emitDesktopBridge((sub) => sub.onOpenModal?.());
  });
  es.addEventListener("notification_click", (raw: Event) => {
    const parsed = parseDesktopJsonEvent<DesktopNotificationClickEvent>(raw);
    if (parsed) emitDesktopBridge((sub) => sub.onNotificationClick?.(parsed));
  });
  es.addEventListener("window_state", (raw: Event) => {
    const parsed = parseDesktopJsonEvent<Partial<DesktopWindowState>>(raw);
    if (!parsed) return;
    const next: DesktopWindowState = {
      maximised: Boolean(parsed.maximised),
      fullscreen: Boolean(parsed.fullscreen),
      focused: parsed.focused !== false,
    };
    emitDesktopBridge((sub) => sub.onWindowState?.(next));
  });
  es.addEventListener("system_state", (raw: Event) => {
    const parsed = parseDesktopJsonEvent<DesktopSystemState>(raw);
    if (parsed) emitDesktopBridge((sub) => sub.onSystemState?.(parsed));
  });
  es.addEventListener("tray_privacy", (raw: Event) => {
    const parsed = parseDesktopJsonEvent<{ hidePreview?: unknown }>(raw);
    if (parsed && typeof parsed.hidePreview === "boolean") {
      emitDesktopBridge((sub) => sub.onTrayPrivacyChange?.(parsed.hidePreview as boolean));
    }
  });
}

function subscribeDesktopBridge(sub: DesktopBridgeSub): () => void {
  const info = getDesktopBridgeInfo();
  if (!info || typeof EventSource === "undefined") {
    return () => {};
  }
  const url = `${info.bridgeUrl}/events?token=${encodeURIComponent(info.token)}`;
  desktopBridgeSubs.add(sub);
  ensureSharedDesktopBridgeES(url);
  return () => {
    desktopBridgeSubs.delete(sub);
    if (desktopBridgeSubs.size === 0) {
      closeSharedDesktopBridgeES();
    }
  };
}

export function subscribeDesktopUpdateEvents(handlers: {
  onUpdateState?: (st: UpdateStatus) => void;
  onUpdateProgress?: (ev: UpdateProgressEvent) => void;
  onOpenModal?: () => void;
  onReconnect?: () => void;
}): () => void {
  return subscribeDesktopBridge({
    onUpdateState: handlers.onUpdateState,
    onUpdateProgress: handlers.onUpdateProgress,
    onOpenModal: handlers.onOpenModal,
    reconnect: handlers.onReconnect,
  });
}

export const subscribeDesktopNotificationClicks = (onNotificationClick: (ev: DesktopNotificationClickEvent) => void) =>
  subscribeDesktopBridge({ onNotificationClick });

export const subscribeDesktopWindowState = (onWindowState: (st: DesktopWindowState) => void) =>
  subscribeDesktopBridge({ onWindowState });

export function subscribeDesktopFilesDropped(
  onFilesDropped: (ev: DesktopFilesDroppedEvent) => void,
): () => void {
  if (!getDesktopBridgeInfo()?.supportsFileDrop) return () => {};
  desktopFileDropSubs.add(onFilesDropped);
  return () => {
    desktopFileDropSubs.delete(onFilesDropped);
  };
}

export const subscribeDesktopSystemState = (onSystemState: (st: DesktopSystemState) => void) =>
  subscribeDesktopBridge({ onSystemState });

export const subscribeDesktopTrayPrivacyChange = (onTrayPrivacyChange: (hidePreview: boolean) => void) =>
  subscribeDesktopBridge({ onTrayPrivacyChange });

// Eagerly capture & scrub `#__clowder_desktop=...` before React router or UI reads the URL.
if (typeof window !== "undefined") {
  getDesktopBridgeInfo();
}
