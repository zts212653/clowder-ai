type Box = Pick<DOMRect, "left" | "right" | "top" | "bottom">;

export function overlapsBrowser(a: Box, b: Box): boolean {
  return Math.max(a.left, b.left) < Math.min(a.right, b.right)
    && Math.max(a.top, b.top) < Math.min(a.bottom, b.bottom);
}

/** Covering hides the native page, so only do it until the page has something to show; trailing resources may load for minutes. */
export function browserLoadOverlay(loading: boolean, slow: boolean, state?: { title: string; canBack: boolean }) {
  const waiting = loading && !state?.canBack && !state?.title;
  return { waiting, slow: waiting && slow };
}

export type BrowserErrorKind = "blocked_origin" | "cert" | "timeout" | "interrupted" | "offline" | "not_found" | "connect" | "unknown";

export function classifyBrowserError(issue?: string): BrowserErrorKind {
  if (!issue) return "unknown";
  if (/blocked (?:host|desktop) origin/i.test(issue)) return "blocked_origin";
  const wv2 = issue.match(/WebErrorStatus (\d+)/);
  if (wv2) {
    const code = Number(wv2[1]);
    if (code >= 1 && code <= 5) return "cert";
    if (code === 7) return "timeout";
    if (code === 9 || code === 10) return "interrupted";
    if (code === 11) return "offline";
    if (code === 13) return "not_found";
    if (code === 6 || code === 12) return "connect";
    return "unknown";
  }
  const ns = issue.match(/NSURLError (-?\d+)/);
  if (ns) {
    const code = Number(ns[1]);
    if (code <= -1200 && code >= -1206) return "cert";
    if (code === -1001) return "timeout";
    if (code === -1005) return "interrupted";
    if (code === -1009 || code === -1020) return "offline";
    if (code === -1003) return "not_found";
    if (code === -1004) return "connect";
    return "unknown";
  }
  return "unknown";
}
