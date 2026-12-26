import { ApiError } from "../src/lib/api/client.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  SENDING_TRAY_DELAY_MS, canRetryRecovery, draftForCreatedTopic, formatDraftSummary, getDraftSend, getSendingTrayRemainingDelayMs, mergeRestoredDraft, recoverFailedSend, reportTopicRefreshFailure, retryRecoveryDraft, sendDraft,
  DRAFTS_STORAGE_KEY,
  EMPTY_DRAFT,
  NEW_TOPIC_DRAFT_KEY,
  deleteTopicDraft,
  flushPersistedDrafts,
  getTopicDraft,
  insertDraftInlineTokens,
  registerDraftInlineInserter,
  resetDraftStoreForTest,
  subscribeTopicDraft,
  updateTopicDraft,
} from "../src/lib/draftStore.ts";
import {
  APPROVAL_DRAFT_STORAGE_KEY,
  MAX_APPROVAL_DRAFTS,
  applyDraftUpdate,
  clearApprovalDraft,
  flushApprovalDrafts,
  getApprovalDraftSnapshot,
  isDraftEmpty,
  resetApprovalDraftStoreForTest,
  resolveApprovalDraftKey,
  subscribeApprovalDraft,
  updateApprovalDraft,
} from "../src/lib/approvalCard.ts";
import { relayClient } from "../src/lib/relayClient.ts";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  quotaBytes: number | null = null;

  get length(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }

  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }

  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  setItem(key: string, value: string): void {
    if (this.quotaBytes !== null && value.length > this.quotaBytes) {
      throw new Error("QuotaExceededError");
    }
    this.map.set(key, value);
  }
}

interface MockBrowserEnv {
  localStorage: MemoryStorage;
  sessionStorage: MemoryStorage;
  visibilityState: "visible" | "hidden";
  dispatchWindow(type: string, event?: unknown): void;
  dispatchDocument(type: string, event?: unknown): void;
  restore(): void;
}

function installMockBrowser(
  initialLocal?: MemoryStorage,
  initialSession?: MemoryStorage,
): MockBrowserEnv {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;

  const localStorage = initialLocal ?? new MemoryStorage();
  const sessionStorage = initialSession ?? new MemoryStorage();
  const winListeners = new Map<string, Set<(ev?: unknown) => void>>();
  const docListeners = new Map<string, Set<(ev?: unknown) => void>>();

  const env: MockBrowserEnv = {
    localStorage,
    sessionStorage,
    visibilityState: "visible",
    dispatchWindow(type: string, event?: unknown) {
      for (const fn of Array.from(winListeners.get(type) ?? [])) {
        fn(event);
      }
    },
    dispatchDocument(type: string, event?: unknown) {
      for (const fn of Array.from(docListeners.get(type) ?? [])) {
        fn(event);
      }
    },
    restore() {
      resetDraftStoreForTest();
      resetApprovalDraftStoreForTest();
      if (prevWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = prevWindow;
      }
      if (prevDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = prevDocument;
      }
    },
  };

  (globalThis as Record<string, unknown>).window = {
    localStorage,
    sessionStorage,
    addEventListener(type: string, fn: (ev?: unknown) => void) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev?: unknown) => void) {
      winListeners.get(type)?.delete(fn);
    },
  };

  (globalThis as Record<string, unknown>).document = {
    get visibilityState() {
      return env.visibilityState;
    },
    addEventListener(type: string, fn: (ev?: unknown) => void) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev?: unknown) => void) {
      docListeners.get(type)?.delete(fn);
    },
  };

  resetDraftStoreForTest();
  resetApprovalDraftStoreForTest();
  return env;
}

test("draftStore isolates notifications per topic key and clears empty drafts", () => {
  resetDraftStoreForTest();
  let hitsA = 0;
  let hitsB = 0;
  const unsubA = subscribeTopicDraft("topic-a", () => {
    hitsA += 1;
  });
  const unsubB = subscribeTopicDraft("topic-b", () => {
    hitsB += 1;
  });

  try {
    assert.deepEqual(getTopicDraft("topic-a"), EMPTY_DRAFT);

    updateTopicDraft("topic-a", (prev) => ({ ...prev, text: "hello" }));
    assert.equal(getTopicDraft("topic-a").text, "hello");
    assert.equal(hitsA, 1);
    assert.equal(hitsB, 0);

    // Updating with identical text & empty attachments should not re-notify if same ref.
    const snap = getTopicDraft("topic-a");
    updateTopicDraft("topic-a", snap);
    assert.equal(hitsA, 1);

    // Clearing draft resets to EMPTY_DRAFT and notifies only topic-a.
    updateTopicDraft("topic-a", { text: "", attachments: [] });
    assert.equal(getTopicDraft("topic-a"), EMPTY_DRAFT);
    assert.equal(hitsA, 2);
    assert.equal(hitsB, 0);

    updateTopicDraft("topic-b", { text: "world", attachments: [] });
    assert.equal(hitsB, 1);
    deleteTopicDraft("topic-b");
    assert.equal(getTopicDraft("topic-b"), EMPTY_DRAFT);
    assert.equal(hitsB, 2);
  } finally {
    unsubA();
    unsubB();
    resetDraftStoreForTest();
  }
});

