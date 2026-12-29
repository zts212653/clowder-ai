import { CaseSensitive, ChevronDown, ChevronUp, Info, Search, X } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { formatFindShortcutLabel, registerFindTarget, rememberInteractionElement, shouldCloseFindOnEscape } from "../lib/findShortcut";
import { useI18n } from "../lib/i18n";
import { isImeComposing } from "../lib/ime";
import {
  applyViewerCssHighlights, clearViewerCssHighlights, collectViewerTextRuns, findInitialMatchIndex,
  findMatchesInRuns, formatFindCountLabel, scrollMatchIntoView, stepMatchIndex, type RunMatch,
} from "../lib/viewerFind";
import { SearchField } from "./SearchField";
import "./ViewerFindBar.css";

interface ScanState { matches: RunMatch<Text>[]; capped: boolean; activeIndex: number; }
const EMPTY_SCAN: ScanState = { matches: [], capped: false, activeIndex: -1 };
let lastFindState = { query: "", caseSensitive: false };

export function useViewerFind(enabled: boolean, rootRef: RefObject<HTMLElement | null>, bodyRef: RefObject<HTMLElement | null>) {
  const targetId = useId();
  const [open, setOpen] = useState(false);
  const [focusTick, setFocusTick] = useState(0);
  const [bodyEl, setBodyEl] = useState<HTMLElement | null>(null);

  // Track live bodyEl in the parent (after sibling refs attach) so fullscreen createPortal swaps rebind cleanly.
  useLayoutEffect(() => {
    const cur = open && enabled ? bodyRef.current : null;
    setBodyEl((prev) => (prev === cur ? prev : cur));
  });

  const close = useCallback(() => {
    setOpen(false);
    rememberInteractionElement(rootRef.current);
  }, [rootRef]);

  const openAndFocus = useCallback(() => {
    if (!enabled) return;
    setOpen(true);
    setFocusTick((n) => n + 1);
  }, [enabled]);

  useEffect(() => {
    if (!enabled && open) setOpen(false);
  }, [enabled, open]);

  useEffect(() => {
    if (!enabled) return;
    return registerFindTarget({
      id: `viewer:${targetId}`,
      kind: "viewer",
      getContainer: () => rootRef.current,
      getScopeContainer: () => rootRef.current?.closest<HTMLElement>(".scene-col") ?? null,
      onActivate: openAndFocus,
    });
  }, [enabled, targetId, rootRef, openAndFocus]);

  return {
    rootRef,
    bodyEl,
    open: open && enabled,
    canFind: enabled,
    focusTick,
    shortcutLabel: formatFindShortcutLabel(),
    toggle: () => (open ? close() : openAndFocus()),
    close,
  };
}

type ViewerFindHandle = ReturnType<typeof useViewerFind>;

export function ViewerFindButton({
  find,
  label,
  className = "center-viewer-icon-btn",
  iconSize = 13.5,
}: {
  find: Pick<ViewerFindHandle, "canFind" | "open" | "shortcutLabel" | "toggle">;
  label: string;
  className?: string;
  iconSize?: number;
}) {
  const { isEn } = useI18n();
  if (!find.canFind) return null;
  const title = find.shortcutLabel ? (isEn ? `${label} (${find.shortcutLabel})` : `${label}（${find.shortcutLabel}）`) : label;
  return (
    <button type="button" className={`${className}${find.open ? " is-active" : ""}`} onClick={find.toggle} title={title} aria-label={label} aria-pressed={find.open}>
      <Search size={iconSize} />
    </button>
  );
}

