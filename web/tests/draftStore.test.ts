import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "../src/lib/api/client.ts";
import {
  DRAFTS_STORAGE_KEY,
  EMPTY_DRAFT,
  deleteTopicDraft,
  draftForCreatedTopic,
  flushPersistedDrafts,
  getDraftSend,
  getTopicDraft,
  insertDraftInlineTokens,
  insertDraftQuoteBlock,
  mergeRestoredDraft,
  recoverFailedSend,
  registerDraftInserters,
  reportTopicRefreshFailure,
  resetDraftStoreForTest,
  sendDraft,
  updateTopicDraft,
  type DraftAttachment,
  type TopicDraft,
} from "../src/lib/draftStore.ts";

function makeStorage(seed: Record<string, string> = {}, opts?: { throwOnWrite?: boolean }): Storage & { data: Map<string, string> } {
  const data = new Map(Object.entries(seed));
  return {
    data,
    get length() { return data.size; },
    clear: () => data.clear(),
    getItem: (k: string) => data.get(k) ?? null,
    key: (i: number) => Array.from(data.keys())[i] ?? null,
    removeItem: (k: string) => { data.delete(k); },
    setItem: (k: string, v: string) => { if (opts?.throwOnWrite) throw new Error("QuotaExceededError"); data.set(k, v); },
  };
}