test("draftStore persists text and ready attachments to localStorage across full restart", () => {
  const env = installMockBrowser();
  try {
    updateTopicDraft("topic-1", {
      text: "重启后不能丢",
      attachments: [
        {
          localId: "att-1",
          name: "shot.png",
          size: 1234,
          mimeType: "image/png",
          isImage: true,
          isText: false,
          status: "ready",
          server: {
            id: "srv-1",
            name: "shot.png",
            size: 1234,
            mimeType: "image/png",
            isImage: true,
            url: "/api/v1/attachments/srv-1",
          },
        },
        {
          localId: "att-uploading",
          name: "pending.txt",
          size: 10,
          mimeType: "text/plain",
          isImage: false,
          isText: true,
          status: "uploading",
        },
      ],
    });
    updateTopicDraft(NEW_TOPIC_DRAFT_KEY, { text: "新话题草稿", attachments: [] });

    // Simulate desktop/tab blur right before restart (inside debounce window).
    env.dispatchWindow("blur");
    assert.ok(env.localStorage.getItem(DRAFTS_STORAGE_KEY));

    // Simulate app restart: sessionStorage wiped, fresh JS module state, localStorage survives.
    env.sessionStorage.clear();
    resetDraftStoreForTest();

    const restored = getTopicDraft("topic-1");
    assert.equal(restored.text, "重启后不能丢");
    assert.equal(restored.attachments.length, 1);
    assert.equal(restored.attachments[0].server?.id, "srv-1");
    assert.equal(restored.attachments[0].previewUrl, "/api/v1/attachments/srv-1");
    assert.equal(getTopicDraft(NEW_TOPIC_DRAFT_KEY).text, "新话题草稿");
  } finally {
    env.restore();
  }
});

test("draftStore migrates legacy sessionStorage drafts once and never resurrects cleared drafts", () => {
  const env = installMockBrowser();
  try {
    env.sessionStorage.setItem(
      DRAFTS_STORAGE_KEY,
      JSON.stringify({ "topic-legacy": { text: "旧会话里的字", attachments: [] } }),
    );

    assert.equal(getTopicDraft("topic-legacy").text, "旧会话里的字");
    // Legacy sessionStorage entry should be migrated to localStorage and removed from sessionStorage.
    assert.equal(env.sessionStorage.getItem(DRAFTS_STORAGE_KEY), null);
    assert.ok(env.localStorage.getItem(DRAFTS_STORAGE_KEY)?.includes("旧会话里的字"));

    // Clearing the draft flushes synchronously so an immediate restart never resurrects it.
    updateTopicDraft("topic-legacy", { text: "", attachments: [] });
    assert.equal(env.localStorage.getItem(DRAFTS_STORAGE_KEY), null);

    resetDraftStoreForTest();
    assert.deepEqual(getTopicDraft("topic-legacy"), EMPTY_DRAFT);
  } finally {
    env.restore();
  }
});

test("draftStore merges dirty keys with concurrent tabs and reacts to storage events", () => {
  const env = installMockBrowser();
  try {
    updateTopicDraft("topic-a", { text: "tab A draft", attachments: [] });
    flushPersistedDrafts();

    // Another tab writes topic-b directly into localStorage while tab A edits topic-a.
    env.localStorage.setItem(
      DRAFTS_STORAGE_KEY,
      JSON.stringify({
        "topic-a": { text: "tab A draft", attachments: [], updatedAt: 100 },
        "topic-b": { text: "tab B draft", attachments: [], updatedAt: 200 },
      }),
    );

    updateTopicDraft("topic-a", { text: "tab A edited", attachments: [] });
    env.dispatchWindow("beforeunload");

    const stored = JSON.parse(env.localStorage.getItem(DRAFTS_STORAGE_KEY) || "{}") as Record<
      string,
      { text: string }
    >;
    assert.equal(stored["topic-a"]?.text, "tab A edited");
    assert.equal(stored["topic-b"]?.text, "tab B draft");

    // Storage event from another tab updates non-dirty keys and notifies subscribers.
    let notifiedB = 0;
    const unsubB = subscribeTopicDraft("topic-b", () => {
      notifiedB += 1;
    });
    const nextPayload = JSON.stringify({
      "topic-a": { text: "tab A edited", attachments: [], updatedAt: 300 },
      "topic-b": { text: "tab B updated remotely", attachments: [], updatedAt: 400 },
    });
    env.localStorage.setItem(DRAFTS_STORAGE_KEY, nextPayload);
    env.dispatchWindow("storage", {
      key: DRAFTS_STORAGE_KEY,
      newValue: nextPayload,
      storageArea: env.localStorage,
    });
    unsubB();

    assert.equal(getTopicDraft("topic-b").text, "tab B updated remotely");
    assert.equal(notifiedB, 1);
  } finally {
    env.restore();
  }
});

