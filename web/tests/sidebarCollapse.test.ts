import assert from "node:assert/strict";
import test from "node:test";
import { isSidebarShortcut, readSidebarCollapsed, writeSidebarCollapsed } from "../src/lib/sidebarCollapse.ts";

test("collapsed state is remembered and defaults to expanded without usable storage", () => {
  const items = new Map<string, string>();
  const storage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
  assert.equal(readSidebarCollapsed(storage), false);
  writeSidebarCollapsed(true, storage);
  assert.equal(readSidebarCollapsed(storage), true);
  writeSidebarCollapsed(false, storage);
  assert.equal(readSidebarCollapsed(storage), false);

  const blocked = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
  assert.equal(readSidebarCollapsed(blocked), false);
  assert.doesNotThrow(() => writeSidebarCollapsed(true, blocked));
});

test("sidebar shortcut leaves caret movement, terminals and the quick browser shortcut alone", () => {
  const press = (over: Partial<Parameters<typeof isSidebarShortcut>[0]>) => ({
    key: "b", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, defaultPrevented: false, ...over,
  });
  const cmd = press({ metaKey: true });
  const ctrl = press({ ctrlKey: true });
  const cases: [string, ReturnType<typeof press>, boolean, boolean, boolean][] = [
    ["macOS Cmd+B", cmd, false, true, true],
    ["macOS Cmd+B in a terminal", cmd, true, true, true],
    ["macOS Ctrl+B moves the caret", ctrl, false, true, false],
    ["Windows Ctrl+B", ctrl, false, false, true],
    ["Windows Ctrl+B in a terminal", ctrl, true, false, false],
    ["Windows Win+B", cmd, false, false, false],
    ["Caps Lock", press({ metaKey: true, key: "B" }), false, true, true],
    ["Cmd+Shift+B opens the quick browser", press({ metaKey: true, shiftKey: true }), false, true, false],
    ["held key", press({ metaKey: true, repeat: true }), false, true, false],
    ["handled elsewhere", press({ metaKey: true, defaultPrevented: true }), false, true, false],
    ["plain b", press({}), false, true, false],
  ];
  for (const [name, event, inTerminal, isMac, expected] of cases) {
    assert.equal(isSidebarShortcut(event, inTerminal, isMac), expected, name);
  }
});
