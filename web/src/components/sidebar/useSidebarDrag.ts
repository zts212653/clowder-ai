import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

export type DragKind = "project" | "group" | "unit";

export interface DragStateSnapshot {
  kind: DragKind;
  zoneId: string;
  key: string;
  fromIndex: number;
  totalInZone: number;
  groupEnd: number;
  dropSlot: number | null;
  projectId: string | null;
  sourceGroup: string | null;
  dropTargetGroup: string | null;
  blockedSameGroup: boolean;
  canReorderInZone: boolean;
  allowCrossGroup: boolean;
  startX: number;
  startY: number;
  lastClientX: number;
  lastClientY: number;
  active: boolean;
  onCommit: (reorderedSlot: number) => void;
  onCrossGroupDrop?: (targetGroup: string) => void;
  onReorderBlocked?: () => void;
}

export interface StartZoneDragOptions {
  kind: DragKind;
  zoneId: string;
  key: string;
  fromIndex: number;
  totalInZone: number;
  projectId?: string;
  sourceGroup?: string;
  canReorderInZone?: boolean;
  allowCrossGroup?: boolean;
  onCommit: (dropSlot: number) => void;
  onCrossGroupDrop?: (targetGroup: string) => void;
  onReorderBlocked?: () => void;
}

function escapeAttr(val: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(val)
    : val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function computeZoneDropSlot(
  container: HTMLDivElement | null,
  clientY: number,
  zoneId: string,
  fromIndex: number,
): { slot: number | null; groupEnd: number } {
  if (!container) return { slot: null, groupEnd: -1 };
  const rows = container.querySelectorAll<HTMLElement>(`[data-drag-zone="${escapeAttr(zoneId)}"]`);
  const groupEnd = rows.length - 1;
  if (groupEnd <= 0) return { slot: null, groupEnd };

  let slot = groupEnd + 1;
  for (let i = 0; i <= groupEnd; i++) {
    const rect = rows[i].getBoundingClientRect();
    if (clientY < rect.top + rect.height / 2) {
      slot = i;
      break;
    }
  }
  if (slot === fromIndex || slot === fromIndex + 1) {
    return { slot: null, groupEnd };
  }
  return { slot, groupEnd };
}

function resolveCrossGroupFromPoint(
  container: HTMLDivElement,
  clientX: number,
  clientY: number,
  projectId: string,
): string | null {
  const hit = document.elementFromPoint(clientX, clientY) as HTMLElement | null;
  if (!hit || !container.contains(hit)) return null;
  if (hit.closest(".sb-pinned-section")) return null;

  const projEl = hit.closest<HTMLElement>("[data-project-id]");
  if (!projEl || projEl.dataset.projectId !== projectId) return null;

  const directDrop = hit.closest<HTMLElement>("[data-drop-group]");
  if (directDrop && directDrop.dataset.dropProject === projectId) {
    return directDrop.dataset.dropGroup ?? null;
  }

  // Fallback for gaps / left padding strictly inside the same project container.
  const candidates = projEl.querySelectorAll<HTMLElement>(
    `[data-drop-project="${escapeAttr(projectId)}"][data-drop-group]`,
  );
  for (let i = 0; i < candidates.length; i++) {
    const el = candidates[i];
    const rect = el.getBoundingClientRect();
    if (rect.height > 0 && clientY >= rect.top && clientY <= rect.bottom) {
      return el.dataset.dropGroup ?? null;
    }
  }
  return null;
}

function isPointInRect(
  x: number,
  y: number,
  rect: { left: number; right: number; top: number; bottom: number },
): boolean {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

function isNonCrossGroupTargetAllowed(
  container: HTMLDivElement,
  clientX: number,
  clientY: number,
  cur: DragStateSnapshot,
): boolean {
  if (!isPointInRect(clientX, clientY, container.getBoundingClientRect())) {
    return false;
  }
  const isPinnedSource = cur.zoneId === "unit:__global__:pin" || cur.zoneId.endsWith(":pin");
  const hit =
    typeof document !== "undefined" && typeof document.elementFromPoint === "function"
      ? (document.elementFromPoint(clientX, clientY) as HTMLElement | null)
      : null;
  if (hit) {
    if (!container.contains(hit)) return false;
    const inPinned = Boolean(hit.closest(".sb-pinned-section"));
    if (isPinnedSource ? !inPinned : inPinned) return false;
    if (cur.kind === "group" && cur.projectId) {
      const projEl = hit.closest<HTMLElement>("[data-project-id]");
      if (!projEl || projEl.dataset.projectId !== cur.projectId) return false;
    }
  } else if (isPinnedSource) {
    const pinnedEl = container.querySelector<HTMLElement>(".sb-pinned-section");
    if (!pinnedEl || !isPointInRect(clientX, clientY, pinnedEl.getBoundingClientRect())) {
      return false;
    }
  } else if (cur.kind === "group" && cur.projectId) {
    const owner = container.querySelector<HTMLElement>(
      `[data-project-id="${escapeAttr(cur.projectId)}"]`,
    );
    if (!owner || !isPointInRect(clientX, clientY, owner.getBoundingClientRect())) {
      return false;
    }
  }
  return true;
}

export function resolveDragTarget(
  container: HTMLDivElement | null,
  clientX: number,
  clientY: number,
  cur: DragStateSnapshot,
): {
  slot: number | null;
  groupEnd: number;
  dropTargetGroup: string | null;
  blockedSameGroup: boolean;
} {
  if (!container) {
    return { slot: null, groupEnd: cur.groupEnd, dropTargetGroup: null, blockedSameGroup: false };
  }

  if (!cur.allowCrossGroup || !cur.projectId) {
    if (cur.canReorderInZone && cur.totalInZone > 1) {
      if (!isNonCrossGroupTargetAllowed(container, clientX, clientY, cur)) {
        return { slot: null, groupEnd: cur.groupEnd, dropTargetGroup: null, blockedSameGroup: false };
      }
      const { slot, groupEnd } = computeZoneDropSlot(container, clientY, cur.zoneId, cur.fromIndex);
      return { slot, groupEnd, dropTargetGroup: null, blockedSameGroup: false };
    }
    return { slot: null, groupEnd: cur.groupEnd, dropTargetGroup: null, blockedSameGroup: false };
  }

  const targetGroup = resolveCrossGroupFromPoint(container, clientX, clientY, cur.projectId);
  if (targetGroup === null) {
    return { slot: null, groupEnd: cur.groupEnd, dropTargetGroup: null, blockedSameGroup: false };
  }

  if (targetGroup !== (cur.sourceGroup ?? "")) {
    return {
      slot: null,
      groupEnd: cur.groupEnd,
      dropTargetGroup: targetGroup,
      blockedSameGroup: false,
    };
  }

  if (cur.canReorderInZone && cur.totalInZone > 1) {
    const { slot, groupEnd } = computeZoneDropSlot(container, clientY, cur.zoneId, cur.fromIndex);
    return { slot, groupEnd, dropTargetGroup: null, blockedSameGroup: false };
  }

  return {
    slot: null,
    groupEnd: cur.groupEnd,
    dropTargetGroup: null,
    blockedSameGroup: true,
  };
}

interface DragCallbacks {
  setDraggingKey: (v: string | null) => void;
  setDraggingZone: (v: string | null) => void;
  setDraggingProjectId: (v: string | null) => void;
  setDraggingSourceGroup: (v: string | null) => void;
  setDropSlot: (v: number | null) => void;
  setDropTargetGroup: (v: string | null) => void;
  dragStateRef: React.MutableRefObject<DragStateSnapshot | null>;
  suppressClickRef: React.MutableRefObject<boolean>;
  autoScrollRafRef: React.MutableRefObject<number | null>;
  activeCleanupRef: React.MutableRefObject<((commit: boolean) => void) | null>;
  applyResolved: (cur: DragStateSnapshot, res: ReturnType<typeof resolveDragTarget>) => void;
}

export function bindDragSession(
  listRef: RefObject<HTMLDivElement | null>,
  cb: DragCallbacks,
): (commit: boolean) => void {
  const stopAutoScroll = () => {
    if (cb.autoScrollRafRef.current !== null) {
      cancelAnimationFrame(cb.autoScrollRafRef.current);
      cb.autoScrollRafRef.current = null;
    }
  };

  const stepAutoScroll = () => {
    const cur = cb.dragStateRef.current;
    const container = listRef.current;
    if (!cur || !cur.active || !container) {
      cb.autoScrollRafRef.current = null;
      return;
    }
    const rect = container.getBoundingClientRect();
    const edge = 28;
    let delta = 0;
    if (cur.lastClientY < rect.top + edge) {
      delta = -Math.max(2, Math.round(((rect.top + edge - cur.lastClientY) / edge) * 9));
    } else if (cur.lastClientY > rect.bottom - edge) {
      delta = Math.max(2, Math.round(((cur.lastClientY - (rect.bottom - edge)) / edge) * 9));
    }
    if (delta !== 0) {
      const prevScroll = container.scrollTop;
      container.scrollTop += delta;
      if (container.scrollTop !== prevScroll) {
        cb.applyResolved(cur, resolveDragTarget(container, cur.lastClientX, cur.lastClientY, cur));
      }
      cb.autoScrollRafRef.current = requestAnimationFrame(stepAutoScroll);
    } else {
      cb.autoScrollRafRef.current = null;
    }
  };

  const onMove = (ev: PointerEvent) => {
    const cur = cb.dragStateRef.current;
    if (!cur) return;
    cur.lastClientX = ev.clientX;
    cur.lastClientY = ev.clientY;
    if (!cur.active) {
      if (Math.hypot(ev.clientX - cur.startX, ev.clientY - cur.startY) < 5) return;
      cur.active = true;
      cb.suppressClickRef.current = true;
      document.body.classList.add("is-dragging-topic");
      window.getSelection()?.removeAllRanges();
      cb.setDraggingKey(cur.key);
      cb.setDraggingZone(cur.zoneId);
      cb.setDraggingProjectId(cur.allowCrossGroup ? cur.projectId : null);
      cb.setDraggingSourceGroup(cur.allowCrossGroup ? cur.sourceGroup : null);
    }
    const container = listRef.current;
    cb.applyResolved(cur, resolveDragTarget(container, ev.clientX, ev.clientY, cur));
    if (container && cb.autoScrollRafRef.current === null) {
      const rect = container.getBoundingClientRect();
      if (ev.clientY < rect.top + 28 || ev.clientY > rect.bottom - 28) {
        cb.autoScrollRafRef.current = requestAnimationFrame(stepAutoScroll);
      }
    }
  };

  const cleanup = (commit: boolean) => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
    window.removeEventListener("blur", onCancel);
    window.removeEventListener("keydown", onKeyDown);
    if (cb.activeCleanupRef.current === cleanup) cb.activeCleanupRef.current = null;
    stopAutoScroll();
    document.body.classList.remove("is-dragging-topic");

    const cur = cb.dragStateRef.current;
    cb.dragStateRef.current = null;
    cb.setDraggingKey(null);
    cb.setDraggingZone(null);
    cb.setDraggingProjectId(null);
    cb.setDraggingSourceGroup(null);
    cb.setDropSlot(null);
    cb.setDropTargetGroup(null);

    if (!cur?.active) return;
    window.setTimeout(() => {
      cb.suppressClickRef.current = false;
    }, 0);
    if (!commit) return;

    if (cur.dropTargetGroup !== null && cur.onCrossGroupDrop) {
      cur.onCrossGroupDrop(cur.dropTargetGroup);
    } else if (cur.dropSlot !== null) {
      cur.onCommit(cur.dropSlot);
    } else if (
      cur.blockedSameGroup &&
      !cur.canReorderInZone &&
      cur.onReorderBlocked &&
      Math.abs(cur.lastClientY - cur.startY) > 16
    ) {
      cur.onReorderBlocked();
    }
  };

  const onUp = (ev: PointerEvent) => {
    const cur = cb.dragStateRef.current;
    if (cur?.active) {
      cur.lastClientX = ev.clientX;
      cur.lastClientY = ev.clientY;
      cb.applyResolved(cur, resolveDragTarget(listRef.current, ev.clientX, ev.clientY, cur));
    }
    cleanup(true);
  };
  const onCancel = () => cleanup(false);
  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      cleanup(false);
    }
  };

  cb.activeCleanupRef.current = cleanup;
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onCancel);
  window.addEventListener("blur", onCancel);
  window.addEventListener("keydown", onKeyDown);
  return cleanup;
}

