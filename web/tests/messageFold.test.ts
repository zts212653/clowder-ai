import assert from "node:assert/strict";
import test from "node:test";
import { focusWindowStartIndex } from "../src/lib/historyWindow.ts";
import {
  DEFAULT_REPLY_FOLD_MODE,
  MAX_SESSION_FOLD_OVERRIDES,
  REPLY_FOLD_MODE_STORAGE_KEY,
  clearSessionFoldOverrides,
  getSessionFoldOverride,
  isFirstUnreadView,
  isSettled,
  messageFold,
  readReplyFoldMode,
  resetSessionFoldOverridesForTest,
  setSessionFoldOverride,
  writeReplyFoldMode,
} from "../src/lib/messageFold.ts";

test("only completed replies over the threshold need a toggle", () => {
  assert.equal(messageFold(340, true, false), "plain");
  assert.equal(messageFold(341, true, false), "collapsed");
  assert.equal(messageFold(800, false, false), "plain");
  assert.equal(messageFold(200, true, true, true), "plain");
});

test("replies opened during the current visit stay open and explicit choices take precedence", () => {
  assert.equal(messageFold(800, true, true), "expanded");
  assert.equal(messageFold(800, true, true, false), "collapsed");
  assert.equal(messageFold(800, true, false, true), "expanded");
  assert.equal(messageFold(800, true, false), "collapsed");
});

test("redirected search expands top-anchored history before consuming the focus request", () => {
  const items = Array.from({ length: 90 }, (_, i) => ({ kind: "message" as const, message: { id: String(i) } }));
  const redirects = new Map([["work", "4"]]);
  const first = focusWindowStartIndex(items, 50, "work", redirects);
  assert.equal(first.target, "4");
  assert.equal(first.nextStartIndex, 0);
  assert.deepEqual(focusWindowStartIndex(items, first.nextStartIndex, "work", redirects), {
    target: "4",
    nextStartIndex: null,
  });
});

test("interrupted and failed long replies fold on re-entry while active replies stay visible", () => {
  assert.equal(messageFold(800, isSettled("interrupted"), false), "collapsed");
  assert.equal(messageFold(800, isSettled("error"), false), "collapsed");
  assert.equal(messageFold(800, isSettled("streaming"), false), "plain");
});

test("reply fold mode preference defaults to first-only and resists invalid or failing storage", () => {
  const store = new Map<string, string>();
  const memoryStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
  assert.equal(DEFAULT_REPLY_FOLD_MODE, "first-only");
  assert.equal(readReplyFoldMode(null), "first-only");
  assert.equal(readReplyFoldMode(memoryStorage), "first-only");

  writeReplyFoldMode("expanded", memoryStorage);
  assert.equal(store.get(REPLY_FOLD_MODE_STORAGE_KEY), "expanded");
  assert.equal(readReplyFoldMode(memoryStorage), "expanded");

  writeReplyFoldMode("first-only", memoryStorage);
  assert.equal(readReplyFoldMode(memoryStorage), "first-only");

  store.set(REPLY_FOLD_MODE_STORAGE_KEY, "invalid-value");
  assert.equal(readReplyFoldMode(memoryStorage), "first-only");

  const throwingStorage = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("quota");
    },
  };
  assert.equal(readReplyFoldMode(throwingStorage), "first-only");
  assert.doesNotThrow(() => writeReplyFoldMode("expanded", throwingStorage));
});

test("expanded mode defaults long settled replies open while keeping manual collapse and short/streaming guards", () => {
  assert.equal(messageFold(800, true, false, undefined, "first-only"), "collapsed");
  assert.equal(messageFold(800, true, false, undefined, "expanded"), "expanded");
  assert.equal(messageFold(800, true, false, false, "expanded"), "collapsed");
  assert.equal(messageFold(800, true, true, false, "expanded"), "collapsed");
  assert.equal(messageFold(800, true, false, true, "first-only"), "expanded");
  assert.equal(messageFold(800, false, false, undefined, "expanded"), "plain");
  assert.equal(messageFold(340, true, false, undefined, "expanded"), "plain");
});

test("session fold overrides persist across calls, refresh recency on read, and evict oldest entries", () => {
  resetSessionFoldOverridesForTest();
  try {
    assert.equal(getSessionFoldOverride("m0:b0"), undefined);
    setSessionFoldOverride("m0:b0", true);
    assert.equal(getSessionFoldOverride("m0:b0"), true);

    for (let i = 1; i < MAX_SESSION_FOLD_OVERRIDES; i++) {
      setSessionFoldOverride(`m${i}:b0`, i % 2 === 0);
    }
    // Reading m0 refreshes its recency so m1 becomes the oldest entry.
    assert.equal(getSessionFoldOverride("m0:b0"), true);

    setSessionFoldOverride("newest:b0", false);
    assert.equal(getSessionFoldOverride("m0:b0"), true);
    assert.equal(getSessionFoldOverride("m1:b0"), undefined);
    assert.equal(getSessionFoldOverride("newest:b0"), false);
  } finally {
    resetSessionFoldOverridesForTest();
  }
});

test("clearSessionFoldOverrides resets all stored manual overrides", () => {
  resetSessionFoldOverridesForTest();
  try {
    setSessionFoldOverride("a:b", true);
    setSessionFoldOverride("c:d", false);
    assert.equal(getSessionFoldOverride("a:b"), true);
    assert.equal(getSessionFoldOverride("c:d"), false);

    clearSessionFoldOverrides();
    assert.equal(getSessionFoldOverride("a:b"), undefined);
    assert.equal(getSessionFoldOverride("c:d"), undefined);
  } finally {
    resetSessionFoldOverridesForTest();
  }
});

test("isFirstUnreadView opens unread replies on entry regardless of turn and skips interactive cards", () => {
  assert.equal(
    isFirstUnreadView({
      hadUnreadOnEntry: true,
      entryLastReadSeq: 10,
      messageSeq: 11,
      hasInteractiveCard: false,
    }),
    true,
  );
  assert.equal(
    isFirstUnreadView({
      hadUnreadOnEntry: false,
      entryLastReadSeq: 0,
      messageSeq: 5,
      hasInteractiveCard: false,
    }),
    false,
  );
  assert.equal(
    isFirstUnreadView({
      hadUnreadOnEntry: true,
      entryLastReadSeq: 10,
      messageSeq: 10,
      hasInteractiveCard: false,
    }),
    false,
  );
  assert.equal(
    isFirstUnreadView({
      hadUnreadOnEntry: true,
      entryLastReadSeq: 10,
      messageSeq: 12,
      hasInteractiveCard: true,
    }),
    false,
  );
});
