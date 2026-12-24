import assert from "node:assert/strict";
import test from "node:test";
import { MobileStartupStream } from "../src/lib/mobileStartupStream.ts";

test("only an uninterrupted subscription to a single host covers a startup read", async () => {
  const stream = new MobileStartupStream("a");
  const pending = stream.beforeRead();
  stream.setReady(true);
  const revision = await pending;
  assert.equal(stream.coversRead(revision, stream, 1), true);
  assert.equal(stream.coversRead(revision, stream, 2), false);
  assert.equal(stream.coversRead(revision, null, 1), false);
  assert.equal(stream.coversRead(revision, new MobileStartupStream("a"), 1), false);
  stream.changed();
  assert.equal(stream.coversRead(revision, stream, 1), false);
  assert.equal(stream.coversRead(await stream.beforeRead(), stream, 1), true);
});

test("a reconnect during a read requires a fresh snapshot even when the host is back", async () => {
  const stream = new MobileStartupStream("a");
  stream.setReady(true);
  const revision = await stream.beforeRead();
  stream.setReady(false);
  assert.equal(stream.coversRead(revision, stream, 1), false);
  stream.setReady(true);
  assert.equal(stream.coversRead(revision, stream, 1), false);
});

test("reordering topics or editing the profile mid-load invalidates the initial snapshot", async () => {
  const stream = new MobileStartupStream("a");
  let resyncs = 0;
  const events = stream.handlers(() => { resyncs++; });
  events.onReady();
  for (const update of [events.onTopicsReordered, events.onUserProfileUpdated]) {
    const revision = await stream.beforeRead();
    update();
    assert.equal(stream.coversRead(revision, stream, 1), false);
  }
  assert.equal(resyncs, 0);
  const revision = await stream.beforeRead();
  events.onResync();
  assert.equal(stream.coversRead(revision, stream, 1), false);
  events.onDisconnect();
  events.onReconnect();
  assert.equal(resyncs, 2);
});

test("a missing or late ready event never suppresses recovery", async () => {
  const stream = new MobileStartupStream("a");
  const revision = await stream.beforeRead(1);
  assert.equal(revision, null);
  stream.setReady(true);
  assert.equal(stream.coversRead(revision, stream, 1), false);
  stream.setReady(false);
  const waiting = stream.beforeRead();
  stream.setReady(false);
  assert.equal(await waiting, null);
});