test("draftStore evicts oldest entries when hitting localStorage quota so active draft persists", () => {
  const env = installMockBrowser();
  try {
    env.localStorage.setItem(
      DRAFTS_STORAGE_KEY,
      JSON.stringify({
        "old-topic": { text: "x".repeat(400), attachments: [], updatedAt: 10 },
      }),
    );
    // Tight quota: enough for active draft alone, not enough for old-topic + active draft.
    env.localStorage.quotaBytes = 160;

    updateTopicDraft("active-topic", { text: "正在打的字", attachments: [] });
    flushPersistedDrafts();

    const stored = JSON.parse(env.localStorage.getItem(DRAFTS_STORAGE_KEY) || "{}") as Record<
      string,
      { text: string }
    >;
    assert.equal(stored["active-topic"]?.text, "正在打的字");
    assert.equal(stored["old-topic"], undefined);
  } finally {
    env.restore();
  }
});

test("insertDraftInlineTokens routes through mounted Composer inserter and falls back to inline append", () => {
  resetDraftStoreForTest();
  const captured: string[][] = [];

  try {
    // Fallback when no Composer is mounted for topic-x: appends with clean inline spacing (no forced newline).
    assert.equal(insertDraftInlineTokens("topic-x", ["`work:demo@v1`"]), false);
    assert.equal(getTopicDraft("topic-x").text, "`work:demo@v1` ");

    updateTopicDraft("topic-x", (prev) => ({ ...prev, text: "帮我改下" }));
    assert.equal(insertDraftInlineTokens("topic-x", ["`work:demo@v2`"]), false);
    assert.equal(getTopicDraft("topic-x").text, "帮我改下 `work:demo@v2` ");

    // When Composer registers a live inserter, token insertion delegates directly to it.
    const unreg = registerDraftInlineInserter("topic-x", (tokens) => {
      captured.push([...tokens]);
    });
    assert.equal(insertDraftInlineTokens("topic-x", ["`web/src/App.tsx`"]), true);
    assert.deepEqual(captured, [["`web/src/App.tsx`"]]);

    // After unregistering, it transparently falls back to draft store again.
    unreg();
    assert.equal(insertDraftInlineTokens("topic-x", ["`work:demo@v3`"]), false);
    assert.equal(getTopicDraft("topic-x").text, "帮我改下 `work:demo@v2` `work:demo@v3` ");
  } finally {
    resetDraftStoreForTest();
  }
});

const image = { id: "a/b", name: "photo.png", mimeType: "image/png", size: 123, url: "/staging" };
const photo = { ...image, localId: "l", isImage: true, isText: false, status: "ready" as const,
  server: image, previewUrl: image.url };
const original = { text: "  first  ", attachments: [photo] };
const next = { text: "next", attachments: [] };
const denied = new ApiError(400, "invalid", undefined, undefined, undefined, { messageSaved: false });

test("pending send clears immediately and completion leaves subsequent edits alone", async () => {
  resetDraftStoreForTest();
  updateTopicDraft("a", original);
  const gate = Promise.withResolvers<void>();
  const pending = sendDraft("a", original, () => gate.promise);
  assert.equal(getTopicDraft("a"), EMPTY_DRAFT);
  assert.equal(getDraftSend("a").sending, true);
  assert.equal(getDraftSend("b").sending, false);
  updateTopicDraft("a", next);
  gate.resolve();
  await pending;
  assert.deepEqual(getTopicDraft("a"), next);
  assert.equal(getDraftSend("a").sending, false);
});

test("rejected drafts restore only into empty input and merge without duplicate files", async () => {
  resetDraftStoreForTest();
  await sendDraft("a", original, async () => { throw denied; });
  assert.deepEqual(getTopicDraft("a"), original);
  await sendDraft("a", original, async () => {
    updateTopicDraft("a", next);
    throw denied;
  });
  updateTopicDraft("a", { text: "edited", attachments: [{ ...photo, localId: "other" }] });
  const saved = getDraftSend("a").recovery!.draft!;
  const merged = mergeRestoredDraft(getTopicDraft("a"), saved);
  assert.equal(merged.text, "edited\n  first  ");
  assert.equal(merged.attachments.length, 1);
  assert.equal(getDraftSend("b").recovery, null);
  await sendDraft("a", next, async () => { throw denied; });
  assert.deepEqual(getTopicDraft("a"), next);
  assert.deepEqual(getDraftSend("a").recovery?.draft, original);
  deleteTopicDraft("a");
  assert.equal(getDraftSend("a").recovery, null);
});

test("uncertain sends keep a protected manual copy while saved messages never restore", async () => {
  for (const err of [new ApiError(429, "busy"), new ApiError(500, "oops"), new Error("Failed to fetch")]) {
    resetDraftStoreForTest();
    const files = { text: "", attachments: [{ ...photo, pastedText: "长".repeat(5000) }] };
    await sendDraft("a", files, async () => { throw err; });
    assert.equal(getTopicDraft("a"), EMPTY_DRAFT);
    assert.deepEqual(getDraftSend("a").recovery?.draft?.attachments[0], { ...files.attachments[0], preserveOnRemove: true });
  }
  resetDraftStoreForTest();
  recoverFailedSend("a", original, new ApiError(429, "busy", undefined, undefined, undefined, { messageSaved: true }));
  assert.equal(getTopicDraft("a"), EMPTY_DRAFT);
  assert.equal(getDraftSend("a").recovery?.draft, undefined);
});

