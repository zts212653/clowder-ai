export type ReplyFoldMode = "first-only" | "expanded";
export type StorageLike = Pick<Storage, "getItem" | "setItem">;

export const REPLY_FOLD_MODE_STORAGE_KEY = "clowder-reply-fold-mode";
export const DEFAULT_REPLY_FOLD_MODE: ReplyFoldMode = "first-only";
export const MAX_SESSION_FOLD_OVERRIDES = 500;

const sessionFoldOverrides = new Map<string, boolean>();

function getDefaultStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readReplyFoldMode(
  storage: StorageLike | null = getDefaultStorage(),
): ReplyFoldMode {
  if (!storage) return DEFAULT_REPLY_FOLD_MODE;
  try {
    const raw = storage.getItem(REPLY_FOLD_MODE_STORAGE_KEY);
    if (raw === "expanded" || raw === "first-only") {
      return raw;
    }
    return DEFAULT_REPLY_FOLD_MODE;
  } catch {
    return DEFAULT_REPLY_FOLD_MODE;
  }
}

export function writeReplyFoldMode(
  mode: ReplyFoldMode,
  storage: StorageLike | null = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(REPLY_FOLD_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage quota/privacy errors.
  }
}

export function getSessionFoldOverride(key: string): boolean | undefined {
  if (!sessionFoldOverrides.has(key)) return undefined;
  const val = sessionFoldOverrides.get(key)!;
  sessionFoldOverrides.delete(key);
  sessionFoldOverrides.set(key, val);
  return val;
}

export function setSessionFoldOverride(key: string, expanded: boolean): void {
  if (sessionFoldOverrides.has(key)) {
    sessionFoldOverrides.delete(key);
  }
  sessionFoldOverrides.set(key, expanded);
  while (sessionFoldOverrides.size > MAX_SESSION_FOLD_OVERRIDES) {
    const oldestKey = sessionFoldOverrides.keys().next().value;
    if (oldestKey === undefined) break;
    sessionFoldOverrides.delete(oldestKey);
  }
}

export function clearSessionFoldOverrides(): void {
  sessionFoldOverrides.clear();
}

export function resetSessionFoldOverridesForTest(): void {
  clearSessionFoldOverrides();
}

export function isFirstUnreadView(opts: {
  hadUnreadOnEntry: boolean;
  entryLastReadSeq: number;
  messageSeq: number;
  hasInteractiveCard: boolean;
}): boolean {
  if (!opts.hadUnreadOnEntry || opts.hasInteractiveCard) return false;
  return opts.messageSeq > opts.entryLastReadSeq;
}

export function isSettled(status: "streaming" | "complete" | "error" | "interrupted") {
  return status !== "streaming";
}

export const FOLD_HEIGHT = 240;

export function messageFold(
  height: number,
  settled: boolean,
  override?: boolean,
  mode: ReplyFoldMode = DEFAULT_REPLY_FOLD_MODE,
  remainingBlocks: number | null = null,
) {
  if (!settled || (remainingBlocks === null ? height <= 340 : remainingBlocks === 0)) return "plain";
  return (override ?? mode === "expanded") ? "expanded" : "collapsed";
}