export function useSidebarDrag(listRef: RefObject<HTMLDivElement | null>) {
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const [draggingZone, setDraggingZone] = useState<string | null>(null);
  const [draggingProjectId, setDraggingProjectId] = useState<string | null>(null);
  const [draggingSourceGroup, setDraggingSourceGroup] = useState<string | null>(null);
  const [dropSlot, setDropSlot] = useState<number | null>(null);
  const [dropTargetGroup, setDropTargetGroup] = useState<string | null>(null);

  const dragStateRef = useRef<DragStateSnapshot | null>(null);
  const suppressClickRef = useRef(false);
  const autoScrollRafRef = useRef<number | null>(null);
  const activeCleanupRef = useRef<((commit: boolean) => void) | null>(null);

  const applyResolved = useCallback(
    (cur: DragStateSnapshot, res: ReturnType<typeof resolveDragTarget>) => {
      cur.groupEnd = res.groupEnd;
      cur.blockedSameGroup = res.blockedSameGroup;
      if (res.slot !== cur.dropSlot) {
        cur.dropSlot = res.slot;
        setDropSlot(res.slot);
      }
      if (res.dropTargetGroup !== cur.dropTargetGroup) {
        cur.dropTargetGroup = res.dropTargetGroup;
        setDropTargetGroup(res.dropTargetGroup);
      }
    },
    [],
  );

  const startZonePointerDrag = useCallback(
    (e: React.PointerEvent<HTMLElement>, opts: StartZoneDragOptions) => {
      if (e.button !== 0) return;
      const canReorderInZone = opts.canReorderInZone ?? true;
      const allowCrossGroup = opts.allowCrossGroup ?? false;
      const canEverReorder = canReorderInZone && opts.totalInZone > 1;
      const canNotifyBlocked = !canReorderInZone && opts.totalInZone > 1 && Boolean(opts.onReorderBlocked);
      if (!canEverReorder && !allowCrossGroup && !canNotifyBlocked) return;

      const target = e.target as HTMLElement | null;
      const blocked = target?.closest("button, input, .topic-row-actions, .tg-more");
      if (blocked && blocked !== e.currentTarget) return;

      activeCleanupRef.current?.(false);

      dragStateRef.current = {
        kind: opts.kind,
        zoneId: opts.zoneId,
        key: opts.key,
        fromIndex: opts.fromIndex,
        totalInZone: opts.totalInZone,
        groupEnd: opts.totalInZone - 1,
        dropSlot: null,
        projectId: opts.projectId ?? null,
        sourceGroup: opts.sourceGroup ?? null,
        dropTargetGroup: null,
        blockedSameGroup: false,
        canReorderInZone,
        allowCrossGroup,
        startX: e.clientX,
        startY: e.clientY,
        lastClientX: e.clientX,
        lastClientY: e.clientY,
        active: false,
        onCommit: opts.onCommit,
        onCrossGroupDrop: opts.onCrossGroupDrop,
        onReorderBlocked: opts.onReorderBlocked,
      };

      bindDragSession(listRef, {
        setDraggingKey,
        setDraggingZone,
        setDraggingProjectId,
        setDraggingSourceGroup,
        setDropSlot,
        setDropTargetGroup,
        dragStateRef,
        suppressClickRef,
        autoScrollRafRef,
        activeCleanupRef,
        applyResolved,
      });
    },
    [applyResolved, listRef],
  );

  useEffect(() => {
    return () => {
      activeCleanupRef.current?.(false);
    };
  }, []);

  return {
    draggingKey,
    draggingZone,
    draggingProjectId,
    draggingSourceGroup,
    dropSlot,
    dropTargetGroup,
    dragStateRef,
    suppressClickRef,
    startZonePointerDrag,
  };
}
