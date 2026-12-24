import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type MutableRefObject,
  type RefObject,
} from "react";
import {
  applyHistoryRedo,
  applyHistoryUndo,
  createEditorHistory,
  recordHistoryEdit,
  type EditorHistoryEditKind,
  type EditorHistoryState,
  type EditorSnapshot,
} from "../../lib/editorHistory";
import { getTextOffsetsFromSelection } from "../../lib/richEditorDom";

interface PendingSelectionLike {
  start: number;
  end: number;
  focus: boolean;
}

export interface RichEditorHistoryOps {
  recordEdit: (
    before: EditorSnapshot,
    after: EditorSnapshot,
    kind: EditorHistoryEditKind,
  ) => void;
  markValueSynced: (nextText: string) => void;
  beginComposition: (snapshot: EditorSnapshot) => void;
  finishComposition: (after: EditorSnapshot) => void;
  undo: () => boolean;
  redo: () => boolean;
  clearHistory: () => void;
}

export function useRichEditorHistory({
  historyKey,
  value,
  editorRef,
  valueRef,
  composingRef,
  pendingSelectionRef,
  lastSelectionRef,
  readLiveSelection,
  onChange,
  onSelectionChange,
}: {
  historyKey?: string;
  value: string;
  editorRef: RefObject<HTMLDivElement | null>;
  valueRef: MutableRefObject<string>;
  composingRef: MutableRefObject<boolean>;
  pendingSelectionRef: MutableRefObject<PendingSelectionLike | null>;
  lastSelectionRef: MutableRefObject<{ start: number; end: number }>;
  readLiveSelection: () => { start: number; end: number };
  onChange: (nextText: string) => void;
  onSelectionChange: (sel: { start: number; end: number }) => void;
}): RichEditorHistoryOps {
  const historyRef = useRef<EditorHistoryState>(createEditorHistory());
  const historyKeyRef = useRef<string | undefined>(historyKey);
  const lastTrackedValueRef = useRef<string>(value);
  const pendingResetRef = useRef(false);
  const compositionStartRef = useRef<EditorSnapshot | null>(null);

  useLayoutEffect(() => {
    if (historyKey !== historyKeyRef.current) {
      historyKeyRef.current = historyKey;
      historyRef.current = createEditorHistory();
      pendingResetRef.current = false;
      compositionStartRef.current = null;
      lastTrackedValueRef.current = value;
      lastSelectionRef.current = { start: value.length, end: value.length };
      return;
    }
    if (pendingResetRef.current) {
      pendingResetRef.current = false;
      historyRef.current = createEditorHistory();
      compositionStartRef.current = null;
      lastTrackedValueRef.current = value;
      return;
    }
    if (value !== lastTrackedValueRef.current) {
      const prevSel = lastSelectionRef.current;
      const pending = pendingSelectionRef.current;
      const afterStart = pending ? pending.start : value.length;
      const afterEnd = pending ? pending.end : value.length;
      historyRef.current = recordHistoryEdit(
        historyRef.current,
        { text: lastTrackedValueRef.current, start: prevSel.start, end: prevSel.end },
        { text: value, start: afterStart, end: afterEnd },
        "discrete",
        Date.now(),
      );
      lastTrackedValueRef.current = value;
    }
  }, [historyKey, value, lastSelectionRef, pendingSelectionRef]);

  const recordEdit = useCallback(
    (before: EditorSnapshot, after: EditorSnapshot, kind: EditorHistoryEditKind) => {
      pendingResetRef.current = false;
      historyRef.current = recordHistoryEdit(historyRef.current, before, after, kind, Date.now());
      lastTrackedValueRef.current = after.text;
    },
    [],
  );

  const markValueSynced = useCallback((nextText: string) => {
    pendingResetRef.current = false;
    lastTrackedValueRef.current = nextText;
  }, []);

  const beginComposition = useCallback((snapshot: EditorSnapshot) => {
    pendingResetRef.current = false;
    compositionStartRef.current = snapshot;
  }, []);

  const finishComposition = useCallback((after: EditorSnapshot) => {
    pendingResetRef.current = false;
    const before = compositionStartRef.current ?? {
      text: lastTrackedValueRef.current,
      start: lastSelectionRef.current.start,
      end: lastSelectionRef.current.end,
    };
    compositionStartRef.current = null;
    if (after.text !== before.text) {
      historyRef.current = recordHistoryEdit(historyRef.current, before, after, "discrete", Date.now());
    }
    lastTrackedValueRef.current = after.text;
  }, [lastSelectionRef]);

  const applySnapshot = useCallback(
    (snapshot: EditorSnapshot) => {
      pendingResetRef.current = false;
      lastTrackedValueRef.current = snapshot.text;
      pendingSelectionRef.current = { start: snapshot.start, end: snapshot.end, focus: true };
      lastSelectionRef.current = { start: snapshot.start, end: snapshot.end };
      onChange(snapshot.text);
      onSelectionChange({ start: snapshot.start, end: snapshot.end });
    },
    [pendingSelectionRef, lastSelectionRef, onChange, onSelectionChange],
  );

  const undo = useCallback((): boolean => {
    const sel = readLiveSelection();
    const res = applyHistoryUndo(historyRef.current, {
      text: valueRef.current,
      start: sel.start,
      end: sel.end,
    });
    if (!res) return false;
    historyRef.current = res.nextState;
    applySnapshot(res.snapshot);
    return true;
  }, [readLiveSelection, valueRef, applySnapshot]);

  const redo = useCallback((): boolean => {
    const sel = readLiveSelection();
    const res = applyHistoryRedo(historyRef.current, {
      text: valueRef.current,
      start: sel.start,
      end: sel.end,
    });
    if (!res) return false;
    historyRef.current = res.nextState;
    applySnapshot(res.snapshot);
    return true;
  }, [readLiveSelection, valueRef, applySnapshot]);

  const clearHistory = useCallback(() => {
    historyRef.current = createEditorHistory();
    compositionStartRef.current = null;
    pendingResetRef.current = valueRef.current !== "";
  }, [valueRef]);

  useEffect(() => {
    const root = editorRef.current;
    if (!root) return;
    const onNativeBeforeInput = (event: Event) => {
      const inputEvent = event as InputEvent;
      if (inputEvent.inputType === "historyUndo") {
        event.preventDefault();
        undo();
        return;
      }
      if (inputEvent.inputType === "historyRedo") {
        event.preventDefault();
        redo();
        return;
      }
      if (!composingRef.current) {
        const offsets = getTextOffsetsFromSelection(root);
        if (offsets) lastSelectionRef.current = offsets;
      }
    };
    root.addEventListener("beforeinput", onNativeBeforeInput);
    return () => root.removeEventListener("beforeinput", onNativeBeforeInput);
  }, [editorRef, composingRef, lastSelectionRef, undo, redo]);

  return useMemo(
    () => ({
      recordEdit,
      markValueSynced,
      beginComposition,
      finishComposition,
      undo,
      redo,
      clearHistory,
    }),
    [recordEdit, markValueSynced, beginComposition, finishComposition, undo, redo, clearHistory],
  );
}