test("first post failure belongs to the created topic and retains its moved preview", async () => {
  resetDraftStoreForTest();
  await sendDraft(NEW_TOPIC_DRAFT_KEY, original, async () => {
    updateTopicDraft(NEW_TOPIC_DRAFT_KEY, next);
    recoverFailedSend("id x", draftForCreatedTopic("id x", original), denied);
  });
  const file = getTopicDraft("id x").attachments[0];
  assert.equal(file.previewUrl, "/api/v1/topics/id%20x/attachments/a%2Fb");
  assert.equal(file.server?.url, file.previewUrl);
  assert.deepEqual(getTopicDraft(NEW_TOPIC_DRAFT_KEY), next);
});

test("list refresh errors do not recover sent content or replace first-post recovery", () => {
  resetDraftStoreForTest();
  reportTopicRefreshFailure("created", new Error("offline"));
  assert.equal(getTopicDraft("created"), EMPTY_DRAFT);
  assert.equal(getDraftSend("created").recovery?.draft, undefined);
  recoverFailedSend("created", original, new Error("offline"));
  reportTopicRefreshFailure("created", new Error("offline"));
  assert.equal(getDraftSend("created").recovery?.draft?.text, original.text);
});

test("saved delivery failure leaves the earlier two-image draft available for manual recovery", async () => {
  resetDraftStoreForTest();
  const secondPhoto = { ...photo, localId: "other", server: { ...image, id: "other" } };
  const first = { ...original, attachments: [photo, secondPhoto] };
  updateTopicDraft("a", first);
  await sendDraft("a", first, async () => {
    updateTopicDraft("a", next);
    throw denied;
  });
  await sendDraft("a", next, async () => {
    throw new ApiError(429, "busy", undefined, undefined, undefined, { messageSaved: true });
  });
  assert.equal(getTopicDraft("a"), EMPTY_DRAFT);
  const recovery = getDraftSend("a").recovery!;
  assert.deepEqual(recovery.draft, first);
  assert.deepEqual(mergeRestoredDraft(getTopicDraft("a"), recovery.draft!), first);
  assert.ok(recovery.message.includes("busy"));
});

test("automatic restoration reports recovery and keeps the rejection reason", async () => {
  resetDraftStoreForTest();
  await sendDraft("a", original, async () => { throw denied; });
  assert.deepEqual(getTopicDraft("a"), original);
  const feedback = getDraftSend("a").recovery!;
  assert.equal(feedback.draft, undefined);
  assert.equal(feedback.kind, "fail");
  assert.deepEqual(feedback.summaryDraft, original);
  assert.match(feedback.message, /恢复|restored/i);
  assert.ok(feedback.message.includes(denied.message));
});

test("pending draft summary supports text, attachment-only, and combined drafts", () => {
  assert.equal(formatDraftSummary(null), "");
  assert.equal(formatDraftSummary({ text: "  hello\n  world  ", attachments: [] }), "hello world");
  assert.equal(formatDraftSummary({ text: "", attachments: [photo] }), "photo.png");
  assert.equal(formatDraftSummary(original), "first · photo.png");
});

test("pendingDraft tracks active send, clears on completion, and preserveCurrentDraft keeps new input on retry", async () => {
  resetDraftStoreForTest();
  updateTopicDraft("a", original);
  const gate = Promise.withResolvers<void>();
  const pending = sendDraft("a", original, () => gate.promise);
  assert.deepEqual(getDraftSend("a").pendingDraft, original);
  assert.equal(getTopicDraft("a"), EMPTY_DRAFT);
  updateTopicDraft("a", next);
  gate.resolve();
  await pending;
  assert.equal(getDraftSend("a").sending, false);
  assert.equal(getDraftSend("a").pendingDraft, null);
  assert.deepEqual(getTopicDraft("a"), next);

  const retryGate = Promise.withResolvers<void>();
  const retrying = sendDraft("a", original, () => retryGate.promise, { preserveCurrentDraft: true });
  assert.deepEqual(getDraftSend("a").pendingDraft, original);
  assert.deepEqual(getTopicDraft("a"), next);
  retryGate.resolve();
  await retrying;
  assert.equal(getDraftSend("a").pendingDraft, null);
  assert.deepEqual(getTopicDraft("a"), next);
});

test("recovery kinds distinguish fail, unknown, and saved-not-accepted without auto-resend", async () => {
  resetDraftStoreForTest();
  updateTopicDraft("a", original);
  await sendDraft("a", original, async () => {
    updateTopicDraft("a", next);
    throw denied;
  });
  assert.equal(getDraftSend("a").recovery?.kind, "fail");
  assert.deepEqual(getTopicDraft("a"), next);

  resetDraftStoreForTest();
  await sendDraft("a", original, async () => { throw new Error("Failed to fetch"); });
  assert.equal(getDraftSend("a").recovery?.kind, "unknown");
  assert.equal(getTopicDraft("a"), EMPTY_DRAFT);

  resetDraftStoreForTest();
  recoverFailedSend("a", original, new ApiError(429, "busy", undefined, undefined, undefined, { messageSaved: true }));
  assert.equal(getDraftSend("a").recovery?.kind, "saved");
  assert.equal(getDraftSend("a").recovery?.draft, undefined);
  assert.equal(getTopicDraft("a"), EMPTY_DRAFT);
});

