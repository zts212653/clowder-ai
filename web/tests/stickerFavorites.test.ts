import assert from "node:assert/strict";
import test from "node:test";
import { withViteSSR } from "./_helpers.ts";

test("a duplicate saved elsewhere restores a missing favorite without reordering known stickers", async () => {
  await withViteSSR(async (vite) => {
    const { stickersApi, subscribeStickers, hasLoadedStickers } = (await vite.ssrLoadModule("/src/lib/api/stickers.ts")) as typeof import("../src/lib/api/stickers.ts");
    const originalFetch = globalThis.fetch;
    const updates: string[][] = [];
    const unsubscribe = subscribeStickers((items) => updates.push(items.map((item) => item.id)));
    try {
      globalThis.fetch = async (_, init) => Response.json(init?.method === "POST"
        ? { duplicate: true, sticker: { id: "shared" } }
        : { stickers: [] });
      await stickersApi.saveStickerFromAttachment("/sample.png");
      assert.equal(hasLoadedStickers(), false);
      assert.deepEqual(await stickersApi.listStickers(), []);
      const file = new File(["sample"], "sample.png", { type: "image/png" });
      assert.equal((await stickersApi.uploadSticker(file)).duplicate, true);
      assert.deepEqual(updates.at(-1), ["shared"]);
      await stickersApi.uploadSticker(file);
      assert.deepEqual((await stickersApi.listStickers()).map((item) => item.id), ["shared"]);
      assert.equal(updates.length, 2);

      const pending = Promise.withResolvers<Response>();
      globalThis.fetch = async (_, init) => init?.method === "POST"
        ? Response.json({ duplicate: false, sticker: { id: "new" } })
        : pending.promise;
      const refresh = stickersApi.listStickers(true);
      await stickersApi.uploadSticker(file);
      pending.resolve(Response.json({ stickers: [{ id: "shared" }] }));
      assert.deepEqual((await refresh).map((item) => item.id), ["new", "shared"]);
    } finally {
      unsubscribe();
      globalThis.fetch = originalFetch;
    }
  });
});
