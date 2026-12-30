import assert from "node:assert/strict";
import test from "node:test";
import { isSettled, messageFold } from "../src/lib/messageFold.ts";

test("messageFold folds long settled replies and honors streaming and explicit overrides", () => {
  assert.equal(messageFold(340, true), "plain");
  assert.equal(messageFold(341, true), "collapsed");
  assert.equal(messageFold(800, false), "plain");
  assert.equal(messageFold(800, isSettled("streaming")), "plain");
  assert.equal(messageFold(800, isSettled("interrupted")), "collapsed");
  assert.equal(messageFold(800, isSettled("error")), "collapsed");
  assert.equal(messageFold(800, true, undefined, "expanded"), "expanded");
  assert.equal(messageFold(800, true, false, "expanded"), "collapsed");
  assert.equal(messageFold(800, true, true), "expanded");
});
