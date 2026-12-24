import assert from "node:assert/strict";
import test from "node:test";
import {
  bindDragSession,
  resolveDragTarget,
  type DragStateSnapshot,
} from "../src/components/sidebar/useSidebarDrag.ts";

type Rect = { left: number; right: number; top: number; bottom: number; height: number; width: number };

function makeRect(left: number, top: number, width: number, height: number): Rect {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function makeFakeElement(opts: {
  dataset?: Record<string, string>;
  rect: Rect;
  closest?: (sel: string) => unknown;
  querySelectorAll?: (sel: string) => unknown[];
  querySelector?: (sel: string) => unknown;
  contains?: (el: unknown) => boolean;
}) {
  return {
    dataset: opts.dataset ?? {},
    getBoundingClientRect: () => opts.rect,
    closest: opts.closest ?? (() => null),
    querySelectorAll: opts.querySelectorAll ?? (() => []),
    querySelector: opts.querySelector ?? (() => null),
    contains: opts.contains ?? (() => true),
  };
}

function makeDragState(overrides: Partial<DragStateSnapshot> = {}): DragStateSnapshot {
  return {
    kind: "group",
    zoneId: "group:p1",
    key: "p1::g::A",
    fromIndex: 0,
    totalInZone: 3,
    groupEnd: 2,
    dropSlot: null,
    projectId: "p1",
    sourceGroup: null,
    dropTargetGroup: null,
    blockedSameGroup: false,
    canReorderInZone: true,
    allowCrossGroup: false,
    startX: 100,
    startY: 110,
    lastClientX: 100,
    lastClientY: 110,
    active: true,
    onCommit: () => {},
    ...overrides,
  };
}

function withFakeGlobals(
  hitFn: (x: number, y: number) => unknown,
  fn: (win: FakeWindow) => void,
) {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;

  const classes = new Set<string>();
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  const win: FakeWindow = {
    listeners,
    addEventListener(type: string, cb: (ev: unknown) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    },
    removeEventListener(type: string, cb: (ev: unknown) => void) {
      listeners.get(type)?.delete(cb);
    },
    dispatch(type: string, ev: unknown) {
      for (const cb of [...(listeners.get(type) ?? [])]) cb(ev);
    },
    getSelection: () => ({ removeAllRanges() {} }),
    setTimeout: (cb: () => void) => {
      cb();
      return 1;
    },
  };

  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      elementFromPoint: hitFn,
      body: {
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          has: (c: string) => classes.has(c),
        },
      },
    },
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: win });
  Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: () => 1 });
  Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: () => {} });

  try {
    fn(win);
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: prevDoc });
    Object.defineProperty(globalThis, "window", { configurable: true, value: prevWin });
    Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: prevRaf });
    Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: prevCaf });
  }
}

interface FakeWindow {
  listeners: Map<string, Set<(ev: unknown) => void>>;
  addEventListener: (type: string, cb: (ev: unknown) => void) => void;
  removeEventListener: (type: string, cb: (ev: unknown) => void) => void;
  dispatch: (type: string, ev: unknown) => void;
  getSelection: () => { removeAllRanges: () => void };
  setTimeout: (cb: () => void) => number;
}

test("manual group drag rejects outside-list, pinned-section, and other-project drops", () => {
  const rows = [
    makeFakeElement({ rect: makeRect(10, 100, 200, 30) }),
    makeFakeElement({ rect: makeRect(10, 130, 200, 30) }),
    makeFakeElement({ rect: makeRect(10, 160, 200, 30) }),
  ];
  const proj1 = makeFakeElement({ dataset: { projectId: "p1" }, rect: makeRect(0, 90, 220, 120) });
  const proj2 = makeFakeElement({ dataset: { projectId: "p2" }, rect: makeRect(0, 220, 220, 120) });
  const pinned = makeFakeElement({ rect: makeRect(0, 0, 220, 80) });
  const inP1 = makeFakeElement({
    rect: makeRect(10, 175, 200, 30),
    closest: (sel) => (sel === "[data-project-id]" ? proj1 : null),
  });
  const inP2 = makeFakeElement({
    rect: makeRect(10, 250, 200, 30),
    closest: (sel) => (sel === "[data-project-id]" ? proj2 : null),
  });
  const inPinned = makeFakeElement({
    rect: makeRect(10, 30, 200, 30),
    closest: (sel) => (sel === ".sb-pinned-section" ? pinned : null),
  });
  const container = makeFakeElement({
    rect: makeRect(0, 0, 220, 400),
    querySelectorAll: () => rows,
    contains: (el) => el === inP1 || el === inP2 || el === inPinned,
  }) as unknown as HTMLDivElement;

  const cur = makeDragState({ kind: "group", projectId: "p1", fromIndex: 0, totalInZone: 3 });

  // Inside owning project p1 near bottom -> slot 3.
  withFakeGlobals(() => inP1, () => {
    const res = resolveDragTarget(container, 100, 185, cur);
    assert.equal(res.slot, 3);
  });

  // Inside another project p2 -> cleared slot (must NOT reorder p1).
  withFakeGlobals(() => inP2, () => {
    const res = resolveDragTarget(container, 100, 260, cur);
    assert.equal(res.slot, null);
  });

  // Inside pinned section -> cleared slot.
  withFakeGlobals(() => inPinned, () => {
    const res = resolveDragTarget(container, 100, 30, cur);
    assert.equal(res.slot, null);
  });

  // Outside sidebar (e.g., chat pane at 990, 875) -> cleared slot.
  withFakeGlobals(() => null, () => {
    const res = resolveDragTarget(container, 990, 875, cur);
    assert.equal(res.slot, null);
  });
});