export function ViewerFindBar({ find, scopeNotice = null }: { find: ViewerFindHandle; scopeNotice?: string | null }) {
  const { L } = useI18n();
  const highlightId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);

  const [query, setQuery] = useState(() => lastFindState.query);
  const [committedQuery, setCommittedQuery] = useState(() => lastFindState.query);
  const [caseSensitive, setCaseSensitive] = useState(() => lastFindState.caseSensitive);
  const [scan, setScan] = useState<ScanState>(EMPTY_SCAN);
  const scanRef = useRef<ScanState>(EMPTY_SCAN);
  scanRef.current = scan;
  const prevCriteriaRef = useRef({ query: "", caseSensitive: false, ready: false });
  const bodyEl = find.bodyEl;

  useLayoutEffect(() => () => clearViewerCssHighlights(highlightId), [highlightId]);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [find.focusTick]);

  useLayoutEffect(() => {
    if (!committedQuery || !bodyEl) {
      prevCriteriaRef.current = { query: committedQuery, caseSensitive, ready: Boolean(committedQuery) };
      scanRef.current = EMPTY_SCAN;
      setScan((prev) => (prev === EMPTY_SCAN ? prev : EMPTY_SCAN));
      clearViewerCssHighlights(highlightId);
      return;
    }

    const runScan = (resetIndex: boolean) => {
      if (!bodyEl.isConnected) return;
      const { matches, capped } = findMatchesInRuns(collectViewerTextRuns(bodyEl), committedQuery, caseSensitive);
      const curIdx = scanRef.current.activeIndex;
      const activeIndex = !matches.length ? -1 : resetIndex ? findInitialMatchIndex(bodyEl, matches) : curIdx >= 0 && curIdx < matches.length ? curIdx : 0;
      const next: ScanState = { matches, capped, activeIndex };
      scanRef.current = next;
      setScan(next);
      applyViewerCssHighlights(highlightId, matches, activeIndex);
      if (resetIndex && activeIndex >= 0) scrollMatchIntoView(bodyEl, matches[activeIndex]);
    };

    const prev = prevCriteriaRef.current;
    const criteriaChanged = !prev.ready || prev.query !== committedQuery || prev.caseSensitive !== caseSensitive;
    prevCriteriaRef.current = { query: committedQuery, caseSensitive, ready: true };
    runScan(criteriaChanged);

    if (typeof MutationObserver === "undefined") return;
    let rafId = 0;
    const mo = new MutationObserver((records) => {
      const relevant = records.some((r) => {
        const el = r.target.nodeType === Node.ELEMENT_NODE ? (r.target as Element) : r.target.parentElement;
        return !el?.closest("[data-viewer-find-ignore]");
      });
      if (relevant && rafId === 0) {
        rafId = window.requestAnimationFrame(() => { rafId = 0; runScan(false); });
      }
    });
    mo.observe(bodyEl, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["open"] });
    return () => {
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
      mo.disconnect();
    };
  }, [committedQuery, caseSensitive, bodyEl, highlightId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const scope = find.rootRef.current?.closest<HTMLElement>(".scene-col") ?? find.rootRef.current;
      if (!shouldCloseFindOnEscape(e, scope, ".cmf-panel", composingRef.current)) return;
      e.preventDefault();
      find.close();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [find.rootRef, find.close]);

  const jumpBy = (delta: 1 | -1) => {
    const cur = scanRef.current;
    if (!cur.matches.length || !bodyEl?.isConnected) return;
    const nextIndex = stepMatchIndex(cur.activeIndex, cur.matches.length, delta);
    if (nextIndex < 0) return;
    const next: ScanState = { ...cur, activeIndex: nextIndex };
    scanRef.current = next;
    setScan(next);
    applyViewerCssHighlights(highlightId, cur.matches, nextIndex);
    scrollMatchIntoView(bodyEl, cur.matches[nextIndex], true);
  };

  const onInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(e, composingRef.current)) return;
    if (e.key === "Enter" || e.key === "F3") {
      e.preventDefault();
      jumpBy(e.shiftKey ? -1 : 1);
    }
  };

  const total = scan.matches.length;
  const hasQuery = committedQuery.length > 0;
  const countLabel = formatFindCountLabel(scan.activeIndex, total, scan.capped, hasQuery, L("无匹配", "No matches"));

  return (
    <div
      className="vf-bar"
      role="search"
      aria-label={L("页内查找", "Find in view")}
      onCompositionStart={() => { composingRef.current = true; }}
      onCompositionEnd={(e) => {
        composingRef.current = false;
        const val = (e.target as HTMLInputElement | null)?.value ?? query;
        setQuery(val);
        setCommittedQuery(val);
        lastFindState = { ...lastFindState, query: val };
      }}
    >
      <div className="vf-row">
        <SearchField
          variant="subtle" size="sm" fullWidth clearOnEscape={false} className="vf-field" inputRef={inputRef} value={query}
          placeholder={L("查找当前内容…", "Find in view…")} ariaLabel={L("查找关键词", "Find keyword")} onKeyDown={onInputKeyDown}
          onChange={(next) => {
            setQuery(next);
            lastFindState = { ...lastFindState, query: next };
            if (!composingRef.current) setCommittedQuery(next);
          }}
        />
        <div className="vf-controls">
          {countLabel && <span className={`vf-count${hasQuery && total === 0 ? " is-empty" : ""}`} aria-live="polite">{countLabel}</span>}
          <button type="button" className={`vf-btn${caseSensitive ? " is-active" : ""}`} aria-pressed={caseSensitive} title={L("区分大小写", "Match case")} aria-label={L("区分大小写", "Match case")} onClick={() => setCaseSensitive((p) => { lastFindState = { ...lastFindState, caseSensitive: !p }; return !p; })}>
            <CaseSensitive size={14} strokeWidth={1.85} />
          </button>
          <span className="vf-sep" aria-hidden="true" />
          <button type="button" className="vf-btn" disabled={total === 0} title={L("上一个匹配（Shift+Enter）", "Previous match (Shift+Enter)")} aria-label={L("上一个匹配", "Previous match")} onClick={() => jumpBy(-1)}>
            <ChevronUp size={14} strokeWidth={1.9} />
          </button>
          <button type="button" className="vf-btn" disabled={total === 0} title={L("下一个匹配（Enter）", "Next match (Enter)")} aria-label={L("下一个匹配", "Next match")} onClick={() => jumpBy(1)}>
            <ChevronDown size={14} strokeWidth={1.9} />
          </button>
          <button type="button" className="vf-btn" title={L("关闭查找（Esc）", "Close find (Esc)")} aria-label={L("关闭查找", "Close find")} onClick={find.close}>
            <X size={14} strokeWidth={1.85} />
          </button>
        </div>
      </div>
      {scopeNotice && (
        <div className="vf-notice" role="status">
          <Info size={12.5} className="vf-notice-ico" aria-hidden="true" />
          <span>{scopeNotice}</span>
        </div>
      )}
    </div>
  );
}
