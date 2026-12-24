import assert from "node:assert/strict";
import test from "node:test";
import {
  computeAnchorMenuPoint,
  computeVerticalFocusIndex,
  isContextMenuShortcut,
  resolveTopicRowKeyAction,
} from "../src/lib/sidebarKeyboard.ts";

test("computeVerticalFocusIndex handles wrapping menus and bounded topic lists", () => {
  assert.equal(computeVerticalFocusIndex(0, 3, "ArrowDown", true), 1);
  assert.equal(computeVerticalFocusIndex(2, 3, "ArrowDown", true), 0);
  assert.equal(computeVerticalFocusIndex(0, 3, "ArrowUp", true), 2);
  assert.equal(computeVerticalFocusIndex(-1, 3, "ArrowDown", true), 0);
  assert.equal(computeVerticalFocusIndex(-1, 3, "ArrowUp", true), 2);

  assert.equal(computeVerticalFocusIndex(2, 3, "ArrowDown", false), 2);
  assert.equal(computeVerticalFocusIndex(0, 3, "ArrowUp", false), 0);
  assert.equal(computeVerticalFocusIndex(1, 3, "Home", false), 0);
  assert.equal(computeVerticalFocusIndex(1, 3, "End", false), 2);
  assert.equal(computeVerticalFocusIndex(0, 0, "ArrowDown", true), null);
});

test("resolveTopicRowKeyAction covers selection, list navigation, tree expand/collapse, menu trigger, and rename safety", () => {
  assert.equal(
    resolveTopicRowKeyAction({ key: "Enter", isSelfTarget: true, isRenaming: false }),
    "select",
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: " ", isSelfTarget: true, isRenaming: false }),
    "select",
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: "ArrowDown", isSelfTarget: true, isRenaming: false }),
    "next",
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: "ArrowUp", isSelfTarget: true, isRenaming: false }),
    "prev",
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: "Home", isSelfTarget: true, isRenaming: false }),
    "first",
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: "End", isSelfTarget: true, isRenaming: false }),
    "last",
  );
  assert.equal(
    resolveTopicRowKeyAction({
      key: "ArrowRight",
      isSelfTarget: true,
      isRenaming: false,
      hasChildren: true,
      collapsed: true,
    }),
    "expand",
  );
  assert.equal(
    resolveTopicRowKeyAction({
      key: "ArrowLeft",
      isSelfTarget: true,
      isRenaming: false,
      hasChildren: true,
      collapsed: false,
    }),
    "collapse",
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: "F10", shiftKey: true, isSelfTarget: true, isRenaming: false }),
    "context-menu",
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: "ContextMenu", isSelfTarget: true, isRenaming: false }),
    "context-menu",
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: "Escape", isSelfTarget: false, isRenaming: false }),
    "focus-row",
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: "Enter", isSelfTarget: false, isRenaming: false }),
    null,
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: "Enter", isSelfTarget: true, isRenaming: true }),
    null,
  );
  assert.equal(isContextMenuShortcut({ key: "F10", shiftKey: false }), false);
  assert.equal(isContextMenuShortcut({ key: "F10", shiftKey: true, ctrlKey: true }), false);
});

test("computeAnchorMenuPoint positions menu cleanly from button or row rect", () => {
  const rect = { left: 20, right: 240, top: 100, bottom: 130, width: 220, height: 30 };
  assert.deepEqual(computeAnchorMenuPoint(rect, "button"), { x: 20, y: 134 });
  assert.deepEqual(computeAnchorMenuPoint(rect, "row"), { x: 163, y: 128 });
});
