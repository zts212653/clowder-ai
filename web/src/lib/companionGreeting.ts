import type { CompanionDraftGreeting } from "./api/systemTypes.ts";

const MAX_TIMER_SLICE_MS = 24 * 60 * 60 * 1000;

/**
 * Returns the custom draft greeting only when its text is non-empty and its
 * optional expiresAt timestamp is strictly in the future relative to nowMs.
 */
export function resolveActiveDraftGreeting(
  greeting: CompanionDraftGreeting | null | undefined,
  nowMs = Date.now(),
): CompanionDraftGreeting | null {
  if (!greeting) return null;
  const text = greeting.text?.trim();
  if (!text) return null;
  if (greeting.expiresAt) {
    const expMs = Date.parse(greeting.expiresAt);
    if (!Number.isNaN(expMs) && expMs <= nowMs) {
      return null;
    }
  }
  return greeting;
}

/**
 * Computes milliseconds until the greeting expires (clamped for safe setTimeout
 * scheduling). Returns null when no future valid expiresAt is set.
 */
export function msUntilGreetingExpiry(
  greeting: CompanionDraftGreeting | null | undefined,
  nowMs = Date.now(),
): number | null {
  if (!greeting?.expiresAt) return null;
  const expMs = Date.parse(greeting.expiresAt);
  if (Number.isNaN(expMs)) return null;
  const remaining = expMs - nowMs;
  if (remaining <= 0) return 0;
  return Math.min(remaining, MAX_TIMER_SLICE_MS);
}
