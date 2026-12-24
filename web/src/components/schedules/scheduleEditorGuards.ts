export interface SerialSaveQueue<T> {
  enqueue: (item: T) => void;
  reset: () => void;
  isBusy: () => boolean;
}

/**
 * Serializes PATCH writes per task ID. While an in-flight write is active,
 * newer snapshots coalesce into a single pending slot and flush strictly
 * after the current write settles, preventing out-of-order server overwrites.
 */
export function createSerialSaveQueue<T>(params: {
  write: (item: T) => Promise<void>;
  onStart?: (item: T) => void;
  onSettled?: (item: T, ok: boolean, error: unknown, hasMore: boolean) => void;
}): SerialSaveQueue<T> {
  let inFlight = false;
  let hasPending = false;
  let pendingItem: T | undefined;
  let generation = 0;

  const flush = () => {
    if (inFlight || !hasPending) return;
    const item = pendingItem as T;
    hasPending = false;
    pendingItem = undefined;
    inFlight = true;
    const gen = generation;
    params.onStart?.(item);
    void (async () => {
      let ok = true;
      let err: unknown;
      try {
        await params.write(item);
      } catch (e) {
        ok = false;
        err = e;
      } finally {
        inFlight = false;
        if (gen === generation) {
          const more = hasPending;
          params.onSettled?.(item, ok, err, more);
          if (more) flush();
        }
      }
    })();
  };

  return {
    enqueue(item: T) {
      pendingItem = item;
      hasPending = true;
      flush();
    },
    reset() {
      generation += 1;
      hasPending = false;
      pendingItem = undefined;
      inFlight = false;
    },
    isBusy() {
      return inFlight || hasPending;
    },
  };
}

export interface TimeGateState {
  error: string;
  pending: boolean;
}

export function canCommitTimeForTask(originId: string, activeId: string): boolean {
  return Boolean(originId) && originId === activeId;
}

export function resolveCreateTimeBlock(state: TimeGateState): "ok" | "error" | "pending" {
  if (state.error) return "error";
  if (state.pending) return "pending";
  return "ok";
}

export function shouldShowSavedFeedback(state: TimeGateState): boolean {
  return !state.error && !state.pending;
}

/**
 * Resolves whether an external prop update should sync into a local text buffer.
 * Never overwrites the user's in-progress typing when the prop itself did not change.
 */
export function resolvePropSyncValue(
  prevProp: string,
  nextProp: string,
  currentInput: string,
  hasLocalError: boolean,
): string {
  if (prevProp === nextProp) return currentInput;
  return hasLocalError ? currentInput : nextProp;
}

/**
 * Computes the next saveState after a PATCH settles successfully.
 * When time editing is invalid or pending, returns "idle" instead of stalling
 * at "saving" or flashing a misleading "saved" pill.
 */
export function resolveSaveStateAfterPatch(state: TimeGateState): "saved" | "idle" {
  return shouldShowSavedFeedback(state) ? "saved" : "idle";
}

export function shouldClearTimeSaveError(
  gate: TimeGateState,
  errorFromTimeGate: boolean,
): boolean {
  return errorFromTimeGate && !gate.error && !gate.pending;
}
