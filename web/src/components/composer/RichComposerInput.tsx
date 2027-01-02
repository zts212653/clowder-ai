import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type Dispatch,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import type { Agent, CatCafePreset, Work } from "../../lib/api";
import { composerUrlRanges, tokenizeComposerHighlights } from "../../lib/composerHighlight";
import {
  buildStandardEditMenuEntries,
  openContextMenuFromEvent,
  readClipboardPayload,
} from "../../lib/contextMenu";
import { useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import { writeTextToClipboard } from "../../lib/messageCopy";
import { toast } from "../../lib/toast";
import {
  classifyInputEdit,
  matchHistoryShortcut,
} from "../../lib/editorHistory";
import {
  domChipsMatch,
  findAdjacentChipRangeForDelete,
  findDomPointForOffset,
  focusEditorAtCaretOrEnd,
  getTextOffsetsFromSelection,
  serializeEditorDom,
  setSelectionFromTextOffsets,
} from "../../lib/richEditorDom";
import {
  buildRichEditorFragment,
  refreshPillHostsMetadata,
  renderPillInner,
  type PillHost,
} from "./RichComposerPills";
import { useRichEditorHistory, type RichEditorHistoryOps } from "./useRichEditorHistory";

export interface RichComposerHandle {
  focus: () => void;
  blur: () => void;
  readonly value: string;
  getSelection: () => { start: number; end: number };
  setSelectionRange: (start: number, end: number, options?: { focus?: boolean }) => void;
  insertTextAtSelection: (text: string, range?: { start: number; end: number }) => void;
  clearHistory: () => void;
}

interface PendingSelection {
  start: number;
  end: number;
  focus: boolean;
}

interface RichEditorDomSyncArgs {
  editorRef: RefObject<HTMLDivElement | null>;
  urlHighlight: string;
  historyKey?: string;
  value: string;
  agents: Agent[];
  presets: CatCafePreset[];
  works: readonly Work[];
  topicTitles?: ReadonlyMap<string, string>;
  loopTitles?: ReadonlyMap<string, string>;
  caretTick: number;
  resolvedLocale: string;
  composingRef: MutableRefObject<boolean>;
  focusedRef: MutableRefObject<boolean>;
  pendingSelectionRef: MutableRefObject<PendingSelection | null>;
  lastSelectionRef: MutableRefObject<{ start: number; end: number }>;
  setPillHosts: Dispatch<SetStateAction<PillHost[]>>;
  onSelectionChange: (sel: { start: number; end: number }) => void;
}

function useRichEditorChipsSync(args: Omit<RichEditorDomSyncArgs, "urlHighlight">) {
  const {
    editorRef, historyKey, value, agents, presets, works, topicTitles, loopTitles,
    caretTick, resolvedLocale, composingRef, focusedRef, pendingSelectionRef,
    lastSelectionRef, setPillHosts, onSelectionChange,
  } = args;
  const shownKeyRef = useRef(historyKey);

  useLayoutEffect(() => {
    const root = editorRef.current;
    if (!root || composingRef.current) return;

    const pending = pendingSelectionRef.current;
    const end = value.length;
    const domSel = getTextOffsetsFromSelection(root);
    // The DOM still shows the previous text here; offsets into it mean nothing once it is replaced.
    const textReplaced = serializeEditorDom(root) !== value;
    // Setting a selection also moves focus here. Only switching topics may do that, and only when
    // the caret was in the composer and the keyboard is not busy elsewhere (arrowing the sidebar).
    const topicSwitched = shownKeyRef.current !== historyKey;
    shownKeyRef.current = historyKey;
    const keepCaret = focusedRef.current ||
      (topicSwitched && domSel !== null && !document.activeElement?.matches(":focus-visible"));
    const restoreTarget = pending ?? (
      !keepCaret ? null
        : textReplaced ? { start: end, end, focus: false }
          : { ...(domSel ?? lastSelectionRef.current), focus: false }
    );
    const activeCaret =
      restoreTarget && restoreTarget.start === restoreTarget.end ? restoreTarget.start : undefined;

    const segments = tokenizeComposerHighlights(
      value, agents, presets, activeCaret, works, topicTitles, loopTitles,
    );
    const chipSegments = segments.filter((s) => s.isChip);
    const expectedTokens = chipSegments.map((s) => s.text);

    if (!textReplaced && domChipsMatch(root, expectedTokens, value)) {
      setPillHosts((prev) => refreshPillHostsMetadata(prev, chipSegments));
      if (pending) {
        pendingSelectionRef.current = null;
        if (pending.focus) root.focus();
        setSelectionFromTextOffsets(root, pending.start, pending.end);
        lastSelectionRef.current = { start: pending.start, end: pending.end };
        onSelectionChange({ start: pending.start, end: pending.end });
      }
      return;
    }

    const { frag, nextHosts } = buildRichEditorFragment(segments, value);
    root.replaceChildren(frag);
    setPillHosts(nextHosts);

    pendingSelectionRef.current = null;
    if (restoreTarget) {
      if (restoreTarget.focus) root.focus();
      setSelectionFromTextOffsets(root, restoreTarget.start, restoreTarget.end);
      lastSelectionRef.current = { start: restoreTarget.start, end: restoreTarget.end };
      onSelectionChange(lastSelectionRef.current);
    } else if (domSel) {
      // Rebuilding collapses a leftover selection to the start, where later typing would land.
      window.getSelection()?.removeAllRanges();
    }
  }, [
    historyKey, value, agents, presets, works, topicTitles, loopTitles, caretTick,
    onSelectionChange, resolvedLocale, editorRef, composingRef, focusedRef,
    pendingSelectionRef, lastSelectionRef, setPillHosts,
  ]);
}

function useRichEditorUrlHighlight(args: RichEditorDomSyncArgs) {
  const {
    editorRef, urlHighlight, value, agents, presets, works, topicTitles, loopTitles,
    caretTick, onSelectionChange, resolvedLocale, composingRef,
  } = args;

  useLayoutEffect(() => {
    const root = editorRef.current;
    const registry = globalThis.CSS?.highlights;
    if (!root || composingRef.current || !registry || typeof Highlight === "undefined") return;
    const highlight = new Highlight();
    for (const { start, end } of composerUrlRanges(value)) {
      const from = findDomPointForOffset(root, start);
      const to = findDomPointForOffset(root, end);
      const range = document.createRange();
      range.setStart(from.container, from.offset);
      range.setEnd(to.container, to.offset);
      highlight.add(range);
    }
    if (highlight.size) registry.set(urlHighlight, highlight);
    return () => {
      registry.delete(urlHighlight);
    };
  }, [
    urlHighlight, value, agents, presets, works, topicTitles, loopTitles,
    caretTick, onSelectionChange, resolvedLocale, editorRef, composingRef,
  ]);
}

function useRichEditorDomSync(args: RichEditorDomSyncArgs) {
  useRichEditorChipsSync(args);
  useRichEditorUrlHighlight(args);
}

function useRichEditorImperativeHandle(
  ref: React.ForwardedRef<RichComposerHandle>,
  {
    editorRef,
    valueRef,
    focusedRef,
    pendingSelectionRef,
    lastSelectionRef,
    readLiveSelection,
    syncSelectionNow,
    replaceTextRange,
    clearHistory,
    onSelectionChange,
    bumpCaretTick,
  }: {
    editorRef: RefObject<HTMLDivElement | null>;
    valueRef: MutableRefObject<string>;
    focusedRef: MutableRefObject<boolean>;
    pendingSelectionRef: MutableRefObject<PendingSelection | null>;
    lastSelectionRef: MutableRefObject<{ start: number; end: number }>;
    readLiveSelection: () => { start: number; end: number };
    syncSelectionNow: () => void;
    replaceTextRange: (start: number, end: number, insertText: string) => void;
    clearHistory: () => void;
    onSelectionChange: (sel: { start: number; end: number }) => void;
    bumpCaretTick: () => void;
  },
) {
  useImperativeHandle(
    ref,
    () => ({
      focus: () => {
        const el = editorRef.current;
        if (!el) return;
        focusEditorAtCaretOrEnd(el, valueRef.current);
        focusedRef.current = true;
        syncSelectionNow();
      },
      blur: () => editorRef.current?.blur(),
      get value() {
        return valueRef.current;
      },
      getSelection: () => readLiveSelection(),
      setSelectionRange: (start: number, end: number, options?: { focus?: boolean }) => {
        const shouldFocus = options?.focus ?? true;
        const clampedStart = Math.max(0, Math.min(start, valueRef.current.length));
        const clampedEnd = Math.max(clampedStart, Math.min(end, valueRef.current.length));
        pendingSelectionRef.current = { start: clampedStart, end: clampedEnd, focus: shouldFocus };
        lastSelectionRef.current = { start: clampedStart, end: clampedEnd };
        const root = editorRef.current;
        if (root && serializeEditorDom(root) === valueRef.current) {
          if (shouldFocus) root.focus();
          setSelectionFromTextOffsets(root, clampedStart, clampedEnd);
          pendingSelectionRef.current = null;
          onSelectionChange({ start: clampedStart, end: clampedEnd });
          bumpCaretTick();
        }
      },
      insertTextAtSelection: (insertText: string, range?: { start: number; end: number }) => {
        const sel = range ?? readLiveSelection();
        replaceTextRange(sel.start, sel.end, insertText);
      },
      clearHistory,
    }),
    [
      editorRef,
      valueRef,
      focusedRef,
      pendingSelectionRef,
      lastSelectionRef,
      readLiveSelection,
      syncSelectionNow,
      replaceTextRange,
      clearHistory,
      onSelectionChange,
      bumpCaretTick,
    ],
  );
}

interface RichEditorEventArgs {
  editorRef: RefObject<HTMLDivElement | null>;
  urlHighlight: string;
  valueRef: MutableRefObject<string>;
  composingRef: MutableRefObject<boolean>;
  justEndedRef: MutableRefObject<boolean>;
  justEndedTimerRef: MutableRefObject<number | null>;
  focusedRef: MutableRefObject<boolean>;
  lastSelectionRef: MutableRefObject<{ start: number; end: number }>;
  readLiveSelection: () => { start: number; end: number };
  syncSelectionNow: () => void;
  replaceTextRange: (start: number, end: number, insertText: string) => void;
  history: RichEditorHistoryOps;
  bumpCaretTick: () => void;
  setPillHosts: Dispatch<SetStateAction<PillHost[]>>;
  onChange: (nextText: string) => void;
  onSelectionChange: (sel: { start: number; end: number }) => void;
  onFocusChange: (focused: boolean) => void;
  onCompositionStateChange: (composing: boolean, justEnded: boolean) => void;
  onPasteFilesOrLongText: (e: ClipboardEvent<HTMLDivElement>) => boolean;
  onPasteClipboardPayload?: (
    payload: { files?: readonly File[]; plain?: string },
    explicitRange: { start: number; end: number },
  ) => boolean;
  onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void;
}

function handleRichEditorKeyDown(e: KeyboardEvent<HTMLDivElement>, a: RichEditorEventArgs) {
  if (isImeComposing(e, a.composingRef.current, a.justEndedRef.current)) return;
  const historyAction = matchHistoryShortcut(e);
  if (historyAction) {
    e.preventDefault();
    if (historyAction === "undo") a.history.undo();
    else a.history.redo();
    return;
  }
  if (e.key === "Backspace" || e.key === "Delete") {
    const root = a.editorRef.current;
    const chipRange = root
      ? findAdjacentChipRangeForDelete(root, e.key === "Backspace" ? "backward" : "forward")
      : null;
    if (chipRange) {
      e.preventDefault();
      a.replaceTextRange(chipRange.start, chipRange.end, "");
      return;
    }
  }
  if (e.key === "Enter" && e.shiftKey) {
    e.preventDefault();
    const sel = a.readLiveSelection();
    a.replaceTextRange(sel.start, sel.end, "\n");
    return;
  }
  a.onKeyDown(e);
}

function buildRichEditorHandlers(a: RichEditorEventArgs) {
  const handleInput = (fromCompositionEnd = false) => {
    const root = a.editorRef.current;
    if (!root) return;
    if (root.childNodes.length === 1 && root.firstChild?.nodeName === "BR" && !a.composingRef.current) {
      root.replaceChildren();
      a.setPillHosts([]);
    }
    const prevText = a.valueRef.current;
    const prevSel = a.lastSelectionRef.current;
    const nextText = serializeEditorDom(root);
    const offsets = getTextOffsetsFromSelection(root);
    const afterSel = offsets ?? { start: nextText.length, end: nextText.length };
    if (offsets) {
      a.lastSelectionRef.current = offsets;
      a.onSelectionChange(offsets);
    }
    if (fromCompositionEnd) {
      a.history.finishComposition({ text: nextText, start: afterSel.start, end: afterSel.end });
    } else if (a.composingRef.current) {
      a.history.markValueSynced(nextText);
    } else if (nextText !== prevText) {
      const beforeSnap = { text: prevText, start: prevSel.start, end: prevSel.end };
      const afterSnap = { text: nextText, start: afterSel.start, end: afterSel.end };
      a.history.recordEdit(beforeSnap, afterSnap, classifyInputEdit(beforeSnap, afterSnap));
    }
    if (nextText !== prevText) a.onChange(nextText);
    else a.bumpCaretTick();
  };

  const handleCopyOrCut = (e: ClipboardEvent<HTMLDivElement>, isCut: boolean) => {
    const root = a.editorRef.current;
    if (!root) return;
    const sel = getTextOffsetsFromSelection(root);
    if (!sel || sel.start === sel.end) return;
    e.clipboardData.setData("text/plain", a.valueRef.current.slice(sel.start, sel.end));
    e.preventDefault();
    if (isCut) a.replaceTextRange(sel.start, sel.end, "");
  };

  return {
    onFocus: () => {
      a.focusedRef.current = true;
      a.onFocusChange(true);
      a.syncSelectionNow();
    },
    onBlur: () => {
      a.focusedRef.current = false;
      a.onFocusChange(false);
      a.bumpCaretTick();
    },
    onCompositionStart: () => {
      const sel = a.readLiveSelection();
      a.history.beginComposition({ text: a.valueRef.current, start: sel.start, end: sel.end });
      a.focusedRef.current = true;
      a.composingRef.current = true;
      globalThis.CSS?.highlights?.delete(a.urlHighlight);
      a.justEndedRef.current = false;
      a.onFocusChange(true);
      a.onCompositionStateChange(true, false);
    },
    onCompositionEnd: () => {
      a.focusedRef.current = true;
      a.composingRef.current = false;
      a.justEndedRef.current = true;
      if (a.justEndedTimerRef.current !== null) window.clearTimeout(a.justEndedTimerRef.current);
      a.justEndedTimerRef.current = window.setTimeout(() => {
        a.justEndedTimerRef.current = null;
        a.justEndedRef.current = false;
        a.onCompositionStateChange(false, false);
      }, 0);
      a.onCompositionStateChange(false, true);
      handleInput(true);
    },
    onInput: () => handleInput(false),
    onClick: () => {
      a.focusedRef.current = true;
      a.onFocusChange(true);
      a.syncSelectionNow();
    },
    onKeyUp: a.syncSelectionNow,
    onSelect: a.syncSelectionNow,
    onCopy: (e: ClipboardEvent<HTMLDivElement>) => handleCopyOrCut(e, false),
    onCut: (e: ClipboardEvent<HTMLDivElement>) => handleCopyOrCut(e, true),
    onPaste: (e: ClipboardEvent<HTMLDivElement>) => {
      if (a.onPasteFilesOrLongText(e)) return;
      const plain = e.clipboardData.getData("text/plain");
      e.preventDefault();
      if (plain) {
        const sel = a.readLiveSelection();
        a.replaceTextRange(sel.start, sel.end, plain.replace(/\r\n?/g, "\n"));
      }
    },
    onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => handleRichEditorKeyDown(e, a),
  };
}

function useRichEditorSelectionOps({
  editorRef,
  lastSelectionRef,
  onSelectionChange,
  setCaretTick,
}: {
  editorRef: RefObject<HTMLDivElement | null>;
  lastSelectionRef: MutableRefObject<{ start: number; end: number }>;
  onSelectionChange: (sel: { start: number; end: number }) => void;
  setCaretTick: Dispatch<SetStateAction<number>>;
}) {
  const bumpCaretTick = useCallback(() => setCaretTick((t) => (t + 1) & 0x7fffffff), [setCaretTick]);
  const readLiveSelection = useCallback((): { start: number; end: number } => {
    const root = editorRef.current;
    if (root) {
      const offsets = getTextOffsetsFromSelection(root);
      if (offsets) {
        lastSelectionRef.current = offsets;
        return offsets;
      }
    }
    return lastSelectionRef.current;
  }, [editorRef, lastSelectionRef]);

  const syncSelectionNow = useCallback(() => {
    const root = editorRef.current;
    if (!root) return;
    const offsets = getTextOffsetsFromSelection(root);
    if (!offsets) return;
    const prev = lastSelectionRef.current;
    if (offsets.start === prev.start && offsets.end === prev.end) return;
    lastSelectionRef.current = offsets;
    onSelectionChange(offsets);
    bumpCaretTick();
  }, [editorRef, lastSelectionRef, onSelectionChange, bumpCaretTick]);

  return { bumpCaretTick, readLiveSelection, syncSelectionNow };
}

interface RichComposerInputProps {
  historyKey?: string;
  value: string;
  placeholder: string;
  placeholderContent?: ReactNode;
  className: string;
  autoFocus?: boolean;
  agents: Agent[];
  presets: CatCafePreset[];
  works?: readonly Work[];
  topicTitles?: ReadonlyMap<string, string>;
  loopTitles?: ReadonlyMap<string, string>;
  onChange: (nextText: string) => void;
  onSelectionChange: (sel: { start: number; end: number }) => void;
  onFocusChange: (focused: boolean) => void;
  onCompositionStateChange: (composing: boolean, justEnded: boolean) => void;
  onPasteFilesOrLongText: (e: ClipboardEvent<HTMLDivElement>) => boolean;
  onPasteClipboardPayload?: (
    payload: { files?: readonly File[]; plain?: string },
    explicitRange: { start: number; end: number },
  ) => boolean;
  onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void;
}

function useRichEditorInternalRefs(value: string, autoFocus: boolean) {
  const editorRef = useRef<HTMLDivElement>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  const composingRef = useRef(false);
  const justEndedRef = useRef(false);
  const justEndedTimerRef = useRef<number | null>(null);
  const pendingSelectionRef = useRef<PendingSelection | null>(null);
  const lastSelectionRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });
  const focusedRef = useRef(false);

  useEffect(() => {
    if (autoFocus && editorRef.current) {
      focusEditorAtCaretOrEnd(editorRef.current, valueRef.current);
      focusedRef.current = true;
    }
    return () => {
      if (justEndedTimerRef.current !== null) window.clearTimeout(justEndedTimerRef.current);
    };
  }, [autoFocus]);

  return {
    editorRef, valueRef, composingRef, justEndedRef, justEndedTimerRef,
    pendingSelectionRef, lastSelectionRef, focusedRef,
  };
}