test("retry success clears failed recovery while preserving new draft input", async () => {
  resetDraftStoreForTest();
  updateTopicDraft("a", original);
  await sendDraft(
    "a",
    original,
    async () => {
      updateTopicDraft("a", next);
      throw denied;
    },
    { retryMeta: { mode: "topic", delivery: "auto" } },
  );
  const recovery = getDraftSend("a").recovery!;
  assert.equal(recovery.kind, "fail");
  assert.deepEqual(recovery.draft, original);
  assert.deepEqual(getTopicDraft("a"), next);

  let sentCount = 0;
  const started = await retryRecoveryDraft({
    draftKey: "a",
    target: recovery.draft!,
    recovery,
    onSend: async () => { sentCount += 1; },
  });
  assert.equal(started, true);
  assert.equal(sentCount, 1);
  assert.equal(getDraftSend("a").recovery, null);
  assert.deepEqual(getTopicDraft("a"), next);
});

test("retry preserves queue delivery and friend direct target, and hides retry without safe metadata", async () => {
  resetDraftStoreForTest();
  updateTopicDraft("a", original);
  await sendDraft(
    "a",
    original,
    async () => {
      updateTopicDraft("a", next);
      throw denied;
    },
    { retryMeta: { mode: "topic", delivery: "queue" } },
  );
  const queueRecovery = getDraftSend("a").recovery!;
  const deliveries: string[] = [];
  await retryRecoveryDraft({
    draftKey: "a",
    target: queueRecovery.draft!,
    recovery: queueRecovery,
    onSend: async (_content, _ids, delivery) => { deliveries.push(delivery); },
  });
  assert.deepEqual(deliveries, ["queue"]);
  assert.equal(getDraftSend("a").recovery, null);

  // Legacy recovery without retryMeta must not show/allow retry.
  resetDraftStoreForTest();
  updateTopicDraft("a", original);
  await sendDraft("a", original, async () => {
    updateTopicDraft("a", next);
    throw denied;
  });
  assert.equal(canRetryRecovery(getDraftSend("a").recovery, { sending: false, hasOnDirectSend: true }), false);

  // Friend direct send retries via onDirectSend only, never falling back to onSend.
  resetDraftStoreForTest();
  const target = {
    handle: "@friend-cat",
    displayLabel: "Friend Cat",
    friendDeviceId: "dev-1",
    friendName: "Alice",
    catQuery: "mimi",
    status: "online" as const,
  };
  updateTopicDraft("a", original);
  await sendDraft(
    "a",
    original,
    async () => {
      updateTopicDraft("a", next);
      throw denied;
    },
    { retryMeta: { mode: "direct", target, outboundText: "hello friend" } },
  );
  const directRecovery = getDraftSend("a").recovery!;
  assert.equal(canRetryRecovery(directRecovery, { sending: false, hasOnDirectSend: false }), false);
  assert.equal(canRetryRecovery(directRecovery, { sending: false, hasOnDirectSend: true }), true);
  let onSendCalls = 0;
  const directCalls: Array<{ dev: string; text: string }> = [];
  await retryRecoveryDraft({
    draftKey: "a",
    target: directRecovery.draft!,
    recovery: directRecovery,
    onSend: async () => { onSendCalls += 1; },
    onDirectSend: async (t, text) => { directCalls.push({ dev: t.friendDeviceId, text }); },
  });
  assert.equal(onSendCalls, 0);
  assert.deepEqual(directCalls, [{ dev: "dev-1", text: "hello friend" }]);
  assert.equal(getDraftSend("a").recovery, null);
});

test("saved delivery failure preserves earlier failed draft retryMeta while disabling retry on saved state", async () => {
  resetDraftStoreForTest();
  updateTopicDraft("a", original);
  await sendDraft(
    "a",
    original,
    async () => {
      updateTopicDraft("a", next);
      throw denied;
    },
    { retryMeta: { mode: "topic", delivery: "queue" } },
  );
  await sendDraft("a", next, async () => {
    throw new ApiError(429, "busy", undefined, undefined, undefined, { messageSaved: true });
  });
  const recovery = getDraftSend("a").recovery!;
  assert.equal(recovery.kind, "saved");
  assert.deepEqual(recovery.draft, original);
  assert.deepEqual(recovery.retryMeta, { mode: "topic", delivery: "queue" });
  assert.equal(canRetryRecovery(recovery, { sending: false, hasOnDirectSend: false }), false);
});

