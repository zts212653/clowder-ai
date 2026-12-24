export interface EditorSnapshot {
  text: string;
  start: number;
  end: number;
}

export type EditorHistoryEditKind = "insert" | "delete" | "discrete";

export interface EditorHistoryState {
  undoStack: EditorSnapshot[];
  redoStack: EditorSnapshot[];
  lastEditKind: EditorHistoryEditKind | null;
  lastEditAt: number;
  lastAfterCaret: number | null;
}

export const MAX_EDITOR_HISTORY_ENTRIES = 100;
export const EDITOR_HISTORY_COALESCE_MS = 800;

export function createEditorHistory(): EditorHistoryState {
  return {
    undoStack: [],
    redoStack: [],
    lastEditKind: null,
    lastEditAt: 0,
    lastAfterCaret: null,
  };
}

export function clampEditorSnapshot(snapshot: EditorSnapshot): EditorSnapshot {
  const len = snapshot.text.length;
  const start = Math.max(0, Math.min(snapshot.start, len));
  const end = Math.max(start, Math.min(snapshot.end, len));
  return { text: snapshot.text, start, end };
}

function pushBounded(
  stack: readonly EditorSnapshot[],
  entry: EditorSnapshot,
  maxEntries: number,
): EditorSnapshot[] {
  const next = [...stack, entry];
  return next.length > maxEntries ? next.slice(next.length - maxEntries) : next;
}

/**
 * Classifies a native contentEditable input mutation so rapid contiguous single-character
 * typing or deletion coalesces into one undo step, while pastes, selection replacements,
 * newlines, IME phrase commits, and word deletions remain discrete undo steps.
 */
export function classifyInputEdit(
  before: EditorSnapshot,
  after: EditorSnapshot,
): EditorHistoryEditKind {
  const b = clampEditorSnapshot(before);
  const a = clampEditorSnapshot(after);
  if (b.text === a.text || b.start !== b.end || a.start !== a.end) {
    return "discrete";
  }
  const delta = a.text.length - b.text.length;
  if (
    delta === 1 &&
    a.start === b.start + 1 &&
    b.text.slice(0, b.start) === a.text.slice(0, b.start) &&
    b.text.slice(b.start) === a.text.slice(a.start)
  ) {
    return a.text[b.start] === "\n" ? "discrete" : "insert";
  }
  if (
    delta === -1 &&
    (a.start === b.start - 1 || a.start === b.start) &&
    b.text.slice(0, a.start) === a.text.slice(0, a.start) &&
    b.text.slice(a.start + 1) === a.text.slice(a.start)
  ) {
    return b.text[a.start] === "\n" ? "discrete" : "delete";
  }
  return "discrete";
}

export function recordHistoryEdit(
  state: EditorHistoryState,
  before: EditorSnapshot,
  after: EditorSnapshot,
  kind: EditorHistoryEditKind,
  now: number,
  maxEntries: number = MAX_EDITOR_HISTORY_ENTRIES,
  coalesceWindowMs: number = EDITOR_HISTORY_COALESCE_MS,
): EditorHistoryState {
  const b = clampEditorSnapshot(before);
  const a = clampEditorSnapshot(after);
  if (b.text === a.text) return state;

  const canCoalesce =
    kind !== "discrete" &&
    state.undoStack.length > 0 &&
    state.lastEditKind === kind &&
    state.lastAfterCaret !== null &&
    b.start === b.end &&
    b.start === state.lastAfterCaret &&
    now - state.lastEditAt <= coalesceWindowMs;

  const undoStack = canCoalesce
    ? state.undoStack
    : pushBounded(state.undoStack, b, maxEntries);

  return {
    undoStack,
    redoStack: [],
    lastEditKind: kind,
    lastEditAt: now,
    lastAfterCaret: a.start === a.end ? a.start : null,
  };
}

export function applyHistoryUndo(
  state: EditorHistoryState,
  current: EditorSnapshot,
  maxEntries: number = MAX_EDITOR_HISTORY_ENTRIES,
): { nextState: EditorHistoryState; snapshot: EditorSnapshot } | null {
  if (state.undoStack.length === 0) return null;
  const snapshot = state.undoStack[state.undoStack.length - 1];
  const undoStack = state.undoStack.slice(0, -1);
  const redoStack = pushBounded(state.redoStack, clampEditorSnapshot(current), maxEntries);
  return {
    snapshot,
    nextState: {
      undoStack,
      redoStack,
      lastEditKind: null,
      lastEditAt: 0,
      lastAfterCaret: null,
    },
  };
}

export function applyHistoryRedo(
  state: EditorHistoryState,
  current: EditorSnapshot,
  maxEntries: number = MAX_EDITOR_HISTORY_ENTRIES,
): { nextState: EditorHistoryState; snapshot: EditorSnapshot } | null {
  if (state.redoStack.length === 0) return null;
  const snapshot = state.redoStack[state.redoStack.length - 1];
  const redoStack = state.redoStack.slice(0, -1);
  const undoStack = pushBounded(state.undoStack, clampEditorSnapshot(current), maxEntries);
  return {
    snapshot,
    nextState: {
      undoStack,
      redoStack,
      lastEditKind: null,
      lastEditAt: 0,
      lastAfterCaret: null,
    },
  };
}

export function matchHistoryShortcut(e: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): "undo" | "redo" | null {
  if (e.altKey || e.ctrlKey === e.metaKey) return null;
  const lowerKey = e.key.toLowerCase();
  if (lowerKey === "z") {
    return e.shiftKey ? "redo" : "undo";
  }
  if (lowerKey === "y" && e.ctrlKey && !e.shiftKey) {
    return "redo";
  }
  return null;
}
