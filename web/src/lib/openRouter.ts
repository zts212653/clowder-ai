import { ApiError, api, topicFileDownloadUrl } from "./api.ts";
import { getDesktopBridgeInfo, supportsEmbeddedBrowser, isDesktopApp, openDesktopExternalURL } from "./desktopBridge.ts";
import { hasHarmonyActions, openHarmonyLink } from "./harmonyBridge.ts";
import { downloadFileFromHref } from "./desktopDownload.ts";

export type Intent = "preview" | "external" | "download" | "reveal" | "browser";
type URLTarget = { kind: "url"; url: string };
type FileTarget = { kind: "file"; topicId: string; fileRef: string; downloadUrl?: string; isDir?: boolean };
type WorkTarget = { kind: "work"; workId: string; version?: number };
type VisualTarget = { kind: "visual"; visualId: string };
export type Target = URLTarget | FileTarget | WorkTarget | VisualTarget;

type Handler<T> = (target: T, intent: Intent) => boolean | Promise<boolean>;

// Register view-specific actions per caller, without importing UI components or sharing tab state.
export interface OpenHandlers {
  previewFile?: Handler<FileTarget>;
  work?: Handler<WorkTarget>;
  visual?: Handler<VisualTarget>;
  browser?: Handler<URLTarget>;
}

export type SafeExternalScheme = "http" | "https" | "mailto" | "tel";

export interface ParsedExternalURL {
  url: string;
  scheme: SafeExternalScheme;
}

/**
 * Validates and normalizes an external URL that may safely be opened in the OS browser
 * or default handler (`http`, `https`, `mailto`, `tel`). Rejects `javascript:`, `file:`,
 * `data:`, control characters, and malformed URLs.
 */
export function parseSafeExternalURL(raw: string | undefined): ParsedExternalURL | null {
  if (!raw || /\p{Cc}/u.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096) {
    return null;
  }
  try {
    const u = new URL(trimmed);
    if (u.href.length > 4096) return null;
    const scheme = u.protocol.replace(/:$/, "").toLowerCase();
    if (scheme === "http" || scheme === "https") {
      if (!u.hostname) return null;
      return { url: u.href, scheme };
    }
    if (scheme === "mailto" || scheme === "tel") {
      if (!u.pathname.trim()) return null;
      return { url: u.href, scheme };
    }
    return null;
  } catch {
    return null;
  }
}

export function openHtmlBlobInNewTab(html: string): boolean {
  if (typeof window === "undefined" || typeof Blob === "undefined" || !html.trim()) return false;
  const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
  try {
    window.open(url, "_blank", "noopener,noreferrer");
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return true;
  } catch {
    URL.revokeObjectURL(url);
    return false;
  }
}

export interface ExternalLinkFailure { url: string; code?: string; message?: string }
const listeners = new Set<(failure: ExternalLinkFailure) => void>();