test("retrying same draft after clearing new input never duplicates draft or retryMeta on fail or saved", async () => {
  // Case 1: send with new draft -> fail -> clear new draft -> retry fails again.
  resetDraftStoreForTest();
  updateTopicDraft("a", original);
  await sendDraft(
    "a",
    original,
    async () => {
      updateTopicDraft("a", next);
      throw denied;
    },
    { retryMeta: { mode: "topic", delivery: "queue" } },
  );
  const firstRecovery = getDraftSend("a").recovery!;
  assert.deepEqual(firstRecovery.draft, original);
  updateTopicDraft("a", EMPTY_DRAFT);
  await retryRecoveryDraft({
    draftKey: "a",
    target: firstRecovery.draft!,
    recovery: firstRecovery,
    onSend: async () => {
      throw denied;
    },
  });
  assert.deepEqual(getTopicDraft("a"), original);
  const secondRecovery = getDraftSend("a").recovery!;
  assert.equal(secondRecovery.kind, "fail");
  assert.equal(secondRecovery.draft, undefined);
  assert.equal(secondRecovery.retryMeta, undefined);
  assert.equal(canRetryRecovery(secondRecovery, { sending: false, hasOnDirectSend: true }), false);

  // Case 2: same path encounters saved === true.
  resetDraftStoreForTest();
  updateTopicDraft("a", original);
  await sendDraft(
    "a",
    original,
    async () => {
      updateTopicDraft("a", next);
      throw denied;
    },
    { retryMeta: { mode: "topic", delivery: "queue" } },
  );
  const savedStartRecovery = getDraftSend("a").recovery!;
  updateTopicDraft("a", EMPTY_DRAFT);
  await retryRecoveryDraft({
    draftKey: "a",
    target: savedStartRecovery.draft!,
    recovery: savedStartRecovery,
    onSend: async () => {
      throw new ApiError(429, "busy", undefined, undefined, undefined, { messageSaved: true });
    },
  });
  assert.equal(getTopicDraft("a"), EMPTY_DRAFT);
  const savedRecovery = getDraftSend("a").recovery!;
  assert.equal(savedRecovery.kind, "saved");
  assert.equal(savedRecovery.draft, undefined);
  assert.equal(savedRecovery.retryMeta, undefined);
  assert.equal(canRetryRecovery(savedRecovery, { sending: false, hasOnDirectSend: true }), false);
});

test("sending tray delay gates fast sends, shows immediately on retry recovery, and tracks sendingStartedAt", async () => {
  resetDraftStoreForTest();
  assert.equal(getDraftSend("a").sendingStartedAt, null);

  let releaseSend!: () => void;
  const inflight = sendDraft("a", original, () => new Promise<void>((resolve) => {
    releaseSend = resolve;
  }));
  const active = getDraftSend("a");
  assert.equal(active.sending, true);
  assert.equal(typeof active.sendingStartedAt, "number");
  const t0 = active.sendingStartedAt!;

  assert.equal(getSendingTrayRemainingDelayMs(active, t0), SENDING_TRAY_DELAY_MS);
  assert.equal(getSendingTrayRemainingDelayMs(active, t0 + 300), SENDING_TRAY_DELAY_MS - 300);
  assert.equal(getSendingTrayRemainingDelayMs(active, t0 + SENDING_TRAY_DELAY_MS), 0);
  assert.equal(getSendingTrayRemainingDelayMs(active, t0 + SENDING_TRAY_DELAY_MS + 500), 0);
  // Clock jump backwards caps wait at the configured delay.
  assert.equal(getSendingTrayRemainingDelayMs(active, t0 - 5000), SENDING_TRAY_DELAY_MS);
  // Missing timestamp falls back to full delay; retry while recovery is open shows immediately.
  assert.equal(
    getSendingTrayRemainingDelayMs({ sending: true, sendingStartedAt: null, recovery: null }, t0),
    SENDING_TRAY_DELAY_MS,
  );
  assert.equal(
    getSendingTrayRemainingDelayMs(
      { sending: true, sendingStartedAt: t0, recovery: { kind: "fail", message: "boom", draft: original } },
      t0,
    ),
    0,
  );

  releaseSend();
  await inflight;
  assert.equal(getDraftSend("a").sending, false);
  assert.equal(getDraftSend("a").sendingStartedAt, null);
  assert.equal(getSendingTrayRemainingDelayMs(getDraftSend("a"), t0), 0);
});

test("approval draft key isolation, empty semantics, and empty-key fallback", () => {
  const origRemote = relayClient.isRemoteMode;
  const origActive = relayClient.getActiveHostId;
  try {
    relayClient.isRemoteMode = () => false;
    relayClient.getActiveHostId = () => "";
    assert.equal(resolveApprovalDraftKey(""), "");
    assert.equal(resolveApprovalDraftKey("apr-1"), JSON.stringify(["", "apr-1"]));
    assert.equal(resolveApprovalDraftKey("apr-1", "host-A"), JSON.stringify(["host-A", "apr-1"]));
    relayClient.isRemoteMode = () => true;
    relayClient.getActiveHostId = () => "";
    assert.equal(resolveApprovalDraftKey("apr-1"), "");
    relayClient.getActiveHostId = () => "host-C";
    assert.equal(resolveApprovalDraftKey("apr-1"), JSON.stringify(["host-C", "apr-1"]));
  } finally {
    relayClient.isRemoteMode = origRemote;
    relayClient.getActiveHostId = origActive;
  }

  assert.equal(isDraftEmpty(undefined), true);
  assert.equal(isDraftEmpty({ customNote: "", rejectReason: "", rejectOpen: false }), true);
  assert.equal(isDraftEmpty({ pickedOptId: "" }), false);
  assert.equal(isDraftEmpty({ customNote: "  " }), false);
  assert.equal(isDraftEmpty({ rejectReason: "\n" }), false);
  assert.equal(isDraftEmpty({ rejectOpen: true }), false);

  let local = applyDraftUpdate(undefined, () => ({ pickedOptId: "", customNote: "  mem " }));
  assert.equal(local?.pickedOptId, "");
  assert.equal(local?.customNote, "  mem ");
  local = applyDraftUpdate(local, () => ({ customNote: "" }));
  assert.equal(local, undefined);
});

