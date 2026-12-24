import assert from "node:assert/strict";
import test from "node:test";
import {
  compareTopicVerticalOrder,
  resolveTopicSwitchEnterClass,
  resolveTopicSwitchExitClass,
} from "../src/components/chat/useTopicSwitchTransition.ts";

test("compareTopicVerticalOrder derives up/down direction and falls back to down", () => {
  assert.equal(compareTopicVerticalOrder(100, 140), "down");
  assert.equal(compareTopicVerticalOrder(200, 120), "up");
  assert.equal(compareTopicVerticalOrder(120, 120), "down");
  assert.equal(compareTopicVerticalOrder(null, 120), "down");
  assert.equal(compareTopicVerticalOrder(120, null), "down");
});

test("resolveTopicSwitchEnterClass alternates slots cleanly and stays empty when idle or exiting", () => {
  assert.equal(resolveTopicSwitchEnterClass("idle", "down", 1), "");
  assert.equal(resolveTopicSwitchEnterClass("exiting", "up", 2), "");
  assert.equal(resolveTopicSwitchEnterClass("entering", "down", 0), "is-switch-enter-down-a");
  assert.equal(resolveTopicSwitchEnterClass("entering", "down", 1), "is-switch-enter-down-b");
  assert.equal(resolveTopicSwitchEnterClass("entering", "up", 2), "is-switch-enter-up-a");
  assert.equal(resolveTopicSwitchEnterClass("entering", "up", 3), "is-switch-enter-up-b");
});

test("resolveTopicSwitchExitClass applies directional class only during exiting phase", () => {
  assert.equal(resolveTopicSwitchExitClass("idle", "down"), "");
  assert.equal(resolveTopicSwitchExitClass("entering", "up"), "");
  assert.equal(resolveTopicSwitchExitClass("exiting", "down"), "is-switch-exit-down");
  assert.equal(resolveTopicSwitchExitClass("exiting", "up"), "is-switch-exit-up");
});
