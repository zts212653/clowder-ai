import assert from "node:assert/strict";
import test from "node:test";
import {
  applyHistoryRedo,
  applyHistoryUndo,
  classifyInputEdit,
  createEditorHistory,
  matchHistoryShortcut,
  recordHistoryEdit,
} from "../src/lib/editorHistory.ts";

test("paste into empty or non-empty editor can be undone and redone with exact selection", () => {
  let state = createEditorHistory();
  let cur = { text: "", start: 0, end: 0 };

  // Paste into empty input
  const pasted = { text: "hello\nworld", start: 11, end: 11 };
  state = recordHistoryEdit(state, cur, pasted, "discrete", 1000);
  cur = pasted;

  // Replace selected range via second paste
  const beforeSecondPaste = { text: cur.text, start: 6, end: 11 };
  const afterSecondPaste = { text: "hello\nclowder", start: 13, end: 13 };
  state = recordHistoryEdit(state, beforeSecondPaste, afterSecondPaste, "discrete", 1200);
  cur = afterSecondPaste;

  // First Ctrl+Z restores pre-paste text AND selection ("world")
  const undo1 = applyHistoryUndo(state, cur);
  assert.ok(undo1);
  assert.deepEqual(undo1.snapshot, { text: "hello\nworld", start: 6, end: 11 });
  state = undo1.nextState;
  cur = undo1.snapshot;

  // Second Ctrl+Z reverts to empty input
  const undo2 = applyHistoryUndo(state, cur);
  assert.ok(undo2);
  assert.deepEqual(undo2.snapshot, { text: "", start: 0, end: 0 });
  state = undo2.nextState;
  cur = undo2.snapshot;

  // Further Ctrl+Z on empty stack is a no-op
  assert.equal(applyHistoryUndo(state, cur), null);

  // Ctrl+Y / Ctrl+Shift+Z redoes both pastes in order
  const redo1 = applyHistoryRedo(state, cur);
  assert.ok(redo1);
  assert.deepEqual(redo1.snapshot, { text: "hello\nworld", start: 6, end: 11 });
  state = redo1.nextState;
  cur = redo1.snapshot;

  const redo2 = applyHistoryRedo(state, cur);
  assert.ok(redo2);
  assert.deepEqual(redo2.snapshot, { text: "hello\nclowder", start: 13, end: 13 });
  assert.equal(applyHistoryRedo(redo2.nextState, redo2.snapshot), null);
});

test("rapid contiguous typing coalesces while paste, pause, cursor jump, and direction switch start new steps", () => {
  let state = createEditorHistory();
  // Type "abc" rapidly within coalesce window
  state = recordHistoryEdit(state, { text: "", start: 0, end: 0 }, { text: "a", start: 1, end: 1 }, "insert", 100);
  state = recordHistoryEdit(state, { text: "a", start: 1, end: 1 }, { text: "ab", start: 2, end: 2 }, "insert", 250);
  state = recordHistoryEdit(state, { text: "ab", start: 2, end: 2 }, { text: "abc", start: 3, end: 3 }, "insert", 400);
  assert.equal(state.undoStack.length, 1);

  // Paste immediately after typing MUST NOT coalesce into the typing batch
  state = recordHistoryEdit(
    state,
    { text: "abc", start: 3, end: 3 },
    { text: "abcXYZ", start: 6, end: 6 },
    "discrete",
    450,
  );
  assert.equal(state.undoStack.length, 2);

  // Typing immediately after paste starts a fresh batch
  state = recordHistoryEdit(
    state,
    { text: "abcXYZ", start: 6, end: 6 },
    { text: "abcXYZ!", start: 7, end: 7 },
    "insert",
    500,
  );
  assert.equal(state.undoStack.length, 3);

  // Pause longer than coalesce window starts a fresh batch
  state = recordHistoryEdit(
    state,
    { text: "abcXYZ!", start: 7, end: 7 },
    { text: "abcXYZ!?", start: 8, end: 8 },
    "insert",
    2000,
  );
  assert.equal(state.undoStack.length, 4);

  // Cursor jump to position 0 starts a fresh batch even within coalesce window
  state = recordHistoryEdit(
    state,
    { text: "abcXYZ!?", start: 0, end: 0 },
    { text: ">abcXYZ!?", start: 1, end: 1 },
    "insert",
    2100,
  );
  assert.equal(state.undoStack.length, 5);

  // Switching from insert to delete starts a fresh batch
  state = recordHistoryEdit(
    state,
    { text: ">abcXYZ!?", start: 1, end: 1 },
    { text: "abcXYZ!?", start: 0, end: 0 },
    "delete",
    2200,
  );
  assert.equal(state.undoStack.length, 6);
});

