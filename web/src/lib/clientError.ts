import { isDesktopApp } from "./desktopBridge.ts";

export type ClientErrorKind = "react" | "error" | "unhandledrejection";

export interface ClientErrorReport {
  kind: ClientErrorKind;
  message: string;
  stack?: string;
  componentStack?: string;
  url?: string;
  userAgent?: string;
  desktop?: boolean;
}

const ENDPOINT = "/api/v1/client-errors";
const DEDUPE_WINDOW_MS = 10_000;
const MAX_REPORTS_PER_SESSION = 25;
const PRELOAD_RELOAD_KEY = "clowder:preload-reload-at";
const PRELOAD_RELOAD_COOLDOWN_MS = 15_000;

let installed = false;
let sessionReportCount = 0;
const recentFingerprints = new Map<string, number>();

function isBenignNoise(message: string): boolean {
  const m = message.trim();
  if (!m) return true;
  return (
    m.includes("ResizeObserver loop completed with undelivered notifications") ||
    m.includes("ResizeObserver loop limit exceeded")
  );
}

function truncateText(value: string | undefined, maxLen: number): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}…` : trimmed;
}

export function normalizeUnknownError(err: unknown): { message: string; stack?: string } {
  if (err instanceof Error) {
    const message = err.message || err.name || "Unknown Error";
    return { message, stack: err.stack };
  }
  if (typeof err === "string") {
    return { message: err };
  }
  try {
    return { message: JSON.stringify(err) || String(err) };
  } catch {
    return { message: String(err) };
  }
}

export function reportClientError(input: ClientErrorReport): boolean {
  const message = truncateText(input.message, 500) ?? "";
  if (isBenignNoise(message)) return false;

  const now = Date.now();
  const fingerprint = `${input.kind}:${message}`;
  const lastAt = recentFingerprints.get(fingerprint);
  if (lastAt !== undefined && now - lastAt < DEDUPE_WINDOW_MS) {
    return false;
  }
  if (sessionReportCount >= MAX_REPORTS_PER_SESSION) {
    return false;
  }
  recentFingerprints.set(fingerprint, now);
  sessionReportCount += 1;

  const payload: ClientErrorReport = {
    kind: input.kind,
    message,
    stack: truncateText(input.stack, 2000),
    componentStack: truncateText(input.componentStack, 1500),
    url:
      input.url ??
      (typeof window !== "undefined" && window.location ? window.location.href : undefined),
    userAgent:
      input.userAgent ??
      (typeof navigator !== "undefined" ? navigator.userAgent : undefined),
    desktop: input.desktop ?? isDesktopApp(),
  };

  const body = JSON.stringify(payload);
  try {
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      const blob = new Blob([body], { type: "application/json" });
      if (navigator.sendBeacon(ENDPOINT, blob)) {
        return true;
      }
    }
  } catch {
    // fall back to fetch
  }

  try {
    if (typeof fetch === "function") {
      void fetch(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        keepalive: true,
      }).catch(() => {
        // swallow reporting failures
      });
      return true;
    }
  } catch {
    // swallow reporting failures
  }
  return false;
}

export function tryRecoverFromPreloadError(
  storage: Pick<Storage, "getItem" | "setItem"> | null | undefined =
    typeof sessionStorage !== "undefined" ? sessionStorage : null,
  reload: () => void = () => window.location.reload(),
  now: number = Date.now(),
): boolean {
  if (!storage) return false;
  try {
    const last = Number(storage.getItem(PRELOAD_RELOAD_KEY) ?? "0");
    if (Number.isFinite(last) && last > 0 && now - last < PRELOAD_RELOAD_COOLDOWN_MS) {
      return false;
    }
    storage.setItem(PRELOAD_RELOAD_KEY, String(now));
  } catch {
    return false;
  }
  reload();
  return true;
}

export function installGlobalErrorHandlers(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;

  window.addEventListener("error", (ev: ErrorEvent) => {
    const fromErr = ev.error ? normalizeUnknownError(ev.error) : null;
    const message = fromErr?.message || ev.message || "Uncaught window error";
    const loc =
      ev.filename && ev.lineno
        ? `${ev.filename}:${ev.lineno}:${ev.colno || 0}`
        : undefined;
    const stack = fromErr?.stack || loc;
    reportClientError({ kind: "error", message, stack });
  });

  window.addEventListener("unhandledrejection", (ev: PromiseRejectionEvent) => {
    const norm = normalizeUnknownError(ev.reason);
    reportClientError({
      kind: "unhandledrejection",
      message: norm.message,
      stack: norm.stack,
    });
  });

  window.addEventListener("vite:preloadError", (ev: Event) => {
    const payload = (ev as Event & { payload?: unknown }).payload;
    const norm = normalizeUnknownError(payload ?? "Failed to preload dynamic module");
    reportClientError({
      kind: "error",
      message: `vite:preloadError: ${norm.message}`,
      stack: norm.stack,
    });
    if (tryRecoverFromPreloadError()) {
      ev.preventDefault();
    }
  });
}

/** Test-only helper to reset dedupe & counter state. */
export function resetClientErrorForTest(): void {
  installed = false;
  sessionReportCount = 0;
  recentFingerprints.clear();
}
