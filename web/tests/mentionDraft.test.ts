import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, CatCafePreset } from "../src/lib/api.ts";
import {
  clearMentionsInDraft,
  inspectDraftMentions,
  toggleAgentMentionInDraft,
  toggleAllMentionInDraft,
} from "../src/lib/mentionDraft.ts";

function makeAgent(partial: Partial<Agent> & Pick<Agent, "id" | "name">): Agent {
  return {
    displayName: partial.displayName ?? partial.name,
    customName: partial.customName ?? false,
    avatar: "",
    color: "#3186FF",
    adapter: partial.adapter ?? "antigravity",
    model: "",
    aliases: partial.aliases ?? [],
    available: partial.available ?? true,
    createdAt: "",
    updatedAt: "",
    ...partial,
  };
}

const BANBAN_FENG = makeAgent({
  id: "fb14f044",
  name: "斑斑·丰",
  displayName: "斑斑·丰",
  customName: true,
  adapter: "antigravity",
});

const BANBAN = makeAgent({
  id: "antigravity",
  name: "斑斑",
  displayName: "斑斑",
  customName: false,
  adapter: "antigravity",
});

const YANYAN = makeAgent({
  id: "codex",
  name: "砚砚",
  displayName: "砚砚",
  customName: false,
  adapter: "codex",
});

const PRESETS: CatCafePreset[] = [
  {
    adapter: "antigravity",
    nickname: "斑斑",
    nicknameZh: "斑斑",
    nicknameEn: "Banban",
    breed: "",
    minimalName: "Antigravity",
    avatar: "",
    accentColor: "#3186FF",
  },
];

test("prefix names separated by middot (斑斑·丰 vs 斑斑) never falsely cross-select", () => {
  const agents = [BANBAN, BANBAN_FENG, YANYAN];

  // Selecting 斑斑·丰 inserts @斑斑·丰 and ONLY marks 斑斑·丰 as selected.
  const draft1 = toggleAgentMentionInDraft("", BANBAN_FENG, agents, PRESETS);
  assert.equal(draft1, "@斑斑·丰 ");
  const s1 = inspectDraftMentions(draft1, agents, PRESETS);
  assert.deepEqual([...s1.mentionedAgentIds], ["fb14f044"]);
  assert.equal(s1.mentionedAll, false);

  // Clicking 斑斑 adds @斑斑 cleanly alongside @斑斑·丰.
  const draft2 = toggleAgentMentionInDraft(draft1, BANBAN, agents, PRESETS);
  assert.equal(draft2, "@斑斑·丰 @斑斑 ");
  const s2 = inspectDraftMentions(draft2, agents, PRESETS);
  assert.deepEqual([...s2.mentionedAgentIds], ["fb14f044", "antigravity"]);

  // Unchecking 斑斑 removes ONLY @斑斑 and never slices @斑斑·丰 into ·丰.
  const draft3 = toggleAgentMentionInDraft(draft2, BANBAN, agents, PRESETS);
  assert.equal(draft3, "@斑斑·丰 ");
  const s3 = inspectDraftMentions(draft3, agents, PRESETS);
  assert.deepEqual([...s3.mentionedAgentIds], ["fb14f044"]);

  // Unchecking 斑斑·丰 clears it completely.
  const draft4 = toggleAgentMentionInDraft(draft3, BANBAN_FENG, agents, PRESETS);
  assert.equal(draft4, "");
  assert.equal(inspectDraftMentions(draft4, agents, PRESETS).mentionedAgentIds.size, 0);
});

test("prefix names separated by spaces or dots keep handles intact on insert/remove/clear", () => {
  const shortCat = makeAgent({ id: "cat", name: "猫", customName: true });
  const spacedCat = makeAgent({ id: "cat-space", name: "猫 助手", customName: true });
  const dottedCat = makeAgent({ id: "cat-dot", name: "猫.2", customName: true });
  const agents = [shortCat, spacedCat, dottedCat];

  let draft = toggleAgentMentionInDraft("帮我看下", spacedCat, agents);
  assert.equal(draft, "@猫 助手 帮我看下");
  assert.deepEqual([...inspectDraftMentions(draft, agents).mentionedAgentIds], ["cat-space"]);

  // Inserting another member after a spaced leading handle must not split "@猫 助手".
  draft = toggleAgentMentionInDraft(draft, dottedCat, agents);
  assert.equal(draft, "@猫 助手 @猫.2 帮我看下");
  assert.deepEqual(
    [...inspectDraftMentions(draft, agents).mentionedAgentIds],
    ["cat-space", "cat-dot"],
  );

  // Clear removes all mentions cleanly regardless of agent order.
  assert.equal(clearMentionsInDraft(draft, agents), "帮我看下");
});

test("tier precedence: custom agent name beats default preset alias without double selection", () => {
  const customBanban = makeAgent({
    id: "custom-1",
    name: "斑斑",
    displayName: "斑斑",
    customName: true,
    adapter: "codex",
  });
  const defaultAg = makeAgent({
    id: "antigravity",
    name: "Antigravity",
    displayName: "Antigravity",
    customName: false,
    adapter: "antigravity",
  });
  const agents = [defaultAg, customBanban];

  const state = inspectDraftMentions("@斑斑 看一下", agents, PRESETS);
  assert.deepEqual([...state.mentionedAgentIds], ["custom-1"]);
});

test("code spans, fenced blocks, URLs, and emails are ignored and never modified on toggle or clear", () => {
  const agents = [BANBAN_FENG, BANBAN, YANYAN];
  const body = "检查 `@斑斑` 和 https://example.com/@斑斑 以及 a@斑斑.com\n```\n@斑斑·丰\n  keep  indent\n```";
  const withMention = toggleAgentMentionInDraft(body, BANBAN, agents, PRESETS);
  assert.equal(withMention, `@斑斑 ${body}`);
  assert.deepEqual([...inspectDraftMentions(withMention, agents, PRESETS).mentionedAgentIds], ["antigravity"]);

  // Toggling 斑斑 off restores exact original body without touching code/URL/indentation.
  assert.equal(toggleAgentMentionInDraft(withMention, BANBAN, agents, PRESETS), body);

  // Body alone has zero active mentions.
  assert.equal(inspectDraftMentions(body, agents, PRESETS).mentionedAgentIds.size, 0);
  assert.equal(clearMentionsInDraft(body, agents, PRESETS), body);
});

test("toggleAll and clearMentions handle @all, @全体, @topic and individual mentions cleanly", () => {
  const agents = [BANBAN_FENG, BANBAN, YANYAN];

  const d1 = toggleAllMentionInDraft("@斑斑·丰 @斑斑 请评审", agents, PRESETS);
  assert.equal(d1, "@all 请评审");
  assert.equal(inspectDraftMentions(d1, agents, PRESETS).mentionedAll, true);

  // Picking one member while @all is active replaces @all with that member.
  const d2 = toggleAgentMentionInDraft(d1, BANBAN_FENG, agents, PRESETS);
  assert.equal(d2, "@斑斑·丰 请评审");
  assert.equal(inspectDraftMentions(d2, agents, PRESETS).mentionedAll, false);
  assert.deepEqual([...inspectDraftMentions(d2, agents, PRESETS).mentionedAgentIds], ["fb14f044"]);

  // Toggling @全体 off strips it cleanly.
  assert.equal(toggleAllMentionInDraft("@全体 同步一下", agents, PRESETS), "同步一下");

  // Clear removes @topic as well as individual mentions.
  assert.equal(clearMentionsInDraft("@topic @斑斑·丰 总结一下", agents, PRESETS), "总结一下");
});
