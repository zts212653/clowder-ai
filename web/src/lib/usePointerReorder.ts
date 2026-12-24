import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

export interface ReorderRect {
  top: number;
  height: number;
}

export interface PointerDragState {
  id: string;
  fromIndex: number;
  toIndex: number;
  slot: number;
}

const DRAG_THRESHOLD_PX = 5;

export function reorderIds(
  ids: readonly string[],
  fromIndex: number,
  toIndex: number,
  lockedPrefixCount = 0,
): string[] | null {
  const locked = Math.max(0, Math.min(lockedPrefixCount, ids.length));
  if (fromIndex < locked || fromIndex >= ids.length) return null;
  const clampedTo = Math.max(locked, Math.min(toIndex, ids.length - 1));
  if (clampedTo === fromIndex) return null;
  const next = ids.slice();
  const [moved] = next.splice(fromIndex, 1);
  next.splice(clampedTo, 0, moved);
  return next;
}

export function resolveDropSlot(
  rects: readonly ReorderRect[],
  clientY: number,
  lockedPrefixCount = 0,
): number {
  const locked = Math.max(0, Math.min(lockedPrefixCount, rects.length));
  for (let i = locked; i < rects.length; i++) {
    if (clientY < rects[i].top + rects[i].height / 2) {
      return i;
    }
  }
  return rects.length;
}

export function resolveDropTargetIndex(slot: number, fromIndex: number): number {
  return slot - (slot > fromIndex ? 1 : 0);
}

export function resolveAltArrowMove(
  key: string,
  altKey: boolean,
  index: number,
  length: number,
  lockedPrefixCount = 0,
): number | null {
  if (!altKey) return null;
  const delta = key === "ArrowUp" ? -1 : key === "ArrowDown" ? 1 : 0;
  if (delta === 0) return null;
  const locked = Math.max(0, Math.min(lockedPrefixCount, length));
  if (index < locked || index >= length) return null;
  const next = index + delta;
  if (next < locked || next >= length) return null;
  return next;
}

export interface UsePointerReorderOptions {
  itemIds: readonly string[];
  rowSelector: string;
  lockedPrefixCount?: number;
  disabled?: boolean;
  onCommit: (nextIds: string[], fromIndex: number, toIndex: number) => void;
}

