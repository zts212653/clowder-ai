import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  groupCatToAgent,
  groupIdFromTopic,
  isGroupTopic,
  parseGroupEventMeta,
} from "../src/lib/api/groups.ts";

describe("cat groups client helpers", () => {
  it("recognizes group topics and extracts group IDs", () => {
    assert.equal(isGroupTopic({ externalKey: "clowder:group:rg_abc123" }), true);
    assert.equal(groupIdFromTopic({ externalKey: "clowder:group:rg_abc123" }), "rg_abc123");
    assert.equal(isGroupTopic({ externalKey: "clowder:friend:dev1" }), false);
    assert.equal(groupIdFromTopic({ externalKey: "clowder:friend:dev1" }), "");
  });

  it("parses encoded group message metadata for human and remote cat rows", () => {
    const catMeta = parseGroupEventMeta("kind=cat|owner=老王|cat=小橘|color=#D97757|adapter=claude|replyTo=政东|dev=abc");
    assert.equal(catMeta.kind, "cat");
    assert.equal(catMeta.owner, "老王");
    assert.equal(catMeta.cat, "小橘");
    assert.equal(catMeta.replyTo, "政东");

    const humanMeta = parseGroupEventMeta("kind=human|owner=林溪|dev=def");
    assert.equal(humanMeta.kind, "human");
    assert.equal(humanMeta.owner, "林溪");
  });

  it("maps group cats to Agent objects for AgentAvatar", () => {
    const ag = groupCatToAgent({ id: "c1", name: "小橘", color: "#D97757", adapter: "claude" });
    assert.equal(ag.name, "小橘");
    assert.equal(ag.color, "#D97757");
    assert.equal(ag.available, true);
  });
});
