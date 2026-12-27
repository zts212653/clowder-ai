// Pure helpers for MobileRelayApp bottom-sheet gestures, IME-safe sending, and E2EE relay media URLs.

export interface SheetDragDecision {
  action: "dismiss" | "expand" | "collapse" | "snap";
}

export interface SheetDragOptions {
  offsetY: number;
  velocityPxPerMs: number;
  sheetHeight: number;
  dismissible: boolean;
  expandable: boolean;
  expanded: boolean;
}

/**
 * Computes damped visual translateY while dragging a bottom sheet.
 * Positive deltaY pulls downward; negative deltaY pulls upward.
 */
export function computeSheetDragOffset(
  deltaY: number,
  opts: { dismissible: boolean; expandable: boolean; expanded: boolean },
): number {
  if (!Number.isFinite(deltaY)) return 0;
  if (deltaY >= 0) {
    if (!opts.dismissible) {
      return Math.min(40, Math.round(deltaY * 0.22));
    }
    return Math.round(deltaY);
  }
  // Pulling upward
  const up = Math.abs(deltaY);
  if (opts.expandable && !opts.expanded) {
    // Allow noticeable upward travel before rubber-band resistance
    const free = Math.min(up, 96);
    const excess = Math.max(0, up - 96);
    return -Math.round(free + excess * 0.18);
  }
  return -Math.min(28, Math.round(up * 0.18));
}

/**
 * Resolves the post-release target state of a bottom sheet gesture.
 */
export function resolveSheetDragRelease(opts: SheetDragOptions): SheetDragDecision {
  const { offsetY, velocityPxPerMs, sheetHeight, dismissible, expandable, expanded } = opts;
  const safeHeight = Math.max(200, sheetHeight || 400);

  // Pulling upward enough when expandable and not yet expanded -> expand
  if (expandable && !expanded && (offsetY <= -48 || (velocityPxPerMs <= -0.45 && offsetY <= -16))) {
    return { action: "expand" };
  }

  // Pulling downward while expanded: a moderate pull collapses back to default height,
  // while a fast or deep pull dismisses directly.
  if (expanded && offsetY > 0) {
    const deepDismiss = offsetY >= Math.min(240, safeHeight * 0.45);
    const fastDismiss = velocityPxPerMs >= 0.85 && offsetY >= 56;
    if (dismissible && (deepDismiss || fastDismiss)) {
      return { action: "dismiss" };
    }
    if (offsetY >= 64 || (velocityPxPerMs >= 0.4 && offsetY >= 24)) {
      return { action: "collapse" };
    }
    return { action: "snap" };
  }

  // Normal (non-expanded) downward pull -> dismiss if past threshold or flicked down
  if (dismissible && offsetY > 0) {
    const distThreshold = Math.min(130, Math.max(76, safeHeight * 0.24));
    if (offsetY >= distThreshold || (velocityPxPerMs >= 0.45 && offsetY >= 28)) {
      return { action: "dismiss" };
    }
  }

  return { action: "snap" };
}

/**
 * Computes backdrop opacity multiplier (0.15..1) as the sheet is pulled downward.
 */
export function computeSheetScrimOpacity(offsetY: number, sheetHeight: number): number {
  if (offsetY <= 0) return 1;
  const denom = Math.max(240, sheetHeight || 420);
  const progress = Math.min(1, offsetY / denom);
  return Number(Math.max(0.15, 1 - progress * 0.82).toFixed(3));
}

/**
 * Returns true if a media URL points to a local daemon API path that must be fetched
 * through the E2EE relay tunnel when running in mobile remote mode.
 */
export function isRelayTunneledMediaPath(url: string | undefined | null): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  return trimmed.startsWith("/api/v1/");
}

// RelayImage can fetch group images directly. The file viewer still needs a local path.
export function requiresDesktopFileViewer(att: { url?: string; path?: string; isImage?: boolean }): boolean {
  return !att.isImage && !att.path && !!att.url?.startsWith("/api/v1/groups/");
}

/**
 * Appends download=1 safely without corrupting blob: or data: URLs.
 */
export function buildSafeDownloadHref(src: string): string {
  const trimmed = src.trim();
  if (!trimmed || trimmed.startsWith("blob:") || trimmed.startsWith("data:")) {
    return trimmed;
  }
  return trimmed.includes("?") ? `${trimmed}&download=1` : `${trimmed}?download=1`;
}

const TRAILING_ECHO_PUNCT_RE = /[。！？，、；：.!?,;:…\s]+$/u;

function normalizeForEchoCompare(text: string): string {
  return text.trim().replace(TRAILING_ECHO_PUNCT_RE, "").trim();
}

/**
 * Determines whether an incoming textarea onChange value right after sending is a stale
 * IME / voice-dictation rebound of the text we just submitted (including cases where
 * dictation finalizes trailing punctuation like "。" right after the send tap).
 */
export function isStalePostSendEcho(
  nextValue: string,
  lastSentRaw: string,
  nowMs: number,
  guardUntilMs: number,
): boolean {
  if (nowMs > guardUntilMs || !lastSentRaw) return false;
  const trimmedNext = nextValue.trim();
  if (!trimmedNext) return false;
  if (trimmedNext === lastSentRaw || nextValue === lastSentRaw) return true;
  const normNext = normalizeForEchoCompare(trimmedNext);
  const normSent = normalizeForEchoCompare(lastSentRaw);
  return Boolean(normNext) && normNext === normSent;
}

const UNCERTAIN_SEND_ERROR_RE =
  /超时|timeout|timed out|session_closed|relay_disconnected|remote_closed|disconnected|中继|relay|离线|offline|断开|重连|reconnecting|远程加密会话|远程连接异常|remote session|remote connection|无法连接|cannot connect|unable to connect|handshake|网络|network|failed to fetch|load failed|abort|socket|解压|decompress|HTTP\s*50[234]/i;

/**
 * Returns true when a send error comes from a transport/relay/timeout blip where the
 * host daemon may have already accepted the message.
 */
export function isUncertainSendError(message: string): boolean {
  return UNCERTAIN_SEND_ERROR_RE.test(message);
}

/**
 * Splits a clicked file reference like "web/src/App.tsx:42-60" into clean path and line range.
 */
export function parseFileRefRange(raw: string): { path: string; startLine?: number; endLine?: number } {
  const trimmed = raw.trim().replace(/^`+|`+$/g, "");
  const lineHash = trimmed.match(/^(.*)#L(\d+)(?:-L?(\d+))?$/);
  if (lineHash) {
    const startLine = Number(lineHash[2]);
    const endLine = lineHash[3] ? Number(lineHash[3]) : startLine;
    return {
      path: lineHash[1],
      startLine: Number.isFinite(startLine) && startLine > 0 ? startLine : undefined,
      endLine: Number.isFinite(endLine) && endLine > 0 ? endLine : undefined,
    };
  }
  const lineColon = trimmed.match(/^(.*):(\d+)(?:-(\d+))?(?::\d+)?$/);
  if (lineColon && lineColon[1] && !/^[A-Za-z]$/.test(lineColon[1])) {
    const startLine = Number(lineColon[2]);
    const endLine = lineColon[3] ? Number(lineColon[3]) : startLine;
    return {
      path: lineColon[1],
      startLine: Number.isFinite(startLine) && startLine > 0 ? startLine : undefined,
      endLine: Number.isFinite(endLine) && endLine > 0 ? endLine : undefined,
    };
  }
  return { path: trimmed };
}
