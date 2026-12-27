let baseFaviconHref: string | null = null;
let cachedFaviconImage: HTMLImageElement | null = null;
let lastBadgeKey = "";
let activeThemeDark: boolean | null = null;
let lastUrgentState: { urgentCount: number; hasError: boolean } = { urgentCount: 0, hasError: false };
const themeDarkListeners = new Set<() => void>();

export function isDocumentDarkTheme(): boolean {
  return typeof document !== "undefined" && document.documentElement?.dataset?.theme === "dark";
}

export function getBrandIconSrc(kind: "favicon" | "icon192", dark = isDocumentDarkTheme()): string {
  if (kind === "icon192") return dark ? "/icon-192-dark.png" : "/icon-192.png";
  return dark ? "/favicon-32x32-dark.png" : "/favicon-32x32.png";
}

export function subscribeThemeDark(listener: () => void): () => void {
  themeDarkListeners.add(listener);
  return () => {
    themeDarkListeners.delete(listener);
  };
}

export function getThemeDarkSnapshot(): boolean {
  return activeThemeDark ?? isDocumentDarkTheme();
}

function findPrimaryFaviconLink(): HTMLLinkElement | null {
  if (typeof document === "undefined") return null;
  return (
    document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/png"]') ??
    document.querySelector<HTMLLinkElement>('link[rel="icon"]')
  );
}

export function setBrowserFaviconTheme(dark: boolean): void {
  const prevDark = activeThemeDark;
  activeThemeDark = dark;
  if (prevDark !== dark) {
    for (const fn of themeDarkListeners) fn();
  }
  if (typeof document === "undefined") return;

  const nextPng = getBrandIconSrc("favicon", dark);
  const nextIco = dark ? "/favicon-dark.ico" : "/favicon.ico";
  const baseChanged = baseFaviconHref !== nextPng;
  baseFaviconHref = nextPng;
  if (baseChanged) {
    cachedFaviconImage = null;
  }

  for (const link of document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]')) {
    if (link.type !== "image/png" && link.getAttribute("type") !== "image/png") {
      link.href = nextIco;
    }
  }

  const primary = findPrimaryFaviconLink();
  if (!primary) return;
  if (lastUrgentState.urgentCount > 0) {
    // Force redraw of the status dot on top of the new theme's base icon.
    lastBadgeKey = "";
    updateBrowserAttentionBadge(lastUrgentState.urgentCount, lastUrgentState.hasError);
    return;
  }
  primary.href = nextPng;
}

export function resetBrowserAttentionBadgeForTest(): void {
  baseFaviconHref = null;
  cachedFaviconImage = null;
  lastBadgeKey = "";
  activeThemeDark = null;
  lastUrgentState = { urgentCount: 0, hasError: false };
}

/**
 * Overlays a restrained status dot on the browser favicon whenever there are
 * urgent topics awaiting reply or in error.
 *
 * Intentionally does NOT write `document.title`; window/tab title formatting
 * has a single source of truth in `useDesktopWindowAndBadges` via
 * `formatDocumentTitleWithBadge`.
 */
export function updateBrowserAttentionBadge(
  urgentCount: number,
  hasError: boolean,
): void {
  lastUrgentState = { urgentCount, hasError };
  if (typeof document === "undefined") return;

  const badgeKey = urgentCount > 0 ? (hasError ? "error" : "needs_reply") : "clean";
  if (badgeKey === lastBadgeKey) return;
  lastBadgeKey = badgeKey;

  const link = findPrimaryFaviconLink();
  if (!link) return;
  if (baseFaviconHref === null) {
    baseFaviconHref = link.getAttribute("href") || getBrandIconSrc("favicon");
  }
  if (badgeKey === "clean") {
    link.href = baseFaviconHref;
    return;
  }

  const drawBadge = (img: HTMLImageElement) => {
    try {
      const size = 32;
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(img, 0, 0, size, size);
      // Outer subtle white ring for crisp contrast on both light and dark browser tab bars.
      ctx.beginPath();
      ctx.arc(24.5, 7.5, 6.8, 0, Math.PI * 2);
      ctx.fillStyle = "#ffffff";
      ctx.fill();
      // Inner status dot matching STATUS_META colors.
      ctx.beginPath();
      ctx.arc(24.5, 7.5, 5.2, 0, Math.PI * 2);
      ctx.fillStyle = hasError ? "#d94343" : "#c47f17";
      ctx.fill();
      if (lastBadgeKey === badgeKey) {
        link.href = canvas.toDataURL("image/png");
      }
    } catch {
      // ignore canvas errors
    }
  };

  if (cachedFaviconImage && cachedFaviconImage.complete && cachedFaviconImage.naturalWidth > 0) {
    drawBadge(cachedFaviconImage);
    return;
  }
  const targetHref = baseFaviconHref;
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.onload = () => {
    if (baseFaviconHref !== targetHref) return;
    cachedFaviconImage = img;
    drawBadge(img);
  };
  img.src = targetHref;
}
