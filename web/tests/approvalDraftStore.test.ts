import assert from "node:assert/strict";
import test from "node:test";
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
} from "../src/lib/approvalDraftStore.ts";
import { relayClient } from "../src/lib/relayClient.ts";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  failSetWhenEntriesOver: number | null = null;
  writeCount = 0;
  removeCount = 0;
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  key(index: number) {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string) {
    this.removeCount += 1;
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    if (this.failSetWhenEntriesOver !== null) {
      const parsed = JSON.parse(value) as Record<string, unknown>;
      if (Object.keys(parsed).length > this.failSetWhenEntriesOver) {
        throw new Error("QuotaExceededError");
      }
    }
    this.writeCount += 1;
    this.map.set(key, value);
  }
}

class FakeWindow extends EventTarget {
  addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
    super.addEventListener(type, listener, options);
  }
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) {
    super.removeEventListener(type, listener, options);
  }
}

function withEnv(storage: Storage | null, fn: (win: FakeWindow) => void | Promise<void>) {
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const fakeWin = new FakeWindow();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      if (storage === null) throw new Error("SecurityError: storage disabled");
      return storage;
    },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: fakeWin,
  });
  resetApprovalDraftStoreForTest();
  const restore = () => {
    resetApprovalDraftStoreForTest();
    if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
    if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
    else delete (globalThis as { window?: unknown }).window;
  };
  try {
    const res = fn(fakeWin);
    if (res && typeof (res as Promise<void>).then === "function") {
      return (res as Promise<void>).finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

test("resolveApprovalDraftKey isolates local, explicit host, and remote mode", () => {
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
    assert.equal(resolveApprovalDraftKey("apr-1", "host-B"), JSON.stringify(["host-B", "apr-1"]));

    relayClient.getActiveHostId = () => "host-C";
    assert.equal(resolveApprovalDraftKey("apr-1"), JSON.stringify(["host-C", "apr-1"]));
    assert.equal(resolveApprovalDraftKey("apr-1", "host-B"), JSON.stringify(["host-B", "apr-1"]));
  } finally {
    relayClient.isRemoteMode = origRemote;
    relayClient.getActiveHostId = origActive;
  }
});

test("isDraftEmpty preserves explicit cleared choice and whitespace text", () => {
  assert.equal(isDraftEmpty(undefined), true);
  assert.equal(isDraftEmpty({}), true);
  assert.equal(isDraftEmpty({ customNote: "", rejectReason: "", rejectOpen: false }), true);
  assert.equal(isDraftEmpty({ pickedOptId: "" }), false);
  assert.equal(isDraftEmpty({ customNote: "  " }), false);
  assert.equal(isDraftEmpty({ rejectReason: "\n" }), false);
  assert.equal(isDraftEmpty({ rejectOpen: true }), false);
});

test("approval drafts persist across simulated reload and clear without resurrecting", async () => {
  const storage = new MemoryStorage();
  await withEnv(storage, async () => {
    const k1 = resolveApprovalDraftKey("apr-1", "host-1");
    updateApprovalDraft(k1, () => ({ pickedOptId: "", customNote: "  keep me\n" }));
    updateApprovalDraft(k1, (prev) => ({ ...prev, rejectOpen: true, rejectReason: "reason" }));
    flushApprovalDrafts();

    // Simulate app reload: drop in-memory cache while keeping localStorage.
    resetApprovalDraftStoreForTest();
    const restored = getApprovalDraftSnapshot(k1);
    assert.equal(restored?.pickedOptId, "");
    assert.equal(restored?.customNote, "  keep me\n");
    assert.equal(restored?.rejectOpen, true);
    assert.equal(restored?.rejectReason, "reason");

    // Schedule debounced write then immediately clear; draft must not resurrect.
    updateApprovalDraft(k1, (prev) => ({ ...prev, customNote: "pending write" }));
    clearApprovalDraft(k1);
    assert.equal(getApprovalDraftSnapshot(k1), undefined);
    assert.equal(storage.getItem(APPROVAL_DRAFT_STORAGE_KEY), null);
    await new Promise((r) => setTimeout(r, 160));
    assert.equal(getApprovalDraftSnapshot(k1), undefined);
    assert.equal(storage.getItem(APPROVAL_DRAFT_STORAGE_KEY), null);
  });
});

test("subscribers sync per key with stable snapshots and isolate other keys", () => {
  const storage = new MemoryStorage();
  withEnv(storage, () => {
    const kA = JSON.stringify(["host-1", "same-id"]);
    const kB = JSON.stringify(["host-2", "same-id"]);
    let countA1 = 0;
    let countA2 = 0;
    let countB = 0;
    const u1 = subscribeApprovalDraft(kA, () => { countA1 += 1; });
    const u2 = subscribeApprovalDraft(kA, () => { countA2 += 1; });
    const u3 = subscribeApprovalDraft(kB, () => { countB += 1; });

    updateApprovalDraft(kA, () => ({ customNote: "hello" }));
    const snap1 = getApprovalDraftSnapshot(kA);
    assert.equal(countA1, 1);
    assert.equal(countA2, 1);
    assert.equal(countB, 0);

    // No-op update must not notify or change snapshot reference.
    updateApprovalDraft(kA, (prev) => ({ ...prev }));
    assert.equal(countA1, 1);
    assert.equal(getApprovalDraftSnapshot(kA), snap1);

    // Updating to empty removes the entry.
    updateApprovalDraft(kA, () => ({ customNote: "" }));
    assert.equal(getApprovalDraftSnapshot(kA), undefined);
    assert.equal(countA1, 2);
    u1();
    u2();
    u3();
  });
});

test("storage events merge remote updates without overwriting local dirty keys", () => {
  const storage = new MemoryStorage();
  withEnv(storage, (win) => {
    const kLocal = JSON.stringify(["", "local"]);
    const kRemote = JSON.stringify(["", "remote"]);
    let remoteNotified = 0;
    const unsub = subscribeApprovalDraft(kRemote, () => { remoteNotified += 1; });

    updateApprovalDraft(kLocal, () => ({ customNote: "mine" }));
    const ev = Object.assign(new Event("storage"), {
      key: APPROVAL_DRAFT_STORAGE_KEY,
      newValue: JSON.stringify({
        [kLocal]: { customNote: "stale-remote", updatedAt: 10 },
        [kRemote]: { pickedOptId: "opt-2", customNote: "from-other-tab", updatedAt: 20 },
      }),
    });
    win.dispatchEvent(ev);

    assert.equal(getApprovalDraftSnapshot(kLocal)?.customNote, "mine");
    assert.equal(getApprovalDraftSnapshot(kRemote)?.customNote, "from-other-tab");
    assert.equal(remoteNotified, 1);
    unsub();
  });
});

test("LRU caps drafts at 100 and quota errors evict oldest non-dirty entries", () => {
  const storage = new MemoryStorage();
  withEnv(storage, () => {
    for (let i = 0; i < MAX_APPROVAL_DRAFTS + 5; i += 1) {
      updateApprovalDraft(JSON.stringify(["", `apr-${i}`]), () => ({ customNote: `note-${i}` }));
    }
    flushApprovalDrafts();
    const persisted = JSON.parse(storage.getItem(APPROVAL_DRAFT_STORAGE_KEY) || "{}") as Record<string, unknown>;
    assert.equal(Object.keys(persisted).length, MAX_APPROVAL_DRAFTS);
    assert.equal(getApprovalDraftSnapshot(JSON.stringify(["", "apr-0"])), undefined);
    assert.equal(getApprovalDraftSnapshot(JSON.stringify(["", `apr-${MAX_APPROVAL_DRAFTS + 4}`]))?.customNote, `note-${MAX_APPROVAL_DRAFTS + 4}`);

    // Simulate tight quota: only 2 entries fit; active dirty edit must survive.
    storage.failSetWhenEntriesOver = 2;
    const activeKey = JSON.stringify(["", "active"]);
    updateApprovalDraft(activeKey, () => ({ customNote: "precious" }));
    flushApprovalDrafts();
    assert.equal(getApprovalDraftSnapshot(activeKey)?.customNote, "precious");
    const afterQuota = JSON.parse(storage.getItem(APPROVAL_DRAFT_STORAGE_KEY) || "{}") as Record<string, unknown>;
    assert.ok(Object.keys(afterQuota).length <= 2);
    assert.ok(activeKey in afterQuota);
  });
});

test("store degrades gracefully to in-memory when localStorage throws", () => {
  withEnv(null, () => {
    const k = resolveApprovalDraftKey("apr-mem");
    updateApprovalDraft(k, () => ({ customNote: "still works" }));
    assert.equal(getApprovalDraftSnapshot(k)?.customNote, "still works");
    flushApprovalDrafts();
    clearApprovalDraft(k);
    assert.equal(getApprovalDraftSnapshot(k), undefined);
  });
});

test("flushApprovalDrafts merges dirty keys with existing storage and skips clean writes", () => {
  const storage = new MemoryStorage();
  withEnv(storage, () => {
    const kA = JSON.stringify(["", "apr-A"]);
    const kB = JSON.stringify(["", "apr-B"]);

    // Seed store before another tab writes kB directly into storage.
    updateApprovalDraft(kA, () => ({ customNote: "initial-A" }));
    flushApprovalDrafts();
    const writesAfterSeed = storage.writeCount;

    // Clean flush must not rewrite or remove storage.
    flushApprovalDrafts();
    assert.equal(storage.writeCount, writesAfterSeed);
    assert.equal(storage.removeCount, 0);

    // Another tab adds kB; local tab edits kA -> flush preserves both.
    storage.setItem(
      APPROVAL_DRAFT_STORAGE_KEY,
      JSON.stringify({
        [kA]: { customNote: "initial-A", updatedAt: 10 },
        [kB]: { customNote: "other-tab-B", updatedAt: 20 },
      }),
    );
    updateApprovalDraft(kA, () => ({ customNote: "edited-A" }));
    flushApprovalDrafts();
    let persisted = JSON.parse(storage.getItem(APPROVAL_DRAFT_STORAGE_KEY) || "{}") as Record<string, { customNote?: string }>;
    assert.equal(persisted[kA]?.customNote, "edited-A");
    assert.equal(persisted[kB]?.customNote, "other-tab-B");

    // Local tab clears kA -> flush must keep kB intact.
    clearApprovalDraft(kA);
    persisted = JSON.parse(storage.getItem(APPROVAL_DRAFT_STORAGE_KEY) || "{}") as Record<string, { customNote?: string }>;
    assert.equal(persisted[kA], undefined);
    assert.equal(persisted[kB]?.customNote, "other-tab-B");
  });
});

test("applyDraftUpdate supports empty-key fallback without touching localStorage", () => {
  const storage = new MemoryStorage();
  withEnv(storage, () => {
    let draft = applyDraftUpdate(undefined, () => ({ pickedOptId: "", customNote: "  local only " }));
    assert.equal(draft?.pickedOptId, "");
    assert.equal(draft?.customNote, "  local only ");
    draft = applyDraftUpdate(draft, () => ({ customNote: "" }));
    assert.equal(draft, undefined);

    updateApprovalDraft("", () => ({ customNote: "ignored" }));
    flushApprovalDrafts();
    assert.equal(storage.writeCount, 0);
    assert.equal(storage.getItem(APPROVAL_DRAFT_STORAGE_KEY), null);
  });
});

test("storage events ignore unrelated storageArea and eviction notifies dropped keys", () => {
  const storage = new MemoryStorage();
  const otherArea = new MemoryStorage();
  withEnv(storage, (win) => {
    const k0 = JSON.stringify(["", "evict-0"]);
    let k0Notified = 0;
    const unsub = subscribeApprovalDraft(k0, () => { k0Notified += 1; });

    updateApprovalDraft(k0, () => ({ customNote: "keep" }));
    const ev = Object.assign(new Event("storage"), {
      key: null,
      newValue: null,
      storageArea: otherArea,
    });
    win.dispatchEvent(ev);
    assert.equal(getApprovalDraftSnapshot(k0)?.customNote, "keep");

    const beforeEvict = k0Notified;
    for (let i = 1; i <= MAX_APPROVAL_DRAFTS; i += 1) {
      updateApprovalDraft(JSON.stringify(["", `evict-${i}`]), () => ({ customNote: `n-${i}` }));
    }
    assert.equal(getApprovalDraftSnapshot(k0), undefined);
    assert.ok(k0Notified > beforeEvict);
    unsub();
  });
});