test("editing after undo clears redo stack and does not coalesce with earlier edits", () => {
  let state = createEditorHistory();
  state = recordHistoryEdit(state, { text: "", start: 0, end: 0 }, { text: "first", start: 5, end: 5 }, "discrete", 100);
  const undone = applyHistoryUndo(state, { text: "first", start: 5, end: 5 });
  assert.ok(undone);
  assert.equal(undone.nextState.redoStack.length, 1);

  const afterNewEdit = recordHistoryEdit(
    undone.nextState,
    { text: "", start: 0, end: 0 },
    { text: "s", start: 1, end: 1 },
    "insert",
    200,
  );
  assert.equal(afterNewEdit.redoStack.length, 0);
  assert.equal(afterNewEdit.undoStack.length, 1);
});

test("history stack respects maxEntries bound", () => {
  let state = createEditorHistory();
  for (let i = 0; i < 5; i++) {
    state = recordHistoryEdit(
      state,
      { text: `v${i}`, start: 2, end: 2 },
      { text: `v${i + 1}`, start: 2, end: 2 },
      "discrete",
      i * 1000,
      3,
    );
  }
  assert.deepEqual(
    state.undoStack.map((s) => s.text),
    ["v2", "v3", "v4"],
  );
});

test("classifyInputEdit distinguishes single-char typing/deletion from discrete edits", () => {
  assert.equal(
    classifyInputEdit({ text: "ab", start: 2, end: 2 }, { text: "abc", start: 3, end: 3 }),
    "insert",
  );
  assert.equal(
    classifyInputEdit({ text: "ab", start: 2, end: 2 }, { text: "ab\n", start: 3, end: 3 }),
    "discrete",
  );
  // Backspace
  assert.equal(
    classifyInputEdit({ text: "abc", start: 3, end: 3 }, { text: "ab", start: 2, end: 2 }),
    "delete",
  );
  // Forward Delete
  assert.equal(
    classifyInputEdit({ text: "abc", start: 1, end: 1 }, { text: "ac", start: 1, end: 1 }),
    "delete",
  );
  // Replacing a selection is always discrete
  assert.equal(
    classifyInputEdit({ text: "abc", start: 1, end: 2 }, { text: "axc", start: 2, end: 2 }),
    "discrete",
  );
  // IME phrase commit (multi-char insert) is discrete
  assert.equal(
    classifyInputEdit({ text: "", start: 0, end: 0 }, { text: "你好世界", start: 4, end: 4 }),
    "discrete",
  );
});

test("matchHistoryShortcut handles Windows, Linux, and macOS undo/redo bindings safely", () => {
  const base = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };
  // Windows / Linux
  assert.equal(matchHistoryShortcut({ ...base, ctrlKey: true, key: "z" }), "undo");
  assert.equal(matchHistoryShortcut({ ...base, ctrlKey: true, key: "Z" }), "undo");
  assert.equal(matchHistoryShortcut({ ...base, ctrlKey: true, shiftKey: true, key: "Z" }), "redo");
  assert.equal(matchHistoryShortcut({ ...base, ctrlKey: true, key: "y" }), "redo");
  assert.equal(matchHistoryShortcut({ ...base, ctrlKey: true, key: "Y" }), "redo");
  // macOS
  assert.equal(matchHistoryShortcut({ ...base, metaKey: true, key: "z" }), "undo");
  assert.equal(matchHistoryShortcut({ ...base, metaKey: true, shiftKey: true, key: "z" }), "redo");
  assert.equal(matchHistoryShortcut({ ...base, metaKey: true, key: "y" }), null);
  // Non-matching / AltGr
  assert.equal(matchHistoryShortcut({ ...base, ctrlKey: true, altKey: true, key: "z" }), null);
  assert.equal(matchHistoryShortcut({ ...base, ctrlKey: true, metaKey: true, key: "z" }), null);
  assert.equal(matchHistoryShortcut({ ...base, key: "z" }), null);
  assert.equal(matchHistoryShortcut({ ...base, ctrlKey: true, shiftKey: true, key: "y" }), null);
});
