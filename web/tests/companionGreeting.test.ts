import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  msUntilGreetingExpiry,
  resolveActiveDraftGreeting,
} from "../src/lib/companionGreeting.ts";

describe("companionGreeting helpers", () => {
  const now = Date.parse("2026-12-24T12:00:00Z");

  it("returns null for empty or whitespace-only text", () => {
    assert.equal(resolveActiveDraftGreeting(null, now), null);
    assert.equal(
      resolveActiveDraftGreeting({ text: "   ", updatedAt: "2026-12-24T11:00:00Z" }, now),
      null,
    );
  });

  it("returns active greeting before expiry and null at or after expiry", () => {
    const greeting = {
      text: "刚发完 beta.5，要不要把尾巴清了？",
      agentId: "antigravity",
      agentName: "斑斑",
      updatedAt: "2026-12-24T11:48:00Z",
      expiresAt: "2026-12-24T18:00:00Z",
    };
    assert.equal(resolveActiveDraftGreeting(greeting, now), greeting);
    assert.equal(
      resolveActiveDraftGreeting(greeting, Date.parse("2026-12-24T18:00:00Z")),
      null,
    );
    assert.equal(
      resolveActiveDraftGreeting(greeting, Date.parse("2026-12-24T18:00:01Z")),
      null,
    );
  });

  it("handles missing or invalid expiresAt gracefully", () => {
    const noExpiry = {
      text: "今天先搞哪件？",
      updatedAt: "2026-12-24T11:00:00Z",
    };
    assert.equal(resolveActiveDraftGreeting(noExpiry, now), noExpiry);
    assert.equal(msUntilGreetingExpiry(noExpiry, now), null);

    const badExpiry = {
      text: "今天先搞哪件？",
      updatedAt: "2026-12-24T11:00:00Z",
      expiresAt: "not-a-date",
    };
    assert.equal(resolveActiveDraftGreeting(badExpiry, now), badExpiry);
    assert.equal(msUntilGreetingExpiry(badExpiry, now), null);
  });

  it("clamps long expiry timers safely within 24h", () => {
    const farFuture = {
      text: "测试长过期",
      updatedAt: "2026-12-24T11:00:00Z",
      expiresAt: "2026-12-30T12:00:00Z",
    };
    assert.equal(msUntilGreetingExpiry(farFuture, now), 24 * 60 * 60 * 1000);

    const soon = {
      text: "测试短过期",
      updatedAt: "2026-12-24T11:00:00Z",
      expiresAt: "2026-12-24T12:05:00Z",
    };
    assert.equal(msUntilGreetingExpiry(soon, now), 5 * 60 * 1000);
  });
});
