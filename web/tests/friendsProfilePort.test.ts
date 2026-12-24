import assert from "node:assert/strict";
import test from "node:test";
import {
  detectFriendInput,
  parseLanPortDraft,
  resolveLanPortRollback,
} from "../src/components/friends/friendsUtils.ts";

test("parseLanPortDraft accepts 0..65535 integer strings and rejects invalid inputs", () => {
  assert.equal(parseLanPortDraft("0"), 0);
  assert.equal(parseLanPortDraft("18991"), 18991);
  assert.equal(parseLanPortDraft(" 65535 "), 65535);
  assert.equal(parseLanPortDraft("003131"), 3131);

  assert.equal(parseLanPortDraft(""), null);
  assert.equal(parseLanPortDraft("   "), null);
  assert.equal(parseLanPortDraft("-1"), null);
  assert.equal(parseLanPortDraft("65536"), null);
  assert.equal(parseLanPortDraft("3131a"), null);
  assert.equal(parseLanPortDraft("31.31"), null);
});

test("resolveLanPortRollback restores server port when rejected draft is unchanged", () => {
  assert.equal(resolveLanPortRollback("3131", 3131, 18991), "18991");
  assert.equal(resolveLanPortRollback("003131", 3131, 18991), "18991");
  assert.equal(resolveLanPortRollback("3131", 3131, 0), "0");
  // Preserves newer input if the user already started typing another port while request was in flight.
  assert.equal(resolveLanPortRollback("18992", 3131, 18991), "18992");
});

test("detectFriendInput recognizes permanent Friend IDs and offline cards", () => {
  assert.deepEqual(detectFriendInput(""), { kind: "empty", normalized: "" });
  assert.deepEqual(detectFriendInput("8f3ac91d2b047e11"), {
    kind: "id",
    normalized: "8F3A-C91D-2B04-7E11",
  });
  assert.deepEqual(detectFriendInput("8F3A · C91D · 2B04 · 7E11"), {
    kind: "id",
    normalized: "8F3A-C91D-2B04-7E11",
  });
  assert.deepEqual(
    detectFriendInput("来我的猫咖串门，在「好友 → 添加」输入我的猫咖号：8F3A-C91D-2B04-7E11"),
    { kind: "id", normalized: "8F3A-C91D-2B04-7E11" },
  );
  assert.deepEqual(detectFriendInput("局域网扫这个：clowder-card://abc123_XYZ-9"), {
    kind: "card",
    normalized: "clowder-card://abc123_XYZ-9",
  });
  assert.deepEqual(detectFriendInput("CAT-7K9P-X3M2"), {
    kind: "unknown",
    normalized: "CAT-7K9P-X3M2",
  });
});
