import assert from "node:assert/strict";
import test from "node:test";
import { handlePluginCopyText } from "../src/lib/pluginCopyText.ts";

type Reply = { ok: boolean; result: unknown };
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
function useNavigator(value: unknown) {
  Object.defineProperty(globalThis, "navigator", { value, configurable: true, writable: true });
}
async function send(text: unknown): Promise<Reply[]> {
  const replies: Reply[] = [];
  await handlePluginCopyText({ intent: "copyText", text }, (ok, result) => replies.push({ ok, result }));
  return replies;
}
const isChineseError = (replies: Reply[]) => {
  assert.equal(replies.length, 1);
  assert.equal(replies[0].ok, false);
  assert.equal(typeof replies[0].result, "string");
  assert.match(replies[0].result as string, /[\u4e00-\u9fff]/);
};

test("copyText enforces exact 1..32768 JS length and copies original text once", async (t) => {
  const copied: string[] = [];
  let read = false;
  useNavigator({ clipboard: {
    writeText: async (value: string) => { copied.push(value); },
    readText: async () => { read = true; return "secret"; },
  } });
  t.after(() => {
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else delete (globalThis as { navigator?: unknown }).navigator;
  });
  const prefix = "  中文\n\t";
  const atLimit = prefix + "a".repeat(32768 - prefix.length);
  assert.equal(atLimit.length, 32768);
  assert.deepEqual(await send(atLimit), [{ ok: true, result: null }]);
  assert.deepEqual(copied, [atLimit]);
  const raw = "  保留空白\n末尾  ";
  assert.deepEqual(await send(raw), [{ ok: true, result: null }]);
  assert.deepEqual(copied, [atLimit, raw]);
  for (const invalid of [undefined, null, 42, true, {}, ["a"], "", "a".repeat(32769)]) {
    isChineseError(await send(invalid));
  }
  assert.equal(copied.length, 2);
  assert.equal(read, false);
});

test("copyText rejects unavailable clipboard, sync throws, and rejections without leaking details", async (t) => {
  t.after(() => {
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else delete (globalThis as { navigator?: unknown }).navigator;
  });
  const secret = "INTERNAL_CLIPBOARD_SECRET";
  for (const clipboard of [
    undefined,
    {},
    { writeText: () => { throw new Error(secret); } },
    { writeText: async () => { throw new Error(secret); } },
  ]) {
    useNavigator(clipboard === undefined ? undefined : { clipboard });
    const replies = await send("hello");
    isChineseError(replies);
    assert.equal(String(replies[0].result).includes(secret), false);
  }
});
