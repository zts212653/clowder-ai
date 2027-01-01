import type { ActiveAgentState, Message } from "./api.ts";

/** Minimum elapsed duration before displaying the live counter, avoiding flicker on fast steps. */
export const LIVE_ELAPSED_THRESHOLD_MS = 3000;

function parseIsoMs(raw?: string): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Resolves the authoritative start timestamp (epoch ms) for a streaming agent turn.
 * Prefers message.createdAt so live elapsed aligns seamlessly with buildMessageTimeline's
 * completed elapsedMs anchor, falling back to engine runtime startedAt.
 */
export function resolveAgentStartMs(
  state?: ActiveAgentState | null,
  message?: Pick<Message, "createdAt"> | null,
): number | null {
  return parseIsoMs(message?.createdAt) ?? parseIsoMs(state?.startedAt);
}

/**
 * Start timestamp for a live step's own counter. The message header already counts from the
 * turn start, so the first step (same start, same number) returns null instead of repeating it.
 */
export function resolveStepStartMs(
  stepStartMs: number | undefined,
  turnStartMs: number | null | undefined,
): number | null {
  if (stepStartMs === undefined) return null;
  return turnStartMs == null || stepStartMs > turnStartMs ? stepStartMs : null;
}

/**
 * Formats live wall-clock elapsed time in whole seconds (e.g. "3s", "1m14s", "1h5m"),
 * returning "" before thresholdMs or when startMs is invalid/in the future.
 */
export function formatLiveElapsed(
  startMs: number | null | undefined,
  nowMs: number,
  thresholdMs: number = LIVE_ELAPSED_THRESHOLD_MS,
): string {
  if (startMs == null || !Number.isFinite(startMs) || !Number.isFinite(nowMs)) return "";
  const elapsed = nowMs - startMs;
  if (elapsed < thresholdMs) return "";
  const totalSec = Math.floor(elapsed / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  if (totalSec >= 3600) {
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    return m > 0 ? `${h}h${m}m` : `${h}h`;
  }
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}m${s}s`;
}

type SettledFields = Pick<Message, "status" | "createdAt" | "updatedAt" | "usage">;

/** When a message was done: its completion time if that is known and real, else when it was created. */
export function resolveSettledAt(message: SettledFields): string {
  // A restart marks leftovers interrupted at boot, long after work stopped. Only turns that
  // wound down on their own carry usage.durationMs.
  const unreliable =
    message.status === "streaming" || (message.status === "interrupted" && !message.usage?.durationMs);
  const end = parseIsoMs(message.updatedAt);
  const ran = !unreliable && end !== null && end > (parseIsoMs(message.createdAt) ?? Infinity);
  return ran ? message.updatedAt! : message.createdAt;
}

/**
 * Final wall-clock time of a settled turn, measured from the same createdAt anchor as the live
 * counter. "" under 1s, which also covers rows written in one go with no run behind them.
 */
export function formatSettledElapsed(message: SettledFields): string {
  return formatLiveElapsed(parseIsoMs(message.createdAt), Date.parse(resolveSettledAt(message)), 1000);
}

interface ElapsedTickerOptions {
  clock?: Pick<Window, "setInterval" | "clearInterval">;
  document?: Pick<Document, "hidden" | "addEventListener" | "removeEventListener">;
  now?: () => number;
}

type ElapsedListener = (nowMs: number) => void;

/**
 * Creates a single shared 1s wall-clock ticker that starts only while subscribers exist
 * and pauses automatically when the tab is hidden.
 */
export function createElapsedTicker(opts: ElapsedTickerOptions = {}) {
  const clock = opts.clock ?? window;
  const doc = opts.document ?? document;
  const now = opts.now ?? Date.now;
  const listeners = new Set<ElapsedListener>();
  let timer: number | undefined;

  function emit() {
    const ts = now();
    listeners.forEach((fn) => fn(ts));
  }

  function sync() {
    if (!listeners.size || doc.hidden) {
      if (timer !== undefined) {
        clock.clearInterval(timer);
        timer = undefined;
      }
      return;
    }
    if (timer === undefined) {
      emit();
      timer = clock.setInterval(emit, 1000);
    }
  }

  return (listener: ElapsedListener) => {
    listeners.add(listener);
    if (listeners.size === 1) {
      doc.addEventListener("visibilitychange", sync);
      sync();
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size > 0) return;
      sync();
      doc.removeEventListener("visibilitychange", sync);
    };
  };
}

let subscribe: ReturnType<typeof createElapsedTicker> | undefined;

export function subscribeElapsedTick(listener: ElapsedListener): () => void {
  subscribe ??= createElapsedTicker();
  return subscribe(listener);
}