export function onExternalLinkFailure(listener: (failure: ExternalLinkFailure) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function isLocalPath(href: string): boolean {
  return href.startsWith("/") && !href.startsWith("//") && !href.startsWith("/\\");
}

// Attachment and tool image URLs can be root-relative API paths.
export function openWebLink(raw: string, opts?: { allowLocalPath?: boolean }): Promise<boolean> {
  if (/\p{Cc}/u.test(raw)) return Promise.resolve(false);
  raw = raw.trim();
  if (opts?.allowLocalPath && isLocalPath(raw) && typeof window !== "undefined") {
    raw = window.location.origin + raw;
  }
  const parsed = parseSafeExternalURL(raw);
  return parsed?.scheme === "http" || parsed?.scheme === "https"
    ? openTarget({ kind: "url", url: parsed.url }, "external")
    : Promise.resolve(false);
}

async function openExternal(parsed: ParsedExternalURL, silent = false): Promise<boolean> {
  if (hasHarmonyActions()) return openHarmonyLink(parsed.url);
  if (isDesktopApp()) {
    const failure: ExternalLinkFailure = { url: parsed.url };
    const bridge = await openDesktopExternalURL(parsed.url);
    if (bridge) {
      if (bridge.ok) return true;
      failure.code = bridge.code;
      failure.message = bridge.error;
    } else {
      try {
        if ((await api.openExternalURL(parsed.url))?.ok) return true;
      } catch (err) {
        if (err instanceof ApiError) failure.code = err.code;
        if (err instanceof Error) failure.message = err.message;
      }
    }
    if (!silent) listeners.forEach(listener => listener(failure));
    return false;
  }

  if (typeof window !== "undefined") {
    if (parsed.scheme === "mailto" || parsed.scheme === "tel") {
      const a = document.createElement("a");
      a.href = parsed.url;
      a.rel = "noopener noreferrer";
      a.click();
      return true;
    }
    try {
      // With noopener the browser returns null even when the tab opens, so a
      // normal initiation counts as success and only thrown errors are failures.
      window.open(parsed.url, "_blank", "noopener,noreferrer");
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

// Native download links and programmatic downloads use the same URL policy.
export function downloadHrefFor(target: URLTarget | FileTarget): string | undefined {
  const href = target.kind === "url"
    ? target.url
    : target.downloadUrl || (!target.isDir ? topicFileDownloadUrl(target.topicId, target.fileRef) : undefined);
  if (!href || /\p{Cc}/u.test(href)) return undefined;
  if (isLocalPath(href)) return href;
  if (/^(blob:|data:image\/)/i.test(href)) return href;
  const parsed = parseSafeExternalURL(href);
  return parsed?.scheme === "http" || parsed?.scheme === "https" ? parsed.url : undefined;
}

export async function openTarget(
  target: Target,
  intent: Intent = "preview",
  handlers: OpenHandlers = {},
): Promise<boolean> {
  if (target.kind === "work") return handlers.work?.(target, intent) ?? false;
  if (target.kind === "visual") return handlers.visual?.(target, intent) ?? false;

  if (intent === "download") {
    const href = downloadHrefFor(target);
    if (!href) return false;
    return downloadFileFromHref(href, "");
  }

  if (target.kind === "url") {
    const parsed = parseSafeExternalURL(target.url);
    if (!parsed) return false;
    if (intent === "browser" && (parsed.scheme === "http" || parsed.scheme === "https")) {
      return handlers.browser?.({ kind: "url", url: parsed.url }, intent) ?? false;
    }
    return (intent === "external" || intent === "preview") && openExternal(parsed);
  }

  // Preserve API errors so the caller can distinguish missing files and denied actions.
  const { topicId, fileRef } = target;
  switch (intent) {
    case "preview": return handlers.previewFile?.(target, intent) ?? false;
    case "external": return (await api.openTopicFileDefault(topicId, fileRef)).ok;
    case "reveal": return (await api.revealTopicFile(topicId, fileRef)).ok;
    default: return false;
  }
}

let openEmbedded: ((url: string) => boolean) | undefined;

export function registerEmbeddedBrowser(open: (url: string) => boolean) {
  openEmbedded = open;
  return () => { if (openEmbedded === open) openEmbedded = undefined; };
}

function normalizeUrlHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

function effectiveUrlPort(u: URL): string {
  return u.port || (u.protocol === "https:" ? "443" : "80");
}

function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "::" || host === "0:0:0:0:0:0:0:1" || host === "0:0:0:0:0:0:0:0") return true;
  return /^(?:127(?:\.\d{1,3}){3}|0\.0\.0\.0)$/.test(host);
}

/**
 * Mirrors desktop `cdpengine.ValidateTargetURL` origin blocking: the embedded
 * browser rejects Clowder's own backend and desktop bridge origins for security,
 * so those URLs must fall back to the OS default browser instead of opening a
 * broken embedded browser tab.
 */
export function isBlockedEmbeddedBrowserOrigin(rawUrl: string): boolean {
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    return false;
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") return false;
  const host = normalizeUrlHost(target.hostname);
  const targetPort = effectiveUrlPort(target);
  const blockedOrigins: string[] = [];
  if (typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null") {
    blockedOrigins.push(window.location.origin);
  }
  const bridgeUrl = getDesktopBridgeInfo()?.bridgeUrl;
  if (bridgeUrl) blockedOrigins.push(bridgeUrl);
  for (const origin of blockedOrigins) {
    let blocked: URL;
    try {
      blocked = new URL(origin);
    } catch {
      continue;
    }
    if (effectiveUrlPort(blocked) !== targetPort) continue;
    const blockedHost = normalizeUrlHost(blocked.hostname);
    if (host === blockedHost || (isLoopbackHost(host) && isLoopbackHost(blockedHost))) {
      return true;
    }
  }
  return false;
}

export function canOpenInEmbeddedBrowser(rawUrl: string): boolean {
  if (!supportsEmbeddedBrowser()) return false;
  const parsed = parseSafeExternalURL(rawUrl);
  if (!parsed || (parsed.scheme !== "http" && parsed.scheme !== "https")) return false;
  return !isBlockedEmbeddedBrowserOrigin(parsed.url);
}

function openBrowser(url: string) {
  if (!supportsEmbeddedBrowser()) return false;
  if (url && isBlockedEmbeddedBrowserOrigin(url)) return false;
  return openEmbedded?.(url) ?? false;
}

// The caller owns the external fallback.
export function tryQuickBrowser(url: string): Promise<boolean> {
  return openTarget({ kind: "url", url }, "browser", {
    browser: target => openBrowser(target.url),
  });
}

/**
 * Opens an http(s) URL inside the workbench built-in browser tab, falling back
 * to the OS default browser when unavailable. Passing an empty URL opens a new
 * built-in browser tab in the active topic.
 */
export async function openQuickBrowserLink(rawHref?: string): Promise<boolean> {
  const trimmed = typeof rawHref === "string" ? rawHref.trim() : "";
  if (!trimmed) {
    return openBrowser("");
  }
  return (await tryQuickBrowser(trimmed)) || openExternalLink(trimmed);
}

export function openExternalLink(url: string, opts?: { silent?: boolean }): Promise<boolean> {
  if (opts?.silent) {
    const parsed = parseSafeExternalURL(url);
    return parsed ? openExternal(parsed, true) : Promise.resolve(false);
  }
  return openTarget({ kind: "url", url }, "external");
}