function withWindow(storage: Storage, fn: () => void | Promise<void>) {
  const prev = (globalThis as { window?: unknown }).window;
  const mockWindow = {
    localStorage: storage,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  Object.defineProperty(globalThis, "window", { value: mockWindow, configurable: true, writable: true });
  resetDraftStoreForTest();
  const cleanup = () => {
    resetDraftStoreForTest();
    if (prev === undefined) delete (globalThis as { window?: unknown }).window;
    else Object.defineProperty(globalThis, "window", { value: prev, configurable: true, writable: true });
  };
  try {
    const res = fn();
    return res && typeof res.then === "function" ? res.finally(cleanup) : (cleanup(), undefined);
  } catch (err) {
    cleanup();
    throw err;
  }
}

function makeReadyImg(id = "att-1", topic = "t1"): DraftAttachment {
  const url = `/api/v1/topics/${topic}/attachments/${id}`;
  return {
    localId: `loc-${id}`,
    name: `${id}.png`,
    size: 12,
    mimeType: "image/png",
    isImage: true,
    isText: false,
    status: "ready",
    pastedText: "memory-only",
    preserveOnRemove: true,
    server: { id, name: `${id}.png`, mimeType: "image/png", size: 12, isImage: true, isText: false, url },
  };
}

test("per-topic single-key persistence isolates topics, strips memory fields, and drops unready attachments", () => {
  const storage = makeStorage();
  withWindow(storage, () => {
    const uploading: DraftAttachment = {
      localId: "up-1", name: "up.png", size: 1, mimeType: "image/png", isImage: true, isText: false, status: "uploading",
    };
    updateTopicDraft("t1", { text: "hello", attachments: [{ ...makeReadyImg("a1", "t1"), previewUrl: "blob:camera" }, uploading] });
    updateTopicDraft("t2", { text: "world", attachments: [] });
    flushPersistedDrafts();

    assert.equal(storage.data.has(DRAFTS_STORAGE_KEY), false);
    const raw1 = storage.data.get("clowder-draft:v1:t1");
    assert.ok(raw1);
    const parsed1 = JSON.parse(raw1);
    assert.equal(parsed1.text, "hello");
    assert.equal(parsed1.attachments.length, 1);
    assert.equal(parsed1.attachments[0].previewUrl, "/api/v1/topics/t1/attachments/a1");
    assert.equal(parsed1.attachments[0].pastedText, undefined);
    assert.equal(parsed1.attachments[0].preserveOnRemove, undefined);

    resetDraftStoreForTest();
    const reloaded = getTopicDraft("t1");
    assert.equal(reloaded.text, "hello");
    assert.equal(reloaded.attachments[0].previewUrl, "/api/v1/topics/t1/attachments/a1");
    assert.equal(getTopicDraft("t2").text, "world");
  });
});

test("cold-cache clear and delete remove persisted single key synchronously without resurrection", () => {
  const storage = makeStorage({
    "clowder-draft:v1:t1": JSON.stringify({ text: "stale-1", attachments: [] }),
    "clowder-draft:v1:t2": JSON.stringify({ text: "stale-2", attachments: [] }),
  });
  withWindow(storage, () => {
    updateTopicDraft("t1", EMPTY_DRAFT);
    assert.equal(storage.data.has("clowder-draft:v1:t1"), false);
    deleteTopicDraft("t2");
    assert.equal(storage.data.has("clowder-draft:v1:t2"), false);

    // Reload never resurrects cleared keys.
    resetDraftStoreForTest();
    assert.equal(getTopicDraft("t1"), EMPTY_DRAFT);
    assert.equal(getTopicDraft("t2"), EMPTY_DRAFT);
  });
});

test("legacy clowder-drafts-v1 migrates once without overwriting newer single keys", () => {
  const storage = makeStorage({
    [DRAFTS_STORAGE_KEY]: JSON.stringify({
      old: { text: "from-legacy", attachments: [], updatedAt: 1 },
      both: { text: "legacy-should-lose", attachments: [] },
    }),
    "clowder-draft:v1:both": JSON.stringify({ text: "single-wins", attachments: [] }),
    "clowder-draft:v1:blank": JSON.stringify({ text: "\n", attachments: [] }),
  });
  withWindow(storage, () => {
    assert.equal(getTopicDraft("old").text, "from-legacy");
    assert.equal(getTopicDraft("both").text, "single-wins");
    assert.equal(getTopicDraft("blank"), EMPTY_DRAFT, "a leftover newline reopens as an empty draft");
    assert.equal(storage.data.has(DRAFTS_STORAGE_KEY), false);

    deleteTopicDraft("old");
    resetDraftStoreForTest();
    assert.equal(getTopicDraft("old"), EMPTY_DRAFT);
  });
});

test("storage write failures keep in-memory draft usable", () => {
  const storage = makeStorage({}, { throwOnWrite: true });
  withWindow(storage, () => {
    updateTopicDraft("t1", { text: "in-memory", attachments: [] });
    assert.doesNotThrow(() => flushPersistedDrafts());
    assert.equal(getTopicDraft("t1").text, "in-memory");
  });
});

test("registerDraftInserters delegates inline/quote inserts and falls back after cleanup", () => {
  withWindow(makeStorage(), () => {
    const calls: string[] = [];
    const unregister = registerDraftInserters("t1", {
      inlineTokens: (tokens) => calls.push(`inline:${tokens.join(",")}`),
      quoteBlock: (quote) => calls.push(`quote:${quote}`),
    });

    assert.equal(insertDraftInlineTokens("t1", ["  a.ts ", ""]), true);
    assert.equal(insertDraftQuoteBlock("t1", "> hi"), true);
    assert.deepEqual(calls, ["inline:a.ts", "quote:> hi"]);

    unregister();
    assert.equal(insertDraftInlineTokens("t1", ["b.ts"]), false);
    assert.equal(insertDraftQuoteBlock("t1", "> note"), false);
    assert.match(getTopicDraft("t1").text, /b\.ts/);
    assert.match(getTopicDraft("t1").text, /> note/);
  });
});

test("sendDraft handles success, saved, uncertain, ordinary restore/merge, notice, and new topic URLs", async () => {
  await withWindow(makeStorage(), async () => {
    const draft: TopicDraft = { text: "ship it", attachments: [makeReadyImg("img1", "temp")] };

    // Ordinary failure with empty input restores draft without duplicating label prefix.
    await sendDraft("t1", draft, async () => { throw new Error("bad request"); });
    assert.equal(getTopicDraft("t1").text, "ship it");
    assert.equal(getDraftSend("t1").recovery?.kind, "fail");
    assert.equal(getDraftSend("t1").recovery?.message, "bad request");

    // Ordinary failure with non-empty input keeps current input and preserves failed draft.
    updateTopicDraft("t1", { text: "typing new", attachments: [] });
    recoverFailedSend("t1", draft, new Error("network reject"));
    assert.equal(getTopicDraft("t1").text, "typing new");
    assert.equal(getDraftSend("t1").recovery?.draft?.text, "ship it");

    // Uncertain failure (500) marks attachments preserveOnRemove.
    recoverFailedSend("t1", draft, new ApiError(500, "boom"));
    assert.equal(getDraftSend("t1").recovery?.kind, "unknown");
    assert.equal(getDraftSend("t1").recovery?.draft?.attachments[0].preserveOnRemove, true);

    // messageSaved=true marks saved without auto-restoring into empty input.
    updateTopicDraft("t1", EMPTY_DRAFT);
    recoverFailedSend("t1", draft, new ApiError(400, "agent failed", undefined, undefined, undefined, { messageSaved: true }));
    assert.equal(getDraftSend("t1").recovery?.kind, "saved");
    assert.equal(getTopicDraft("t1"), EMPTY_DRAFT);

    // Refresh notice does not displace an existing recovery.
    reportTopicRefreshFailure("t1", new Error("offline"));
    assert.equal(getDraftSend("t1").recovery?.kind, "saved");

    // mergeRestoredDraft deduplicates attachments and retains preserveOnRemove.
    const merged = mergeRestoredDraft(
      { text: "new", attachments: [{ ...draft.attachments[0], preserveOnRemove: false }] },
      { text: "old", attachments: [{ ...draft.attachments[0], preserveOnRemove: true }] },
    );
    assert.equal(merged.text, "new\nold");
    assert.equal(merged.attachments.length, 1);
    assert.equal(merged.attachments[0].preserveOnRemove, true);

    // draftForCreatedTopic rewrites attachment URL to new topic id.
    const migrated = draftForCreatedTopic("topic-99", draft);
    assert.equal(migrated.attachments[0].server?.url, "/api/v1/topics/topic-99/attachments/img1");
    assert.equal(migrated.attachments[0].previewUrl, "/api/v1/topics/topic-99/attachments/img1");
  });
});

test("interrupted relay capture persists only a receipt hint, never a sendable attachment", () => {
  const storage = makeStorage();
  withWindow(storage, () => {
    const key = "mobile:host:topic";
    const capture = {
      localId: "video-123", name: "v.mp4", size: 123, mimeType: "video/mp4", isImage: false,
      isText: false, relayVideo: { hostId: "host", topicId: "topic" },
    };
    const quote = { messageId: "m", snippet: "original" };
    for (const status of ["uploading", "error"] as const) {
      updateTopicDraft(key, { text: "keep", quote, attachments: [{
        ...capture, status, error: "private error", pastedText: "private text", previewUrl: "blob:video",
      }] });
      flushPersistedDrafts();
      const expected = { text: "keep", quote, attachments: [{ ...capture, status: "error" }] };
      assert.deepEqual(JSON.parse([...storage.data.values()][0]), expected);
      resetDraftStoreForTest();
      assert.deepEqual(getTopicDraft(key), expected);
      deleteTopicDraft(key);
      assert.equal(storage.data.size, 0);
    }
  });
});