test("cross-group drag enforces mutual exclusion with same-zone reorder and blocks cross-project", () => {
  const proj1 = makeFakeElement({ dataset: { projectId: "p1" }, rect: makeRect(0, 0, 220, 300) });
  const proj2 = makeFakeElement({ dataset: { projectId: "p2" }, rect: makeRect(0, 310, 220, 200) });
  const dropB = makeFakeElement({
    dataset: { dropProject: "p1", dropGroup: "B" },
    rect: makeRect(10, 120, 200, 60),
    closest: (sel) => (sel === "[data-project-id]" ? proj1 : sel === "[data-drop-group]" ? dropB : null),
  });
  const dropA = makeFakeElement({
    dataset: { dropProject: "p1", dropGroup: "A" },
    rect: makeRect(10, 20, 200, 90),
    closest: (sel) => (sel === "[data-project-id]" ? proj1 : sel === "[data-drop-group]" ? dropA : null),
  });
  const inP2 = makeFakeElement({
    dataset: { dropProject: "p2", dropGroup: "X" },
    rect: makeRect(10, 330, 200, 60),
    closest: (sel) => (sel === "[data-project-id]" ? proj2 : sel === "[data-drop-group]" ? inP2 : null),
  });
  const unitRows = [
    makeFakeElement({ rect: makeRect(10, 20, 200, 30) }),
    makeFakeElement({ rect: makeRect(10, 50, 200, 30) }),
    makeFakeElement({ rect: makeRect(10, 80, 200, 30) }),
  ];
  const container = makeFakeElement({
    rect: makeRect(0, 0, 220, 520),
    querySelectorAll: () => unitRows,
    contains: (el) => el === dropA || el === dropB || el === inP2,
  }) as unknown as HTMLDivElement;

  const base = makeDragState({
    kind: "unit",
    zoneId: "unit:p1:g:A",
    projectId: "p1",
    sourceGroup: "A",
    allowCrossGroup: true,
    canReorderInZone: false,
    fromIndex: 0,
    totalInZone: 3,
  });

  // Same project, different group -> sets dropTargetGroup, clears slot.
  withFakeGlobals(() => dropB, () => {
    const res = resolveDragTarget(container, 100, 140, base);
    assert.equal(res.dropTargetGroup, "B");
    assert.equal(res.slot, null);
    assert.equal(res.blockedSameGroup, false);
  });

  // Same project, same group, activity sort -> marks blockedSameGroup, no slot or cross-group.
  withFakeGlobals(() => dropA, () => {
    const res = resolveDragTarget(container, 100, 95, base);
    assert.equal(res.dropTargetGroup, null);
    assert.equal(res.slot, null);
    assert.equal(res.blockedSameGroup, true);
  });

  // Same project, same group, manual sort -> computes slot, clears dropTargetGroup.
  withFakeGlobals(() => dropA, () => {
    const res = resolveDragTarget(container, 100, 95, { ...base, canReorderInZone: true });
    assert.equal(res.dropTargetGroup, null);
    assert.equal(res.slot, 3);
    assert.equal(res.blockedSameGroup, false);
  });

  // Different project -> clears everything (no blocked prompt either!).
  withFakeGlobals(() => inP2, () => {
    const res = resolveDragTarget(container, 100, 350, base);
    assert.equal(res.dropTargetGroup, null);
    assert.equal(res.slot, null);
    assert.equal(res.blockedSameGroup, false);
  });
});

