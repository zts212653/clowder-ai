import { Check, Copy, Maximize2, Table2 } from "lucide-react";
import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useI18n } from "../../lib/i18n";

const LightboxShell = lazy(() =>
  import("./MediaLightbox").then((m) => ({ default: m.LightboxShell })),
);
import {
  computeTableScrollState,
  extractTableFromElement,
  serializeTableMarkdown,
  serializeTableTsv,
  type TableScrollState,
} from "./tableSerialize";
import "./TableBlock.css";

interface TableBlockProps {
  children: ReactNode;
}

function TableExpandedModal({
  dims,
  copiedKind,
  onCopy,
  onClose,
  children,
}: {
  dims: { cols: number; rows: number };
  copiedKind: "md" | "tsv" | null;
  onCopy: (kind: "md" | "tsv") => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const { L } = useI18n();
  return (
    <Suspense fallback={null}>
      <LightboxShell
        size="table"
        onClose={onClose}
        title={
          <div className="md-file-modal-title">
            <Table2 size={14} className="md-table-modal-ico" />
            <span className="md-lightbox-title">{L("表格预览", "Table Preview")}</span>
            {dims.cols > 0 && (
              <span className="md-file-modal-meta">
                {L(
                  `${dims.cols} 列 · ${dims.rows} 行`,
                  `${dims.cols} ${dims.cols === 1 ? "col" : "cols"} · ${dims.rows} ${dims.rows === 1 ? "row" : "rows"}`,
                )}
              </span>
            )}
          </div>
        }
        controls={
          <>
            <button
              type="button"
              className={`md-head-btn${copiedKind === "md" ? " is-copied" : ""}`}
              onClick={() => onCopy("md")}
              title={L("复制为 Markdown", "Copy as Markdown")}
            >
              {copiedKind === "md" ? <Check size={12} /> : <Copy size={12} />}
              <span>
                {copiedKind === "md" ? L("已复制", "Copied") : L("复制 Markdown", "Copy Markdown")}
              </span>
            </button>
            <button
              type="button"
              className={`md-head-btn${copiedKind === "tsv" ? " is-copied" : ""}`}
              onClick={() => onCopy("tsv")}
              title={L(
                "复制为制表符分隔文本（可直接粘贴至 Excel / Numbers）",
                "Copy as tab-separated values (paste into Excel / Numbers)",
              )}
            >
              {copiedKind === "tsv" ? <Check size={12} /> : <Copy size={12} />}
              <span>
                {copiedKind === "tsv" ? L("已复制", "Copied") : L("复制 TSV", "Copy TSV")}
              </span>
            </button>
          </>
        }
      >
        <div className="md-table-modal-stage md-root">
          <table>{children}</table>
        </div>
      </LightboxShell>
    </Suspense>
  );
}

const tableShadowListeners = new WeakMap<Element, () => void>();
let sharedTableObserver: ResizeObserver | null = null;

function getSharedTableObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === "undefined") return null;
  if (!sharedTableObserver) {
    sharedTableObserver = new ResizeObserver((entries) => {
      const seen = new Set<() => void>();
      for (const entry of entries) {
        const fn = tableShadowListeners.get(entry.target);
        if (fn) seen.add(fn);
      }
      for (const fn of seen) fn();
    });
  }
  return sharedTableObserver;
}

function useTableScrollShadows(
  wrapRef: React.RefObject<HTMLDivElement | null>,
  tableRef: React.RefObject<HTMLTableElement | null>,
  children: ReactNode,
) {
  const [scrollState, setScrollState] = useState<TableScrollState>({
    left: false,
    right: false,
    scrollWidth: 0,
  });

  const updateScrollState = useCallback(() => {
    const el = wrapRef.current;
    if (!el) return;
    const next = computeTableScrollState(el.scrollLeft, el.clientWidth, el.scrollWidth);
    setScrollState((prev) =>
      prev.left === next.left && prev.right === next.right && prev.scrollWidth === next.scrollWidth
        ? prev
        : next,
    );
  }, [wrapRef]);

  useEffect(() => {
    const wrap = wrapRef.current;
    const tbl = tableRef.current;
    if (!wrap) return;
    const ro = getSharedTableObserver();
    if (!ro) {
      updateScrollState();
      return;
    }
    tableShadowListeners.set(wrap, updateScrollState);
    ro.observe(wrap);
    if (tbl) {
      tableShadowListeners.set(tbl, updateScrollState);
      ro.observe(tbl);
    }
    return () => {
      ro.unobserve(wrap);
      tableShadowListeners.delete(wrap);
      if (tbl) {
        ro.unobserve(tbl);
        tableShadowListeners.delete(tbl);
      }
    };
  }, [wrapRef, tableRef, updateScrollState, children]);

  return { scrollState, updateScrollState };
}