test("approval drafts persist across reload, keep cleared options/whitespace, and never resurrect", async () => {
  const env = installMockBrowser();
  try {
    const k = resolveApprovalDraftKey("apr-1", "host-1");
    updateApprovalDraft(k, () => ({ pickedOptId: "", customNote: "  keep\n", rejectOpen: true, rejectReason: "  " }));
    flushApprovalDrafts();
    resetApprovalDraftStoreForTest();

    const restored = getApprovalDraftSnapshot(k);
    assert.equal(restored?.pickedOptId, "");
    assert.equal(restored?.customNote, "  keep\n");
    assert.equal(restored?.rejectOpen, true);
    assert.equal(restored?.rejectReason, "  ");

    updateApprovalDraft(k, (prev) => ({ ...prev, customNote: "pending" }));
    clearApprovalDraft(k);
    assert.equal(getApprovalDraftSnapshot(k), undefined);
    assert.equal(env.localStorage.getItem(APPROVAL_DRAFT_STORAGE_KEY), null);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(getApprovalDraftSnapshot(k), undefined);
    assert.equal(env.localStorage.getItem(APPROVAL_DRAFT_STORAGE_KEY), null);
  } finally {
    env.restore();
  }
});

test("approval draft clear flushes uncached keys and syncs subscribers per key", () => {
  const env = installMockBrowser();
  try {
    const kA = JSON.stringify(["host-1", "same"]);
    const kB = JSON.stringify(["host-2", "same"]);
    env.localStorage.setItem(APPROVAL_DRAFT_STORAGE_KEY, JSON.stringify({ [kA]: { customNote: "stale", updatedAt: 10 } }));
    let hitsA1 = 0;
    let hitsA2 = 0;
    let hitsB = 0;
    const u1 = subscribeApprovalDraft(kA, () => { hitsA1 += 1; });
    const u2 = subscribeApprovalDraft(kA, () => { hitsA2 += 1; });
    const u3 = subscribeApprovalDraft(kB, () => { hitsB += 1; });

    updateApprovalDraft(kA, () => ({ customNote: "hi" }));
    const snap = getApprovalDraftSnapshot(kA);
    assert.equal(hitsA1, 1);
    assert.equal(hitsA2, 1);
    assert.equal(hitsB, 0);
    updateApprovalDraft(kA, (prev) => ({ ...prev }));
    assert.equal(hitsA1, 1);
    assert.equal(getApprovalDraftSnapshot(kA), snap);

    resetApprovalDraftStoreForTest();
    clearApprovalDraft(kA);
    assert.equal(env.localStorage.getItem(APPROVAL_DRAFT_STORAGE_KEY), null);
    u1();
    u2();
    u3();
  } finally {
    env.restore();
  }
});

test("approval drafts merge cross-tab dirty keys and degrade when storage throws", () => {
  const env = installMockBrowser();
  try {
    const kA = JSON.stringify(["", "apr-A"]);
    const kB = JSON.stringify(["", "apr-B"]);
    updateApprovalDraft(kA, () => ({ customNote: "init-A" }));
    flushApprovalDrafts();

    env.localStorage.setItem(
      APPROVAL_DRAFT_STORAGE_KEY,
      JSON.stringify({
        [kA]: { customNote: "stale-A", updatedAt: 10 },
        [kB]: { customNote: "tab-B", updatedAt: 20 },
      }),
    );
    updateApprovalDraft(kA, () => ({ customNote: "edit-A" }));
    flushApprovalDrafts();
    const afterMerge = JSON.parse(env.localStorage.getItem(APPROVAL_DRAFT_STORAGE_KEY) || "{}") as Record<string, { customNote?: string }>;
    assert.equal(afterMerge[kA]?.customNote, "edit-A");
    assert.equal(afterMerge[kB]?.customNote, "tab-B");

    clearApprovalDraft(kA);
    const afterClear = JSON.parse(env.localStorage.getItem(APPROVAL_DRAFT_STORAGE_KEY) || "{}") as Record<string, { customNote?: string }>;
    assert.equal(afterClear[kA], undefined);
    assert.equal(afterClear[kB]?.customNote, "tab-B");

    // Storage event updates clean remote key without overwriting local dirty key.
    updateApprovalDraft(kA, () => ({ customNote: "dirty-A" }));
    env.dispatchWindow("storage", {
      key: APPROVAL_DRAFT_STORAGE_KEY,
      storageArea: env.localStorage,
      newValue: JSON.stringify({
        [kA]: { customNote: "stale-remote-A", updatedAt: 10 },
        [kB]: { customNote: "remote-B", updatedAt: 30 },
      }),
    });
    assert.equal(getApprovalDraftSnapshot(kA)?.customNote, "dirty-A");
    assert.equal(getApprovalDraftSnapshot(kB)?.customNote, "remote-B");

    // Storage unavailable falls back to in-memory cache.
    const prevWin = (globalThis as Record<string, unknown>).window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      get() { return { get localStorage() { throw new Error("SecurityError"); }, addEventListener() {}, removeEventListener() {} }; },
    });
    try {
      resetApprovalDraftStoreForTest();
      updateApprovalDraft(kA, () => ({ customNote: "mem-only" }));
      assert.equal(getApprovalDraftSnapshot(kA)?.customNote, "mem-only");
      flushApprovalDrafts();
      clearApprovalDraft(kA);
      assert.equal(getApprovalDraftSnapshot(kA), undefined);
    } finally {
      Object.defineProperty(globalThis, "window", { configurable: true, value: prevWin });
    }
  } finally {
    env.restore();
  }
});