test("pointerup re-resolves final coordinates and Escape/pointercancel/blur never commit", () => {
  const rows = [
    makeFakeElement({ rect: makeRect(10, 100, 200, 30) }),
    makeFakeElement({ rect: makeRect(10, 130, 200, 30) }),
    makeFakeElement({ rect: makeRect(10, 160, 200, 30) }),
  ];
  const container = makeFakeElement({
    rect: makeRect(0, 0, 220, 400),
    querySelectorAll: () => rows,
  }) as unknown as HTMLDivElement;

  const makeCb = (dragStateRef: { current: DragStateSnapshot | null }) => ({
    setDraggingKey: () => {},
    setDraggingZone: () => {},
    setDraggingProjectId: () => {},
    setDraggingSourceGroup: () => {},
    setDropSlot: () => {},
    setDropTargetGroup: () => {},
    dragStateRef,
    suppressClickRef: { current: false },
    autoScrollRafRef: { current: null as number | null },
    activeCleanupRef: { current: null as ((commit: boolean) => void) | null },
    applyResolved: (cur: DragStateSnapshot, res: ReturnType<typeof resolveDragTarget>) => {
      cur.groupEnd = res.groupEnd;
      cur.blockedSameGroup = res.blockedSameGroup;
      cur.dropSlot = res.slot;
      cur.dropTargetGroup = res.dropTargetGroup;
    },
  });

  // 1) pointerup uses final coordinates (out-of-bounds clears stale cached slot 3).
  withFakeGlobals(() => null, (win) => {
    let committed: number | null = null;
    const ref = {
      current: makeDragState({
        kind: "project",
        projectId: null,
        dropSlot: 3, // stale cached slot
        onCommit: (slot) => {
          committed = slot;
        },
      }),
    };
    bindDragSession({ current: container }, makeCb(ref));
    win.dispatch("pointerup", { clientX: 990, clientY: 875 });
    assert.equal(committed, null);
    assert.equal(ref.current, null);
    assert.equal(win.listeners.get("pointermove")?.size ?? 0, 0);
  });

  // 2) Escape, pointercancel, and blur never commit even with valid cached slot.
  for (const cancelEvent of [
    { type: "keydown", payload: { key: "Escape", preventDefault() {} } },
    { type: "pointercancel", payload: {} },
    { type: "blur", payload: {} },
  ]) {
    withFakeGlobals(() => null, (win) => {
      let committed = false;
      const ref = {
        current: makeDragState({
          dropSlot: 2,
          onCommit: () => {
            committed = true;
          },
        }),
      };
      bindDragSession({ current: container }, makeCb(ref));
      win.dispatch(cancelEvent.type, cancelEvent.payload);
      assert.equal(committed, false, `${cancelEvent.type} must not commit`);
      assert.equal(ref.current, null);
      assert.equal(win.listeners.get("pointerup")?.size ?? 0, 0);
    });
  }
});

test("pinned section drag allows intra-section reorder and rejects drops into regular list", () => {
  const pinRows = [
    makeFakeElement({ rect: makeRect(10, 10, 200, 30) }),
    makeFakeElement({ rect: makeRect(10, 40, 200, 30) }),
    makeFakeElement({ rect: makeRect(10, 70, 200, 30) }),
  ];
  const pinnedEl = makeFakeElement({ rect: makeRect(0, 10, 220, 90) });
  const inPinned = makeFakeElement({
    rect: makeRect(10, 50, 200, 30),
    closest: (sel) => (sel === ".sb-pinned-section" ? pinnedEl : null),
  });
  const inRegular = makeFakeElement({
    rect: makeRect(10, 150, 200, 30),
    closest: () => null,
  });
  const container = makeFakeElement({
    rect: makeRect(0, 0, 220, 400),
    querySelectorAll: () => pinRows,
    querySelector: (sel) => (sel === ".sb-pinned-section" ? pinnedEl : null),
    contains: (el) => el === inPinned || el === inRegular,
  }) as unknown as HTMLDivElement;

  const pinDrag = makeDragState({
    kind: "unit",
    zoneId: "unit:__global__:pin",
    key: "global::pin::p1",
    projectId: null,
    fromIndex: 0,
    totalInZone: 3,
    canReorderInZone: true,
    allowCrossGroup: false,
  });

  // Pinned source dragged below second pinned row -> valid slot 2.
  withFakeGlobals(() => inPinned, () => {
    const res = resolveDragTarget(container, 100, 62, pinDrag);
    assert.equal(res.slot, 2);
  });

  // Pinned source dragged into regular topic list -> cleared slot (no mis-reorder).
  withFakeGlobals(() => inRegular, () => {
    const res = resolveDragTarget(container, 100, 160, pinDrag);
    assert.equal(res.slot, null);
  });

  // Non-pinned source dragged into pinned section -> cleared slot.
  const regularDrag = makeDragState({
    kind: "unit",
    zoneId: "unit:__all__:unpin",
    key: "__all__::t1",
    projectId: null,
    fromIndex: 0,
    totalInZone: 3,
    canReorderInZone: true,
    allowCrossGroup: false,
  });
  withFakeGlobals(() => inPinned, () => {
    const res = resolveDragTarget(container, 100, 62, regularDrag);
    assert.equal(res.slot, null);
  });
});
