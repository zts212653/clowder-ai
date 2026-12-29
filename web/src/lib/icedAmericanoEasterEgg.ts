export const ICED_AMERICANO_UNLOCK_KEY = "clowder.easterEgg.icedAmericano.v1";

export const COFFEE_EMOTE_TAPS = 3;
export const COFFEE_EMOTE_WINDOW_MS = 1600;
export const VERSION_ROW_TAPS = 5;
export const VERSION_ROW_WINDOW_MS = 2200;
export const KEHAO_PR_NUMBERS = [2699, 2700, 2709, 2711, 2724, 2731, 2739, 2906] as const;

export interface BarcodeBar {
  readonly x: number;
  readonly width: number;
}

const I2OF5_PATTERNS = [
  "00110",
  "10001",
  "01001",
  "11000",
  "00101",
  "10100",
  "01100",
  "00011",
  "10010",
  "01010",
] as const;

/**
 * Encodes Kehao's 8 merged PR numbers into an Interleaved 2 of 5 barcode strip.
 */
export function buildPrBarcode(prs: readonly number[]): {
  bars: readonly BarcodeBar[];
  totalWidth: number;
} {
  const digits = prs.map((n) => String(n)).join("");
  let runs = "0000";
  for (let i = 0; i + 1 < digits.length; i += 2) {
    const a = I2OF5_PATTERNS[Number(digits[i])];
    const b = I2OF5_PATTERNS[Number(digits[i + 1])];
    if (!a || !b) continue;
    for (let j = 0; j < 5; j += 1) {
      runs += a[j] + b[j];
    }
  }
  runs += "100";

  let x = 0;
  const bars: BarcodeBar[] = [];
  for (let i = 0; i < runs.length; i += 1) {
    const w = runs[i] === "1" ? 3 : 1;
    if (i % 2 === 0) {
      bars.push({ x, width: w });
    }
    x += w;
  }
  return { bars, totalWidth: Math.max(x, 1) };
}

export interface TapStreakOptions {
  target: number;
  windowMs: number;
  now?: () => number;
}

export interface TapStreakResult {
  count: number;
  triggered: boolean;
}

export interface TapStreakCounter {
  tap: () => TapStreakResult;
  reset: () => void;
}

/**
 * Counts consecutive taps within a sliding time window and fires once the target is reached.
 */
export function createTapStreak({
  target,
  windowMs,
  now = () => Date.now(),
}: TapStreakOptions): TapStreakCounter {
  let count = 0;
  let lastTapAt = 0;

  return {
    tap() {
      const ts = now();
      if (count > 0 && ts - lastTapAt > windowMs) {
        count = 0;
      }
      lastTapAt = ts;
      count += 1;
      if (count >= target) {
        count = 0;
        lastTapAt = 0;
        return { count: target, triggered: true };
      }
      return { count, triggered: false };
    },
    reset() {
      count = 0;
      lastTapAt = 0;
    },
  };
}

export interface IcedAmericanoState {
  open: boolean;
  session: number;
}

let unlockedCache: boolean | null = null;
const unlockListeners = new Set<() => void>();

let modalState: IcedAmericanoState = { open: false, session: 0 };
const modalListeners = new Set<() => void>();
let primedAudioCtx: AudioContext | null = null;

/**
 * Warms up a Web Audio context synchronously inside the user tap gesture before
 * the lazy-loaded easter egg chunk finishes downloading (needed on WKWebView / Safari).
 */
export function primeEasterEggAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  try {
    if (!primedAudioCtx || primedAudioCtx.state === "closed") {
      primedAudioCtx = new AudioCtx();
    }
    if (primedAudioCtx.state === "suspended") {
      void primedAudioCtx.resume().catch(() => {});
    }
    return primedAudioCtx;
  } catch {
    return null;
  }
}

export function getEasterEggAudioContext(): AudioContext | null {
  return primedAudioCtx && primedAudioCtx.state !== "closed" ? primedAudioCtx : null;
}

export function releaseEasterEggAudioContext(): void {
  const ctx = primedAudioCtx;
  primedAudioCtx = null;
  if (ctx && ctx.state !== "closed") {
    void ctx.close().catch(() => {});
  }
}

function readUnlockedFromStorage(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(ICED_AMERICANO_UNLOCK_KEY) === "1";
  } catch {
    return false;
  }
}

export function isIcedAmericanoUnlocked(): boolean {
  if (unlockedCache === null) {
    unlockedCache = readUnlockedFromStorage();
  }
  return unlockedCache;
}

/**
 * Persists unlock state for the secret `[冰美式]` emote.
 * Returns true only on the first transition from locked -> unlocked.
 */
export function unlockIcedAmericano(): boolean {
  const already = isIcedAmericanoUnlocked();
  if (already) return false;
  unlockedCache = true;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(ICED_AMERICANO_UNLOCK_KEY, "1");
    } catch {
      // ignore storage quota / private mode errors
    }
  }
  for (const listener of unlockListeners) listener();
  return true;
}

export function subscribeIcedAmericanoUnlocked(listener: () => void): () => void {
  unlockListeners.add(listener);
  return () => {
    unlockListeners.delete(listener);
  };
}

export function getIcedAmericanoState(): IcedAmericanoState {
  return modalState;
}

export function openIcedAmericanoEasterEgg(): void {
  primeEasterEggAudioContext();
  modalState = { open: true, session: modalState.session + 1 };
  for (const listener of modalListeners) listener();
}

export function closeIcedAmericanoEasterEgg(): void {
  releaseEasterEggAudioContext();
  if (!modalState.open) return;
  modalState = { ...modalState, open: false };
  for (const listener of modalListeners) listener();
}

export function subscribeIcedAmericanoState(listener: () => void): () => void {
  modalListeners.add(listener);
  return () => {
    modalListeners.delete(listener);
  };
}

/**
 * Resets module state for deterministic unit tests.
 */
export function resetIcedAmericanoStateForTest(): void {
  unlockedCache = null;
  modalState = { open: false, session: 0 };
}