export function usePointerReorder({
  itemIds,
  rowSelector,
  lockedPrefixCount = 0,
  disabled = false,
  onCommit,
}: UsePointerReorderOptions) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [draggingFromIndex, setDraggingFromIndex] = useState<number | null>(null);
  const [dropSlot, setDropSlot] = useState<number | null>(null);
  const [dropTargetIndex, setDropTargetIndex] = useState<number | null>(null);
  const dragStateRef = useRef<PointerDragState | null>(null);
  const activeCleanupRef = useRef<(() => void) | null>(null);
  const itemIdsRef = useRef(itemIds);
  const lockedRef = useRef(lockedPrefixCount);
  const onCommitRef = useRef(onCommit);

  itemIdsRef.current = itemIds;
  lockedRef.current = lockedPrefixCount;
  onCommitRef.current = onCommit;

  const cancelDrag = useCallback(() => {
    activeCleanupRef.current?.();
  }, []);

  useEffect(() => cancelDrag, [cancelDrag]);

  const handleStartDrag = useCallback(
    (e: ReactPointerEvent<Element>, id: string, fromIndex: number) => {
      if (disabled || e.button !== 0 || !e.isPrimary) return;
      const ids = itemIdsRef.current;
      const locked = Math.max(0, Math.min(lockedRef.current, ids.length));
      if (fromIndex < locked || fromIndex >= ids.length) return;
      if (ids.length - locked < 2) return;

      e.preventDefault();
      e.stopPropagation();
      cancelDrag();

      const targetEl = e.currentTarget;
      const pointerId = e.pointerId;
      const startX = e.clientX;
      const startY = e.clientY;
      const abort = new AbortController();
      const { signal } = abort;
      let started = false;
      let lastY = startY;
      let cleaned = false;

      const state: PointerDragState = {
        id,
        fromIndex,
        toIndex: fromIndex,
        slot: fromIndex,
      };
      dragStateRef.current = state;

      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        abort.abort();
        if (activeCleanupRef.current === cleanup) activeCleanupRef.current = null;
        dragStateRef.current = null;
        setDraggingId(null);
        setDraggingFromIndex(null);
        setDropSlot(null);
        setDropTargetIndex(null);
        try {
          if (targetEl.hasPointerCapture?.(pointerId)) {
            targetEl.releasePointerCapture(pointerId);
          }
        } catch {
          // Capture may already be released by the browser.
        }
      };
      activeCleanupRef.current = cleanup;

      try {
        targetEl.setPointerCapture?.(pointerId);
      } catch {
        // Fallback to window listeners if capture is unavailable.
      }

      const updateAim = () => {
        if (!started || !dragStateRef.current) return;
        const container = listRef.current;
        if (!container) return;
        const rows = Array.from(container.querySelectorAll<HTMLElement>(rowSelector));
        if (rows.length === 0) return;
        const rects = rows.map((el) => el.getBoundingClientRect());
        const nextSlot = resolveDropSlot(rects, lastY, locked);
        const nextTarget = resolveDropTargetIndex(nextSlot, fromIndex);
        if (nextSlot !== state.slot || nextTarget !== state.toIndex) {
          state.slot = nextSlot;
          state.toIndex = nextTarget;
          setDropSlot(nextSlot);
          setDropTargetIndex(nextTarget);
        }
      };

      window.addEventListener(
        "pointermove",
        (ev: PointerEvent) => {
          if (ev.pointerId !== pointerId) return;
          lastY = ev.clientY;
          if (!started) {
            if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD_PX) {
              return;
            }
            started = true;
            setDraggingId(id);
            setDraggingFromIndex(fromIndex);
            setDropSlot(fromIndex);
            setDropTargetIndex(fromIndex);
          }
          updateAim();
        },
        { signal },
      );

      window.addEventListener(
        "pointerup",
        (ev: PointerEvent) => {
          if (ev.pointerId !== pointerId) return;
          const shouldCommit = started;
          const from = state.fromIndex;
          const to = state.toIndex;
          cleanup();
          if (!shouldCommit) return;
          const next = reorderIds(itemIdsRef.current, from, to, lockedRef.current);
          if (next) onCommitRef.current(next, from, to);
        },
        { signal },
      );

      window.addEventListener("pointercancel", cleanup, { signal });
      targetEl.addEventListener("lostpointercapture", cleanup, { signal });
      window.addEventListener("blur", cleanup, { signal });
      window.addEventListener("pagehide", cleanup, { signal });
      window.addEventListener("scroll", updateAim, { signal, capture: true, passive: true });
      window.addEventListener(
        "keydown",
        (ev: KeyboardEvent) => {
          if (ev.key === "Escape") {
            ev.preventDefault();
            ev.stopPropagation();
            cleanup();
          }
        },
        { signal, capture: true },
      );
    },
    [cancelDrag, disabled, rowSelector],
  );

  const handleKeyDown = useCallback(
    (e: ReactKeyboardEvent<Element>, index: number) => {
      if (disabled) return;
      if (e.key === "Escape" && dragStateRef.current) {
        e.preventDefault();
        cancelDrag();
        return;
      }
      const nextIndex = resolveAltArrowMove(
        e.key,
        e.altKey,
        index,
        itemIdsRef.current.length,
        lockedRef.current,
      );
      if (nextIndex === null) return;
      e.preventDefault();
      const next = reorderIds(itemIdsRef.current, index, nextIndex, lockedRef.current);
      if (next) onCommitRef.current(next, index, nextIndex);
    },
    [cancelDrag, disabled],
  );

  return {
    listRef,
    draggingId,
    draggingFromIndex,
    dropSlot,
    dropTargetIndex,
    dragStateRef,
    handleStartDrag,
    handleKeyDown,
    cancelDrag,
  };
}
