import assert from "node:assert/strict";
import test from "node:test";
import { isSettled, messageFold } from "../src/lib/messageFold.ts";

test("messageFold folds long settled replies and honors streaming and explicit overrides", () => {
  assert.equal(messageFold(340, true, false), "plain");
  assert.equal(messageFold(341, true, false), "collapsed");
  assert.equal(messageFold(800, false, false), "plain");
  assert.equal(messageFold(800, isSettled("streaming"), false), "plain");
  assert.equal(messageFold(800, isSettled("interrupted"), false), "collapsed");
  assert.equal(messageFold(800, isSettled("error"), false), "collapsed");
  assert.equal(messageFold(800, true, true), "expanded");
  assert.equal(messageFold(800, true, true, false), "collapsed");
  assert.equal(messageFold(800, true, false, true), "expanded");
});
