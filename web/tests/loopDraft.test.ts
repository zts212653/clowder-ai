import assert from "node:assert/strict";
import test from "node:test";
import { loopDraftText } from "../src/lib/loopDraft.ts";

const loop = { id: "lp1", title: "Review", desc: "Check details" };

test("loop draft includes its source topic with escaped title", () => {
  assert.equal(loopDraftText({ ...loop, sourceTopicId: "t1", sourceTopicTitle: "[Plan]" }),
    "Check details\n\n[\\[Plan\\]](clowder://topic/t1)");
});

test("loop draft falls back to title and loop link without description or source", () => {
  assert.equal(loopDraftText({ ...loop, desc: " " }), "Review\n\n[Review](clowder://loop/lp1)");
});
