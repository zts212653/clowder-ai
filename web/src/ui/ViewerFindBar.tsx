import { CaseSensitive, ChevronDown, ChevronUp, Info, Search, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import {
  formatFindShortcutLabel,
  getFindFocusAnchor,
  isBlockedByHigherOverlay,
  registerFindTarget,
  rememberInteractionElement,
} from "../lib/findShortcut";
import { useI18n } from "../lib/i18n";
import { isImeComposing } from "../lib/ime";
import {
  applyViewerCssHighlights,
  clearViewerCssHighlights,
  collectViewerTextRuns,
  findInitialMatchIndex,
  findMatchesInRuns,
  formatFindCountLabel,
  getLastViewerFindState,
  measureFallbackHighlightRects,
  readSeedSelectionFromContainer,
  scrollMatchIntoView,
  setLastViewerFindState,
  stepMatchIndex,
  supportsCssHighlight,
  type FallbackHighlightRect,
  type RunMatch,
} from "../lib/viewerFind";
import { SearchField } from "./SearchField";
import "./ViewerFindBar.css";

export interface UseViewerFindOptions {
  enabled: boolean;
  bodyRef: RefObject<HTMLElement | null>;
  rootRef: RefObject<HTMLElement | null>;
  scopeNotice?: string | null;
}

export interface ViewerFindController {
  open: boolean;
  canFind: boolean;
  shortcutLabel: string;
  query: string;
  committedQuery: string;
  caseSensitive: boolean;
  activeIndex: number;
  total: number;
  capped: boolean;
  scopeNotice: string | null;
  inputRef: RefObject<HTMLInputElement | null>;
  toggle: () => void;
  close: () => void;
  onQueryChange: (next: string) => void;
  onCompositionStart: () => void;
  onCompositionEnd: (value: string) => void;
  onToggleCaseSensitive: () => void;
  onPrev: () => void;
  onNext: () => void;
  onInputKeyDown: (e: ReactKeyboardEvent<HTMLInputElement>) => void;
  fallbackOverlay: ReactNode;
}

interface ScanState {
  matches: RunMatch<Text>[];
  capped: boolean;
  activeIndex: number;
}

const EMPTY_SCAN: ScanState = { matches: [], capped: false, activeIndex: -1 };
const USE_CSS_HIGHLIGHT = supportsCssHighlight();

function useFallbackRectSync(enabled: boolean, bodyEl: HTMLElement | null, scan: ScanState): FallbackHighlightRect[] {
  const [rects, setRects] = useState<FallbackHighlightRect[]>([]);

  useEffect(() => {
    if (USE_CSS_HIGHLIGHT || !enabled || !bodyEl || scan.matches.length === 0) {
      setRects((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    let rafId = 0;
    const measure = () => {
      rafId = 0;
      if (bodyEl.isConnected) setRects(measureFallbackHighlightRects(bodyEl, scan.matches, scan.activeIndex));
    };
    measure();
    const schedule = () => {
      if (rafId === 0) rafId = window.requestAnimationFrame(measure);
    };
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    ro?.observe(bodyEl);
    if (bodyEl.firstElementChild) ro?.observe(bodyEl.firstElementChild);
    window.addEventListener("resize", schedule);
    return () => {
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
      ro?.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [enabled, bodyEl, scan]);

  return rects;
}

function useViewerDomScan(params: {
  ownerId: string;
  active: boolean;
  committedQuery: string;
  caseSensitive: boolean;
  bodyEl: HTMLElement | null;
}) {
  const { ownerId, active, committedQuery, caseSensitive, bodyEl } = params;
  const [scan, setScan] = useState<ScanState>(EMPTY_SCAN);
  const scanRef = useRef<ScanState>(EMPTY_SCAN);
  scanRef.current = scan;
  const prevCriteriaRef = useRef({ active: false, query: "", caseSensitive: false });

  useLayoutEffect(() => {
    const clearHighlights = () => {
      scanRef.current = EMPTY_SCAN;
      setScan((prev) => (prev === EMPTY_SCAN ? prev : EMPTY_SCAN));
      clearViewerCssHighlights(ownerId);
    };

    if (!active || !committedQuery || !bodyEl) {
      prevCriteriaRef.current = { active, query: committedQuery, caseSensitive };
      clearHighlights();
      return;
    }

    const runScan = (resetIndex: boolean) => {
      if (!bodyEl.isConnected) return;
      const { matches, capped } = findMatchesInRuns(
        collectViewerTextRuns(bodyEl),
        committedQuery,
        caseSensitive,
      );
      const curIdx = scanRef.current.activeIndex;
      const activeIndex =
        matches.length === 0
          ? -1
          : resetIndex
            ? findInitialMatchIndex(bodyEl, matches)
            : curIdx >= 0 && curIdx < matches.length
              ? curIdx
              : 0;
      const next: ScanState = { matches, capped, activeIndex };
      scanRef.current = next;
      setScan(next);
      applyViewerCssHighlights(ownerId, matches, activeIndex);
      if (resetIndex && activeIndex >= 0) scrollMatchIntoView(bodyEl, matches[activeIndex]);
    };

    const prev = prevCriteriaRef.current;
    const queryOrModeChanged =
      !prev.active || prev.query !== committedQuery || prev.caseSensitive !== caseSensitive;
    prevCriteriaRef.current = { active, query: committedQuery, caseSensitive };

    runScan(queryOrModeChanged);

    if (typeof MutationObserver === "undefined") return;
    let rafId = 0;
    const mo = new MutationObserver((records) => {
      const relevant = records.some((r) => {
        const el = r.target.nodeType === Node.ELEMENT_NODE ? (r.target as Element) : r.target.parentElement;
        return !el?.closest("[data-viewer-find-ignore]");
      });
      if (relevant && rafId === 0) {
        rafId = window.requestAnimationFrame(() => {
          rafId = 0;
          runScan(false);
        });
      }
    });
    mo.observe(bodyEl, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["open"],
    });
    return () => {
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
      mo.disconnect();
    };
  }, [active, committedQuery, caseSensitive, bodyEl, ownerId]);

  const jumpBy = useCallback(
    (delta: 1 | -1) => {
      const cur = scanRef.current;
      if (cur.matches.length === 0 || !bodyEl?.isConnected) return;
      const nextIndex = stepMatchIndex(cur.activeIndex, cur.matches.length, delta);
      if (nextIndex < 0) return;
      const next: ScanState = { ...cur, activeIndex: nextIndex };
      scanRef.current = next;
      setScan(next);
      applyViewerCssHighlights(ownerId, cur.matches, nextIndex);
      scrollMatchIntoView(bodyEl, cur.matches[nextIndex], { forceCenter: true });
    },
    [bodyEl, ownerId],
  );

  const fallbackRects = useFallbackRectSync(active && Boolean(committedQuery), bodyEl, scan);
  return { scan, jumpBy, fallbackRects };
}

export function useViewerFind({
  enabled,
  bodyRef,
  rootRef,
  scopeNotice = null,
}: UseViewerFindOptions): ViewerFindController {
  const ownerId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);

  const [open, setOpen] = useState(false);
  const [focusTick, setFocusTick] = useState(0);
  const [bodyEl, setBodyEl] = useState<HTMLElement | null>(null);
  const [query, setQuery] = useState(() => getLastViewerFindState().query);
  const [committedQuery, setCommittedQuery] = useState(() => getLastViewerFindState().query);
  const [caseSensitive, setCaseSensitive] = useState(() => getLastViewerFindState().caseSensitive);

  // Track the live body DOM node across fullscreen createPortal swaps so highlights & MutationObserver rebind.
  useLayoutEffect(() => {
    const cur = bodyRef.current;
    setBodyEl((prev) => (prev === cur ? prev : cur));
  });

  const active = open && enabled;
  const { scan, jumpBy, fallbackRects } = useViewerDomScan({
    ownerId,
    active,
    committedQuery,
    caseSensitive,
    bodyEl,
  });

  const close = useCallback(() => {
    setOpen(false);
    rememberInteractionElement(rootRef.current);
  }, [rootRef]);

  const openAndFocus = useCallback(
    (seedFromSelection = false) => {
      if (!enabled) return;
      const saved = getLastViewerFindState();
      const seeded = seedFromSelection ? readSeedSelectionFromContainer(bodyRef.current) : null;
      const nextQuery = seeded ?? saved.query;
      if (seeded !== null) setLastViewerFindState({ query: seeded });
      setQuery(nextQuery);
      setCommittedQuery(nextQuery);
      setCaseSensitive(saved.caseSensitive);
      setOpen(true);
      setFocusTick((n) => n + 1);
    },
    [enabled, bodyRef],
  );

  useEffect(() => {
    if (!enabled && open) setOpen(false);
  }, [enabled, open]);

  useEffect(() => () => clearViewerCssHighlights(ownerId), [ownerId]);

  useEffect(() => {
    if (!enabled) return;
    return registerFindTarget({
      id: `viewer:${ownerId}`,
      kind: "viewer",
      getContainer: () => rootRef.current,
      getScopeContainer: () => rootRef.current?.closest<HTMLElement>(".scene-col") ?? null,
      onActivate: () => openAndFocus(true),
    });
  }, [enabled, ownerId, rootRef, openAndFocus]);

  useEffect(() => {
    if (!active || focusTick === 0 || !inputRef.current) return;
    inputRef.current.focus();
    inputRef.current.select();
  }, [active, focusTick]);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.key !== "Escape" || isImeComposing(e, composingRef.current)) return;
      if (isBlockedByHigherOverlay(rootRef.current)) return;
      const anchor = getFindFocusAnchor();
      const root = rootRef.current;
      const scope = root?.closest<HTMLElement>(".scene-col") ?? root;
      if (anchor && scope && !scope.contains(anchor) && (document.querySelector(".cmf-panel") || anchor.closest(".chat-col"))) {
        return;
      }
      e.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, rootRef, close]);

  const fallbackOverlay =
    !USE_CSS_HIGHLIGHT && fallbackRects.length > 0 ? (
      <div className="vf-fallback-layer" aria-hidden="true" data-viewer-find-ignore="1">
        {fallbackRects.map((rect, i) => (
          <span
            key={i}
            className={`vf-fallback-mark${rect.active ? " is-active" : ""}`}
            style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
          />
        ))}
      </div>
    ) : null;

  return {
    open: active,
    canFind: enabled,
    shortcutLabel: formatFindShortcutLabel(),
    query,
    committedQuery,
    caseSensitive,
    activeIndex: scan.activeIndex,
    total: scan.matches.length,
    capped: scan.capped,
    scopeNotice,
    inputRef,
    toggle: () => {
      if (!enabled) return;
      if (open) close();
      else openAndFocus(false);
    },
    close,
    onQueryChange: (next) => {
      setQuery(next);
      setLastViewerFindState({ query: next });
      if (!composingRef.current) setCommittedQuery(next);
    },
    onCompositionStart: () => {
      composingRef.current = true;
    },
    onCompositionEnd: (value) => {
      composingRef.current = false;
      setQuery(value);
      setCommittedQuery(value);
      setLastViewerFindState({ query: value });
    },
    onToggleCaseSensitive: () => {
      setCaseSensitive((prev) => {
        const next = !prev;
        setLastViewerFindState({ caseSensitive: next });
        return next;
      });
    },
    onPrev: () => jumpBy(-1),
    onNext: () => jumpBy(1),
    onInputKeyDown: (e) => {
      if (isImeComposing(e, composingRef.current)) return;
      if (e.key === "Enter" || e.key === "F3") {
        e.preventDefault();
        jumpBy(e.shiftKey ? -1 : 1);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    },
    fallbackOverlay,
  };
}

export function ViewerFindButton({
  find,
  label,
  className = "center-viewer-icon-btn",
  iconSize = 13.5,
}: {
  find: Pick<ViewerFindController, "canFind" | "open" | "shortcutLabel" | "toggle">;
  label: string;
  className?: string;
  iconSize?: number;
}) {
  const { isEn } = useI18n();
  if (!find.canFind) return null;
  const title = find.shortcutLabel
    ? isEn
      ? `${label} (${find.shortcutLabel})`
      : `${label}（${find.shortcutLabel}）`
    : label;
  return (
    <button
      type="button"
      className={`${className}${find.open ? " is-active" : ""}`}
      onClick={find.toggle}
      title={title}
      aria-label={label}
      aria-pressed={find.open}
    >
      <Search size={iconSize} />
    </button>
  );
}

export function ViewerFindBar({ find }: { find: ViewerFindController }) {
  const { L } = useI18n();
  const hasQuery = find.committedQuery.length > 0;
  const countLabel = formatFindCountLabel(
    find.activeIndex,
    find.total,
    find.capped,
    hasQuery,
    L("无匹配", "No matches"),
  );

  return (
    <div
      className="vf-bar"
      role="search"
      aria-label={L("页内查找", "Find in view")}
      onCompositionStart={find.onCompositionStart}
      onCompositionEnd={(e) => {
        const input = e.target as HTMLInputElement | null;
        find.onCompositionEnd(input?.value ?? find.query);
      }}
    >
      <div className="vf-row">
        <SearchField
          variant="subtle"
          size="sm"
          fullWidth
          clearOnEscape={false}
          className="vf-field"
          inputRef={find.inputRef}
          value={find.query}
          onChange={find.onQueryChange}
          onKeyDown={find.onInputKeyDown}
          placeholder={L("查找当前内容…", "Find in view…")}
          ariaLabel={L("查找关键词", "Find keyword")}
        />

        <div className="vf-controls">
          {countLabel && (
            <span className={`vf-count${hasQuery && find.total === 0 ? " is-empty" : ""}`} aria-live="polite">
              {countLabel}
            </span>
          )}
          <button
            type="button"
            className={`vf-btn${find.caseSensitive ? " is-active" : ""}`}
            aria-pressed={find.caseSensitive}
            title={L("区分大小写", "Match case")}
            aria-label={L("区分大小写", "Match case")}
            onClick={find.onToggleCaseSensitive}
          >
            <CaseSensitive size={14} strokeWidth={1.85} />
          </button>
          <span className="vf-sep" aria-hidden="true" />
          <button
            type="button"
            className="vf-btn"
            disabled={find.total === 0}
            title={L("上一个匹配（Shift+Enter）", "Previous match (Shift+Enter)")}
            aria-label={L("上一个匹配", "Previous match")}
            onClick={find.onPrev}
          >
            <ChevronUp size={14} strokeWidth={1.9} />
          </button>
          <button
            type="button"
            className="vf-btn"
            disabled={find.total === 0}
            title={L("下一个匹配（Enter）", "Next match (Enter)")}
            aria-label={L("下一个匹配", "Next match")}
            onClick={find.onNext}
          >
            <ChevronDown size={14} strokeWidth={1.9} />
          </button>
          <button
            type="button"
            className="vf-btn"
            title={L("关闭查找（Esc）", "Close find (Esc)")}
            aria-label={L("关闭查找", "Close find")}
            onClick={find.close}
          >
            <X size={14} strokeWidth={1.85} />
          </button>
        </div>
      </div>

      {find.scopeNotice && (
        <div className="vf-notice" role="status">
          <Info size={12.5} className="vf-notice-ico" aria-hidden="true" />
          <span>{find.scopeNotice}</span>
        </div>
      )}
    </div>
  );
}
