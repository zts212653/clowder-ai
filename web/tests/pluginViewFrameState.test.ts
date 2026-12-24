import assert from "node:assert/strict";
import test from "node:test";
import { handlePluginState } from "../src/lib/pluginState.ts";
const LIMIT = 131072, key = (id: string) => `clowder.plugin.state.${id}`;
const INVALID = "状态数据无效或超过 128 KiB", UNAVAILABLE = "本地存储不可用", UNSUPPORTED = "当前挂点不支持该操作";
let store = new Map<string, string>();
const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v),
  removeItem: (k: string) => store.delete(k) };
const install = () => Object.defineProperty(globalThis, "localStorage", { get: () => storage, configurable: true });
function useStorage(initial: Record<string, string> = {}) { store = new Map(Object.entries(initial)); install(); }
function send(intent: string, mode: string, pluginId: string, data: Record<string, unknown> = {}) {
  const replies: { ok: boolean; result: unknown }[] = [];
  handlePluginState({ intent, ...data }, mode, pluginId, (ok, result) => replies.push({ ok, result }));
  return replies.length === 1 ? replies[0] : assert.fail(`${replies.length} replies`);
}
const rep = (ok: boolean, result: unknown = null) => ({ ok, result });
test("state intents read, write, clear and isolate host-bound pluginIds", () => {
  useStorage();
  const forged = { key: key("feedback"), storageKey: key("feedback"), pluginId: "feedback", mode: "content_provider" };
  assert.deepEqual(send("writePluginState", "composer_toolbar", "quick-phrases", { ...forged, value: "你好" }), rep(true));
  assert.deepEqual(send("writePluginState", "sidebar_nav", "feedback", { ...forged, value: "draft" }), rep(true));
  assert.deepEqual(send("readPluginState", "composer_toolbar", "quick-phrases", forged), rep(true, { value: "你好" }));
  assert.deepEqual(send("readPluginState", "sidebar_nav", "feedback", forged), rep(true, { value: "draft" }));
  assert.deepEqual([...store], [[key("quick-phrases"), "你好"], [key("feedback"), "draft"]]);
  assert.deepEqual(send("writePluginState", "sidebar_nav", "quick-phrases", { value: "" }), rep(true));
  assert.deepEqual(send("readPluginState", "composer_toolbar", "quick-phrases"), rep(true, { value: "" }));
  assert.deepEqual(send("writePluginState", "composer_toolbar", "quick-phrases", { value: null }), rep(true));
  assert.deepEqual(send("readPluginState", "composer_toolbar", "quick-phrases"), rep(true, { value: null }));
});
test("content_provider, unknown modes, invalid values and storage errors reject safely", () => {
  Object.defineProperty(globalThis, "localStorage", { get() { throw new Error("unexpected"); }, configurable: true });
  const calls = [["readPluginState"], ["writePluginState", "x"], ["writePluginState", null]] as const;
  for (const mode of ["content_provider", "future_slot"]) for (const [intent, value] of calls)
    assert.deepEqual(send(intent, mode, "genoffice", { value }), rep(false, UNSUPPORTED));
  useStorage({ [key("p")]: "keep" });
  for (const data of [{}, { value: undefined }, { value: 42 }, { value: true }, { value: { x: 1 } }, { value: ["a"] }])
    assert.deepEqual(send("writePluginState", "composer_toolbar", "p", data), rep(false, INVALID));
  for (const [method, value] of [["getItem", "new"], ["setItem", "new"], ["removeItem", null]] as const) {
    const original = storage[method]; storage[method] = () => { throw new Error("denied"); };
    assert.deepEqual(send(method === "getItem" ? "readPluginState" : "writePluginState", "composer_toolbar", "p", { value }), rep(false, UNAVAILABLE));
    storage[method] = original;
  }
  assert.equal(store.get(key("p")), "keep");
  Object.defineProperty(globalThis, "localStorage", { get() { throw new Error("blocked"); }, configurable: true });
  for (const [intent, value] of [["readPluginState", null], ["writePluginState", "new"], ["writePluginState", null]] as const)
    assert.deepEqual(send(intent, "composer_toolbar", "p", { value }), rep(false, UNAVAILABLE));
});
test("UTF-8 values enforce the exact 128 KiB byte limit and preserve the old value", () => {
  useStorage();
  const exact = "中".repeat(43690) + "ab", over = "中".repeat(43691), two = "é".repeat(65536), ascii = "a".repeat(LIMIT);
  for (const value of [exact, two, ascii]) assert.deepEqual([send("writePluginState", "composer_toolbar", "p", { value }), store.get(key("p"))], [rep(true), value]);
  for (const value of [over, two + "a", "a".repeat(LIMIT + 1)])
    assert.deepEqual(send("writePluginState", "composer_toolbar", "p", { value }), rep(false, INVALID));
  assert.equal(store.get(key("p")), ascii);
});
