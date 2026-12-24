import assert from "node:assert/strict";
import test from "node:test";
import { defaultFonts, getFonts, readFonts, setFonts } from "../src/lib/fontPrefs.ts";

test("font preferences round, clamp and recover each invalid field independently", () => {
  let raw = "{";
  const storage = {
    getItem: () => raw,
    setItem: (_: string, value: string) => { raw = value; },
    removeItem: () => { raw = ""; },
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  Object.defineProperty(globalThis, "document", {
    configurable: true, value: { documentElement: { style: { setProperty() {} } } },
  });
  assert.deepEqual(readFonts(), { ui: 14, content: 15 });
  raw = '{"ui":"18","content":18.6}';
  assert.deepEqual(readFonts(), { ui: 14, content: 19 });
  setFonts({ ui: 30, content: 8 });
  assert.deepEqual(readFonts(), { ui: 18, content: 12 });
  setFonts({ ui: 2, content: 35 });
  assert.deepEqual(readFonts(), { ui: 12, content: 22 });
  setFonts(defaultFonts);
  assert.equal(raw, "");
  storage.setItem = () => { throw new Error("disabled"); };
  setFonts({ ui: 16, content: 20 });
  assert.deepEqual(getFonts(), { ui: 16, content: 20 });
});