function useSyncedHorizontalBar(
  wrapRef: React.RefObject<HTMLDivElement | null>,
  xbarRef: React.RefObject<HTMLDivElement | null>,
  scrollWidth: number,
  onSync: () => void,
) {
  const syncedLeftRef = useRef(0);

  const syncFrom = useCallback((from: HTMLDivElement | null, to: HTMLDivElement | null) => {
    if (!from || !to) return false;
    const next = from.scrollLeft;
    if (Math.abs(next - syncedLeftRef.current) <= 0.5) return false;
    syncedLeftRef.current = next;
    if (Math.abs(to.scrollLeft - next) > 0.5) {
      to.scrollLeft = next;
      syncedLeftRef.current = to.scrollLeft;
    }
    return true;
  }, []);

  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    const bar = xbarRef.current;
    if (!wrap || !bar || scrollWidth === 0) return;
    syncedLeftRef.current = wrap.scrollLeft;
    if (Math.abs(bar.scrollLeft - wrap.scrollLeft) > 0.5) bar.scrollLeft = wrap.scrollLeft;
  }, [scrollWidth, wrapRef, xbarRef]);

  const onWrapScroll = useCallback(() => {
    onSync();
    syncFrom(wrapRef.current, xbarRef.current);
  }, [onSync, syncFrom, wrapRef, xbarRef]);

  const onBarScroll = useCallback(() => {
    if (syncFrom(xbarRef.current, wrapRef.current)) onSync();
  }, [onSync, syncFrom, wrapRef, xbarRef]);

  return { onWrapScroll, onBarScroll };
}

export const TableBlock = memo(function TableBlock({ children }: TableBlockProps) {
  const { L } = useI18n();
  const wrapRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const xbarRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  const { scrollState, updateScrollState } = useTableScrollShadows(wrapRef, tableRef, children);
  const { onWrapScroll, onBarScroll } = useSyncedHorizontalBar(
    wrapRef,
    xbarRef,
    scrollState.scrollWidth,
    updateScrollState,
  );
  const [copiedKind, setCopiedKind] = useState<"md" | "tsv" | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [dims, setDims] = useState<{ cols: number; rows: number }>({ cols: 0, rows: 0 });

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopy = useCallback((kind: "md" | "tsv") => {
    const tbl = tableRef.current;
    if (!tbl) return;
    const extracted = extractTableFromElement(tbl);
    const text =
      kind === "tsv" ? serializeTableTsv(extracted) : serializeTableMarkdown(extracted);
    if (!text) return;
    void navigator.clipboard?.writeText(text);
    setCopiedKind(kind);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKind(null);
      copyTimerRef.current = null;
    }, 1200);
  }, []);

  const handleOpenExpanded = useCallback(() => {
    const tbl = tableRef.current;
    if (tbl) {
      const extracted = extractTableFromElement(tbl);
      const colCount = Math.max(
        extracted.headers.length,
        ...extracted.rows.map((r) => r.length),
      );
      setDims({ cols: colCount, rows: extracted.rows.length });
    }
    setExpanded(true);
  }, []);

  const outerCls = [
    "md-table-outer",
    scrollState.scrollWidth > 0 ? "is-overflow-x" : "",
    scrollState.left ? "is-scroll-left" : "",
    scrollState.right ? "is-scroll-right" : "",
    copiedKind ? "is-copied-visible" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={outerCls}>
      <div className="md-table-sticky-bar">
        <div className="md-table-actions" role="toolbar" aria-label={L("表格操作", "Table actions")}>
          <button
            type="button"
            className={`md-head-btn${copiedKind === "md" ? " is-copied" : ""}`}
            onClick={() => handleCopy("md")}
            title={L("复制为 Markdown", "Copy as Markdown")}
          >
            {copiedKind === "md" ? <Check size={12} /> : <Copy size={12} />}
            <span>{copiedKind === "md" ? L("已复制", "Copied") : L("复制", "Copy")}</span>
          </button>
          <button
            type="button"
            className="md-head-btn"
            onClick={handleOpenExpanded}
            title={L("展开看全表", "Expand full table")}
            aria-label={L("展开看全表", "Expand full table")}
          >
            <Maximize2 size={12} />
            <span>{L("展开", "Expand")}</span>
          </button>
        </div>
      </div>

      <div ref={wrapRef} className="md-table-wrap" onScroll={onWrapScroll}>
        <table ref={tableRef}>{children}</table>
      </div>

      {scrollState.scrollWidth > 0 && (
        <div
          ref={xbarRef}
          className="md-table-xscroll"
          aria-hidden="true"
          onScroll={onBarScroll}
        >
          <div
            className="md-table-xscroll-inner"
            style={{ width: `${scrollState.scrollWidth}px` }}
          />
        </div>
      )}

      {expanded && (
        <TableExpandedModal
          dims={dims}
          copiedKind={copiedKind}
          onCopy={handleCopy}
          onClose={() => setExpanded(false)}
        >
          {children}
        </TableExpandedModal>
      )}
    </div>
  );
});
