import assert from "node:assert/strict";
import test from "node:test";
import type { DraftAttachment } from "../src/lib/draftStore.ts";
import { forgetVideoDraft, pruneVideoDrafts, recoverVideoDraft, saveVideoDraft } from "../src/lib/videoDraftCache.ts";

test("recording recovery needs the same tab, host, topic, size and an unexpired intact entry", async () => {
  const entries = new Map<string, Response>();
  const keys = new Map<string, string>();
  const url = (r: Request | string) => typeof r === "string" ? r : r.url;
  const cache = {
    match: async (r: Request | string) => entries.get(url(r))?.clone(),
    keys: async () => Array.from(entries.keys(), k => new Request(k)),
    put: async (k: string, r: Response) => entries.set(k, new Response(await r.blob(), { headers: r.headers })),
    delete: async (r: Request | string) => entries.delete(url(r)),
  };
  const globals = {
    caches: { open: async () => cache, has: async () => true, match: cache.match },
    location: { origin: "https://capture.invalid" },
    sessionStorage: {
      setItem: (k: string, v: string) => keys.set(k, v),
      getItem: (k: string) => keys.get(k) ?? null,
      removeItem: (k: string) => keys.delete(k),
    },
  };
  const restore = Object.keys(globals).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  try {
    for (const [k, value] of Object.entries(globals)) Object.defineProperty(globalThis, k, { configurable: true, value });
    const file = new File(["camera test"], "short.mp4", { type: "video/mp4" });
    const a: DraftAttachment = {
      localId: "recording-1", name: file.name, size: file.size, mimeType: file.type,
      isImage: false, isText: false, status: "error", relayVideo: { hostId: "a", topicId: "t" },
    };
    await saveVideoDraft(a, file);
    const [id, entry] = [...entries.entries()][0];
    assert.equal((await entry.clone().arrayBuffer()).byteLength, file.size + 16);
    assert.equal(await (await recoverVideoDraft(a))?.text(), await file.text());
    for (const [hostId, topicId] of [["b", "t"], ["a", "other"]]) {
      assert.equal(await recoverVideoDraft({ ...a, relayVideo: { hostId, topicId } }), undefined);
    }
    assert.equal(await recoverVideoDraft({ ...a, size: 1 }), undefined);
    entries.set(id, new Response("substitute", { headers: entry.headers }));
    assert.equal(await recoverVideoDraft(a), undefined);
    entries.set(id, entry);
    keys.clear();
    assert.equal(await recoverVideoDraft(a), undefined);
    await saveVideoDraft(a, file);
    entries.get(id)!.headers.set("X-Expires", "1");
    await pruneVideoDrafts();
    assert.equal(keys.size + entries.size, 0);
    // A full-file arrayBuffer() on the original is a regression, even on a fast link.
    const size = 256 * 1024;
    const bytes = new Uint8Array(size * 2 + 1);
    bytes[size] = 1;
    bytes[size * 2] = 2;
    const clip = new File([bytes], file.name);
    clip.arrayBuffer = () => Promise.reject(new Error("whole recording read"));
    const large = { ...a, size: clip.size };
    await saveVideoDraft(large, clip);
    const saved = entries.get(id);
    assert.ok(saved, "save should stream the file without a whole-file read");
    const encrypted = await saved.clone().blob();
    assert.equal(encrypted.size, bytes.length + 3 * 16);
    const recovered = await recoverVideoDraft(large);
    assert.ok(recovered);
    assert.deepEqual(new Uint8Array(await recovered.arrayBuffer()), bytes);
    const n = size + 16;
    for (const altered of [
      encrypted.slice(0, -1),
      new Blob([encrypted.slice(n, 2 * n), encrypted.slice(0, n), encrypted.slice(2 * n)]),
    ]) {
      entries.set(id, new Response(altered, { headers: saved.headers }));
      assert.equal(await recoverVideoDraft(large), undefined);
    }
    forgetVideoDraft(large);
    const saving = saveVideoDraft(a, file);
    forgetVideoDraft(a);
    await saving;
    assert.equal(keys.size + entries.size, 0);
  } finally {
    for (const [k, descriptor] of restore) {
      if (descriptor) Object.defineProperty(globalThis, k, descriptor);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
});