export const RichComposerInput = forwardRef<RichComposerHandle, RichComposerInputProps>(
  function RichComposerInput(props, ref) {
    const {
      historyKey, value, placeholder, placeholderContent, className, autoFocus = false,
      agents, presets, works = [], topicTitles, loopTitles, onChange, onSelectionChange,
      onFocusChange, onCompositionStateChange, onPasteFilesOrLongText, onPasteClipboardPayload, onKeyDown,
    } = props;
    const { L, resolvedLocale } = useI18n();
    const urlHighlight = "composer-url-" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
    const [pillHosts, setPillHosts] = useState<PillHost[]>([]);
    const [caretTick, setCaretTick] = useState(0);
    const refs = useRichEditorInternalRefs(value, autoFocus);

    const selOps = useRichEditorSelectionOps({
      editorRef: refs.editorRef, lastSelectionRef: refs.lastSelectionRef,
      onSelectionChange, setCaretTick,
    });

    const history = useRichEditorHistory({
      historyKey, value, editorRef: refs.editorRef, valueRef: refs.valueRef,
      composingRef: refs.composingRef, pendingSelectionRef: refs.pendingSelectionRef,
      lastSelectionRef: refs.lastSelectionRef, readLiveSelection: selOps.readLiveSelection,
      onChange, onSelectionChange,
    });

    const replaceTextRange = useCallback(
      (start: number, end: number, insertText: string) => {
        const cur = refs.valueRef.current;
        const clampedStart = Math.max(0, Math.min(start, cur.length));
        const clampedEnd = Math.max(clampedStart, Math.min(end, cur.length));
        const nextText = `${cur.slice(0, clampedStart)}${insertText}${cur.slice(clampedEnd)}`;
        const nextCaret = clampedStart + insertText.length;
        if (nextText !== cur) {
          history.recordEdit(
            { text: cur, start: clampedStart, end: clampedEnd },
            { text: nextText, start: nextCaret, end: nextCaret },
            "discrete",
          );
        }
        refs.pendingSelectionRef.current = { start: nextCaret, end: nextCaret, focus: true };
        refs.lastSelectionRef.current = { start: nextCaret, end: nextCaret };
        onChange(nextText);
        onSelectionChange({ start: nextCaret, end: nextCaret });
      },
      [refs.valueRef, refs.pendingSelectionRef, refs.lastSelectionRef, history, onChange, onSelectionChange],
    );

    useRichEditorImperativeHandle(ref, {
      editorRef: refs.editorRef, valueRef: refs.valueRef, focusedRef: refs.focusedRef,
      pendingSelectionRef: refs.pendingSelectionRef, lastSelectionRef: refs.lastSelectionRef,
      onSelectionChange, replaceTextRange, clearHistory: history.clearHistory, ...selOps,
    });

    useRichEditorDomSync({
      editorRef: refs.editorRef, urlHighlight, historyKey, value, agents, presets, works,
      topicTitles, loopTitles, caretTick, resolvedLocale, composingRef: refs.composingRef,
      focusedRef: refs.focusedRef, pendingSelectionRef: refs.pendingSelectionRef,
      lastSelectionRef: refs.lastSelectionRef, setPillHosts, onSelectionChange,
    });

    const handlers = buildRichEditorHandlers({
      ...refs, urlHighlight, setPillHosts, onChange, onSelectionChange,
      onFocusChange, onCompositionStateChange, onPasteFilesOrLongText, onKeyDown,
      replaceTextRange, history, ...selOps,
    });

    const handleComposerContextMenu = useCallback(
      (e: ReactMouseEvent<HTMLDivElement>) => {
        const sel = selOps.readLiveSelection();
        const curText = refs.valueRef.current;
        const hasSelection = sel.end > sel.start;
        const hasValue = curText.length > 0;

        openContextMenuFromEvent(
          e,
          buildStandardEditMenuEntries({
            labels: {
              cut: L("剪切", "Cut"),
              copy: L("复制", "Copy"),
              paste: L("粘贴", "Paste"),
              selectAll: L("全选", "Select all"),
            },
            canCut: hasSelection,
            canCopy: hasSelection,
            canPaste: true,
            canSelectAll: hasValue,
            onCut: async () => {
              const slice = refs.valueRef.current.slice(sel.start, sel.end);
              if (!slice) return;
              const ok = await writeTextToClipboard(slice);
              if (!ok) {
                toast.error(L("剪切失败", "Cut failed"));
                return;
              }
              replaceTextRange(sel.start, sel.end, "");
            },
            onCopy: async () => {
              const slice = refs.valueRef.current.slice(sel.start, sel.end);
              if (!slice) return;
              const ok = await writeTextToClipboard(slice);
              if (!ok) toast.error(L("复制失败", "Copy failed"));
            },
            onPaste: async () => {
              const payload = await readClipboardPayload();
              if (payload.blocked) {
                toast.info(L("浏览器限制剪贴板读取，请用快捷键粘贴", "Clipboard read blocked — use keyboard paste"));
                return;
              }
              if (payload.files.length === 0 && !payload.text) {
                refs.editorRef.current?.focus();
                return;
              }
              if (onPasteClipboardPayload?.({ files: payload.files, plain: payload.text }, sel)) {
                return;
              }
              if (payload.text) {
                replaceTextRange(sel.start, sel.end, payload.text.replace(/\r\n?/g, "\n"));
              }
            },
            onSelectAll: () => {
              const root = refs.editorRef.current;
              if (!root) return;
              const len = refs.valueRef.current.length;
              root.focus();
              refs.focusedRef.current = true;
              setSelectionFromTextOffsets(root, 0, len);
              refs.lastSelectionRef.current = { start: 0, end: len };
              onSelectionChange({ start: 0, end: len });
            },
          }),
          { ariaLabel: L("输入框菜单", "Composer menu") },
        );
      },
      [selOps, refs, replaceTextRange, onSelectionChange, onPasteClipboardPayload, L],
    );

    const hasRichPlaceholder = Boolean(placeholderContent);

    return (
      <>
        <style>{`::highlight(${urlHighlight}) { color: var(--blue-hover); }`}</style>
        <div className="rich-composer-field">
          <div
            ref={refs.editorRef}
            role="textbox"
            aria-multiline="true"
            aria-label={placeholder}
            contentEditable
            suppressContentEditableWarning
            spellCheck
            className={`rich-composer-editor ${className}${hasRichPlaceholder ? " has-rich-placeholder" : ""}`}
            data-placeholder={placeholder}
            onContextMenu={handleComposerContextMenu}
            {...handlers}
          />
          {hasRichPlaceholder && (
            <div className={`rich-composer-placeholder ${className}`} aria-hidden="true">
              {placeholderContent}
            </div>
          )}
        </div>
        {pillHosts.map((host) => createPortal(renderPillInner(host.seg), host.el, host.id))}
      </>
    );
  },
);
