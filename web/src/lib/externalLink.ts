import { isDesktopApp, supportsDesktopDownload } from "./desktopBridge.ts";
import { downloadFileFromHref } from "./desktopDownload.ts";
import { openExternalLink, parseSafeExternalURL } from "./openRouter.ts";

/**
 * Formats a concise human-readable label for link context menu headers.
 */
export function formatLinkHeaderLabel(raw: string): string {
  const trimmed = raw.trim();
  try {
    const u = new URL(trimmed);
    if (u.protocol === "http:" || u.protocol === "https:") {
      const path = u.pathname && u.pathname !== "/" ? u.pathname : "";
      return `${u.host}${path}`;
    }
    if (u.protocol === "mailto:") {
      return trimmed.slice("mailto:".length).split("?")[0] || trimmed;
    }
    if (u.protocol === "tel:") {
      return trimmed.slice("tel:".length) || trimmed;
    }
  } catch {
    // fall back to raw
  }
  return trimmed;
}

function resolveDesktopAnchorHref(
  rawHref: string | undefined,
  opts: { target?: string | null; currentOrigin?: string },
): string | undefined {
  if (!rawHref || /\p{Cc}/u.test(rawHref)) return undefined;
  const trimmed = rawHref.trim();
  if (
    opts.target === "_blank" &&
    trimmed.startsWith("/") &&
    !trimmed.startsWith("//") &&
    !trimmed.startsWith("/\\") &&
    opts.currentOrigin
  ) {
    return `${opts.currentOrigin}${trimmed}`;
  }
  return trimmed;
}

/**
 * Determines whether clicking an `<a href>` inside the Wails desktop webview should be
 * intercepted and routed to the OS default browser / external app.
 */
export function shouldInterceptDesktopAnchorClick(
  rawHref: string | undefined,
  opts: { hasDownload?: boolean; target?: string | null; currentOrigin?: string },
): boolean {
  if (opts.hasDownload) return false;
  const parsed = parseSafeExternalURL(resolveDesktopAnchorHref(rawHref, opts));
  if (!parsed) return false;
  if (parsed.scheme === "mailto" || parsed.scheme === "tel") {
    return true;
  }
  if (opts.target === "_blank") {
    return true;
  }
  if (opts.currentOrigin) {
    try {
      const u = new URL(parsed.url);
      if (u.origin !== opts.currentOrigin) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Formats a Markdown citation token when inserting a page link from the built-in
 * browser back into the active topic composer.
 */
export function formatQuickBrowserQuote(url: string, title?: string): string {
  const cleanURL = url.trim();
  if (!cleanURL) return "";
  const cleanTitle = (title ?? "").replace(/[\r\n]+/g, " ").replace(/[[\]]/g, "").trim();
  if (!cleanTitle) return cleanURL;
  return `[${cleanTitle}](${cleanURL})`;
}

/**
 * Determines whether a desktop anchor click should route to the built-in browser
 * tab (default left-click on http/https) instead of the OS default browser
 * (Cmd/Ctrl+click, mailto/tel, or non-desktop).
 */
export function shouldRouteClickToQuickBrowser(
  rawHref: string | undefined,
  opts: { metaKey?: boolean; ctrlKey?: boolean; quickBrowserSupported?: boolean },
): boolean {
  if (!opts.quickBrowserSupported) return false;
  if (opts.metaKey || opts.ctrlKey) return false;
  const parsed = parseSafeExternalURL(rawHref);
  return Boolean(parsed && (parsed.scheme === "http" || parsed.scheme === "https"));
}

/**
 * Determines whether clicking an `<a href download>` inside the Wails desktop webview
 * should be intercepted and routed to the native Save As bridge instead of being dropped
 * by WKWebView.
 */
export function shouldInterceptDesktopDownloadAnchor(
  rawHref: string | undefined,
  opts: { hasDownload?: boolean; supportsDownload?: boolean },
): boolean {
  if (!opts.hasDownload || !opts.supportsDownload) return false;
  const trimmed = (rawHref ?? "").trim();
  if (!trimmed || trimmed.startsWith("#") || /\p{Cc}/u.test(trimmed)) return false;
  if (/^javascript:/i.test(trimmed)) return false;
  return true;
}

/**
 * Installs a document-level click interceptor inside the Wails desktop webview so every
 * download link (`<a download>`) opens the native Save As dialog and every external link
 * (`https://`, `http://`, `mailto:`, `tel:`) opens cleanly: http(s) links fall back to
 * external opening if the route returns false or throws. Cmd/Ctrl+click and non-web
 * schemes go straight to the OS default browser/app.
 */
export function installDesktopExternalLinkInterceptor(
  onOpenURL?: (url: string) => boolean | Promise<boolean>,
): () => void {
  if (typeof document === "undefined" || !isDesktopApp()) {
    return () => {};
  }
  const onClick = async (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0) return;
    const target = e.target as Element | null;
    const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!anchor) return;
    const rawHref = anchor.getAttribute("href") ?? "";
    const hasDownload = anchor.hasAttribute("download");
    if (
      shouldInterceptDesktopDownloadAnchor(rawHref, {
        hasDownload,
        supportsDownload: supportsDesktopDownload(),
      })
    ) {
      e.preventDefault();
      const suggested = anchor.getAttribute("download") || undefined;
      void downloadFileFromHref(rawHref, suggested);
      return;
    }
    const anchorTarget = anchor.getAttribute("target");
    if (
      !shouldInterceptDesktopAnchorClick(rawHref, {
        hasDownload,
        target: anchorTarget,
        currentOrigin: window.location.origin,
      })
    ) {
      return;
    }
    const resolvedHref = resolveDesktopAnchorHref(rawHref, {
      target: anchorTarget,
      currentOrigin: window.location.origin,
    }) ?? rawHref;
    e.preventDefault();
    if (
      onOpenURL && shouldRouteClickToQuickBrowser(resolvedHref, {
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        quickBrowserSupported: true,
      })
    ) {
      try {
        if (await onOpenURL(resolvedHref)) return;
      } catch {
        // A failed route still needs the external fallback after preventDefault().
      }
    }
    void openExternalLink(resolvedHref);
  };
  document.addEventListener("click", onClick);
  return () => document.removeEventListener("click", onClick);
}
