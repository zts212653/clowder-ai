import { MessageSquareQuote } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../lib/i18n";
import {
  computeQuotePopoverPosition,
  formatSelectionQuote,
  type QuotePopoverPosition,
  type QuoteSource,
} from "../lib/selectionQuote";
import { readCleanSelectionText } from "../lib/selectionText";
import "./SelectionQuotePopover.css";

const EXCLUDED_EDITOR_SELECTOR = "input, textarea, [contenteditable='true'], [data-no-selection-quote]";

interface SelectionQuoteState {
  text: string;
  source: QuoteSource;
  pos: QuotePopoverPosition;
}

export interface SelectionQuotePopoverProps {
  containerRef: RefObject<HTMLElement | null>;
  resolveSource: (range: Range, selectedText: string) => QuoteSource | null;
  onQuote: (quoteBlock: string, selectedText: string, source: QuoteSource) => void;
  disabled?: boolean;
}

function closestElement(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

function getRangeDisplayRect(range: Range): DOMRect | null {
  const rect = range.getBoundingClientRect();
  if (rect.width > 0 || rect.height > 0) return rect;
  const first = range.getClientRects()[0];
  return first ?? null;
}

function readLiveSelectionState(
  container: HTMLElement | null,
  resolveSource: (range: Range, selectedText: string) => QuoteSource | null,
): SelectionQuoteState | null {
  if (!container) return null;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (
    !container.contains(range.startContainer) ||
    !container.contains(range.endContainer)
  ) {
    return null;
  }
  const startEl = closestElement(range.startContainer);
  const endEl = closestElement(range.endContainer);
  if (
    startEl?.closest(EXCLUDED_EDITOR_SELECTOR) ||
    endEl?.closest(EXCLUDED_EDITOR_SELECTOR)
  ) {
    return null;
  }
  const text = readCleanSelectionText(sel);
  if (!text.trim()) return null;
  const source = resolveSource(range, text);
  if (!source) return null;
  const rect = getRangeDisplayRect(range);
  if (!rect) return null;
  const pos = computeQuotePopoverPosition(rect, {
    width: window.innerWidth,
    height: window.innerHeight,
  });
  return { text, source, pos };
}

export function SelectionQuotePopover({
  containerRef,
  resolveSource,
  onQuote,
  disabled = false,
}: SelectionQuotePopoverProps) {
  const { L } = useI18n();
  const [state, setState] = useState<SelectionQuoteState | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const resolveSourceRef = useRef(resolveSource);
  resolveSourceRef.current = resolveSource;
  const onQuoteRef = useRef(onQuote);
  onQuoteRef.current = onQuote;

  useEffect(() => {
    if (disabled) {
      setState(null);
      return;
    }

    let rafId: number | null = null;
    let pointerDragging = false;

    const cancelPendingInspect = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const inspectSelection = () => {
      setState(readLiveSelectionState(containerRef.current, resolveSourceRef.current));
    };

    const scheduleInspect = () => {
      cancelPendingInspect();
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        inspectSelection();
      });
    };

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && popoverRef.current?.contains(target)) return;
      pointerDragging = true;
      cancelPendingInspect();
      setState(null);
    };

    const handlePointerUp = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && popoverRef.current?.contains(target)) return;
      pointerDragging = false;
      scheduleInspect();
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        cancelPendingInspect();
        setState(null);
        return;
      }
      if (e.shiftKey || e.key === "Shift") {
        scheduleInspect();
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        cancelPendingInspect();
        setState(null);
      }
    };

    const handleSelectionChange = () => {
      if (pointerDragging) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        cancelPendingInspect();
        setState(null);
        return;
      }
      const container = containerRef.current;
      const range = sel.getRangeAt(0);
      if (
        !container ||
        !container.contains(range.startContainer) ||
        !container.contains(range.endContainer)
      ) {
        cancelPendingInspect();
        setState(null);
        return;
      }
      scheduleInspect();
    };

    const handlePointerReset = () => {
      pointerDragging = false;
      cancelPendingInspect();
      setState(null);
    };

    const handleViewportDismiss = () => {
      cancelPendingInspect();
      setState(null);
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("pointerup", handlePointerUp, true);
    document.addEventListener("pointercancel", handlePointerReset, true);
    document.addEventListener("keyup", handleKeyUp);
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("selectionchange", handleSelectionChange);
    window.addEventListener("blur", handlePointerReset);
    window.addEventListener("scroll", handleViewportDismiss, true);
    window.addEventListener("resize", handleViewportDismiss);

    return () => {
      cancelPendingInspect();
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("pointerup", handlePointerUp, true);
      document.removeEventListener("pointercancel", handlePointerReset, true);
      document.removeEventListener("keyup", handleKeyUp);
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("selectionchange", handleSelectionChange);
      window.removeEventListener("blur", handlePointerReset);
      window.removeEventListener("scroll", handleViewportDismiss, true);
      window.removeEventListener("resize", handleViewportDismiss);
    };
  }, [containerRef, disabled]);

  if (!state || typeof document === "undefined") return null;

  const handleQuoteClick = () => {
    const live = readLiveSelectionState(containerRef.current, resolveSourceRef.current);
    const active = live ?? state;
    const quoteBlock = formatSelectionQuote(active.text, active.source);
    window.getSelection()?.removeAllRanges();
    setState(null);
    if (quoteBlock) {
      onQuoteRef.current(quoteBlock, active.text, active.source);
    }
  };

  return createPortal(
    <div
      ref={popoverRef}
      className={`selection-quote-popover${state.pos.placement === "below" ? " is-below" : ""}`}
      style={{ top: state.pos.top, left: state.pos.left }}
      role="toolbar"
      aria-label={L("划选操作", "Selection actions")}
    >
      <button
        type="button"
        className="selection-quote-btn"
        onMouseDown={(e) => e.preventDefault()}
        onClick={handleQuoteClick}
        title={L("引用选中文字到输入框", "Quote selection into composer")}
      >
        <MessageSquareQuote size={13} className="selection-quote-ico" />
        <span>{L("引用", "Quote")}</span>
      </button>
    </div>,
    document.body,
  );
}