test("approval drafts and topic drafts enforce separate 100-entry caps without evicting each other", () => {
  const env = installMockBrowser();
  try {
    updateTopicDraft("topic-keep", { text: "stay alive", attachments: [] });
    flushPersistedDrafts();

    for (let i = 0; i < MAX_APPROVAL_DRAFTS + 5; i += 1) {
      updateApprovalDraft(JSON.stringify(["", `apr-${i}`]), () => ({ customNote: `n-${i}` }));
    }
    flushApprovalDrafts();

    const approvals = JSON.parse(env.localStorage.getItem(APPROVAL_DRAFT_STORAGE_KEY) || "{}") as Record<string, unknown>;
    assert.equal(Object.keys(approvals).length, MAX_APPROVAL_DRAFTS);
    assert.equal(getApprovalDraftSnapshot(JSON.stringify(["", "apr-0"])), undefined);
    assert.equal(getTopicDraft("topic-keep").text, "stay alive");
    const topics = JSON.parse(env.localStorage.getItem(DRAFTS_STORAGE_KEY) || "{}") as Record<string, { text: string }>;
    assert.equal(topics["topic-keep"]?.text, "stay alive");
  } finally {
    env.restore();
  }
});

test("uploading-only topic drafts never evict 100 saved drafts, and unreadable storage never wipes data", () => {
  const env = installMockBrowser();
  try {
    // P1-1: 100 persisted topic drafts + 1 uploading-only draft keeps all 100 saved entries.
    const seed: Record<string, { text: string; attachments: []; updatedAt: number }> = {};
    for (let i = 0; i < 100; i += 1) seed[`t-${i}`] = { text: `d-${i}`, attachments: [], updatedAt: i + 1 };
    env.localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(seed));
    updateTopicDraft("t-uploading", {
      text: "",
      attachments: [{ localId: "u1", name: "a.png", size: 1, mimeType: "image/png", isImage: true, isText: false, status: "uploading" }],
    });
    flushPersistedDrafts();
    const afterUploading = JSON.parse(env.localStorage.getItem(DRAFTS_STORAGE_KEY) || "{}") as Record<string, unknown>;
    assert.equal(Object.keys(afterUploading).length, 100);
    assert.ok("t-0" in afterUploading);

    // P1-2: read failure during flush aborts write-back instead of overwriting existing entries.
    env.localStorage.setItem(APPROVAL_DRAFT_STORAGE_KEY, JSON.stringify({ before: { customNote: "keep", updatedAt: 1 } }));
    const origGet = env.localStorage.getItem.bind(env.localStorage);
    env.localStorage.getItem = () => { throw new Error("read failed"); };
    updateApprovalDraft("after", () => ({ customNote: "new" }));
    flushApprovalDrafts();
    env.localStorage.getItem = origGet;
    const afterReadErr = JSON.parse(env.localStorage.getItem(APPROVAL_DRAFT_STORAGE_KEY) || "{}") as Record<string, { customNote?: string }>;
    assert.equal(afterReadErr.before?.customNote, "keep");
    assert.equal(getApprovalDraftSnapshot("after")?.customNote, "new");

    // P1-3: quota failure on every write preserves dirty approval draft in memory.
    env.localStorage.quotaBytes = 0;
    updateApprovalDraft("active-mem", () => ({ customNote: "precious" }));
    flushApprovalDrafts();
    assert.equal(getApprovalDraftSnapshot("active-mem")?.customNote, "precious");
    env.localStorage.quotaBytes = null;

    // P2: unreadable sessionStorage during migration does not throw out of getTopicDraft.
    resetDraftStoreForTest();
    env.sessionStorage.getItem = () => { throw new Error("session read failed"); };
    assert.deepEqual(getTopicDraft("t-0").text, "d-0");
  } finally {
    env.restore();
  }
});
