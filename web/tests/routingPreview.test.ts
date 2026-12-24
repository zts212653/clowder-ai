import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, RoutingDecision } from "../src/lib/api.ts";
import {
  computeDraftRoutingPreview,
  computeTopicRoutingPreview,
  planRemoteRoutingPreview,
  sameRoutingDecision,
  summarizeRoutingPreview,
} from "../src/lib/routingPreview.ts";

const AGENTS: Agent[] = [
  {
    id: "claude",
    name: "claude",
    displayName: "林深",
    avatar: "",
    color: "#2383e2",
    adapter: "claude",
    model: "claude-opus-4-6",
    aliases: ["opus"],
    available: true,
    createdAt: "",
    updatedAt: "",
  },
  {
    id: "codex",
    name: "codex",
    displayName: "Codex",
    avatar: "",
    color: "#0f7b6c",
    adapter: "codex",
    model: "gpt-5.4",
    aliases: ["gpt"],
    available: true,
    createdAt: "",
    updatedAt: "",
  },
  {
    id: "gemini",
    name: "gemini",
    displayName: "Gemini",
    avatar: "",
    color: "#c47f17",
    adapter: "gemini",
    model: "gemini-3-pro",
    aliases: [],
    available: true,
    createdAt: "",
    updatedAt: "",
  },
  {
    id: "offline",
    name: "offline",
    displayName: "Offline",
    avatar: "",
    color: "#888",
    adapter: "mock",
    model: "mock",
    aliases: [],
    available: false,
    createdAt: "",
    updatedAt: "",
  },
];

test("computeDraftRoutingPreview: defaults to selected lead, then first available agent", () => {
  const withLead = computeDraftRoutingPreview("帮我梳理下这个方案", AGENTS, "codex");
  assert.equal(withLead.explicit, false);
  assert.equal(withLead.layer, "fallback");
  assert.deepEqual(withLead.targetAgentIds, ["codex"]);
  assert.equal(withLead.mode, "execute");
  assert.match(withLead.reason ?? "", /统筹/);

  const offlineLead = computeDraftRoutingPreview("帮我梳理下这个方案", AGENTS, "offline");
  assert.deepEqual(offlineLead.targetAgentIds, ["claude"]);

  const noLead = computeDraftRoutingPreview("", AGENTS, "");
  assert.deepEqual(noLead.targetAgentIds, ["claude"]);
});

test("computeDraftRoutingPreview: explicit mentions, aliases, @全体, #execute, and code/email exclusion", () => {
  const byAlias = computeDraftRoutingPreview("@opus 看下这里", AGENTS, "codex");
  assert.equal(byAlias.explicit, true);
  assert.deepEqual(byAlias.targetAgentIds, ["claude"]);
  assert.equal(byAlias.mode, "execute");

  const multiSerial = computeDraftRoutingPreview("@codex @gemini #execute 依次执行", AGENTS, "");
  assert.equal(multiSerial.explicit, true);
  assert.deepEqual(multiSerial.targetAgentIds, ["codex", "gemini"]);
  assert.equal(multiSerial.mode, "execute");

  const allZh = computeDraftRoutingPreview("@全体 各给一个思路", AGENTS, "");
  assert.equal(allZh.explicit, true);
  assert.deepEqual(allZh.targetAgentIds, ["claude", "codex", "gemini"]);
  assert.equal(allZh.mode, "ideate");

  const ignored = computeDraftRoutingPreview(
    "邮件 test@codex.com 或 `@gemini` 或 ```\n@codex\n``` 不算提及",
    AGENTS,
    "claude",
  );
  assert.equal(ignored.explicit, false);
  assert.deepEqual(ignored.targetAgentIds, ["claude"]);
});

test("summarizeRoutingPreview: covers fallback reasons, steer, and explicit modes", () => {
  const leadSummary = summarizeRoutingPreview(
    {
      targetAgentIds: ["claude"],
      mode: "execute",
      critique: false,
      explicit: false,
      layer: "fallback",
      reason: "默认交给话题统筹",
    },
    AGENTS,
  );
  assert.equal(leadSummary.kind, "fallback");
  assert.equal(leadSummary.shortTag, "统筹");
  assert.equal(leadSummary.targets[0]?.id, "claude");

  const prevMentionSummary = summarizeRoutingPreview(
    {
      targetAgentIds: ["codex"],
      mode: "execute",
      critique: false,
      explicit: false,
      layer: "fallback",
      reason: "沿用上次 @ 的首位成员",
    },
    AGENTS,
  );
  assert.equal(prevMentionSummary.kind, "fallback");
  assert.equal(prevMentionSummary.shortTag, "上次");

  const replierSummary = summarizeRoutingPreview(
    {
      targetAgentIds: ["gemini"],
      mode: "execute",
      critique: false,
      explicit: false,
      layer: "fallback",
      reason: "沿用最近回复的成员",
    },
    AGENTS,
  );
  assert.equal(replierSummary.shortTag, "最近");

  const steerSummary = summarizeRoutingPreview(
    {
      targetAgentIds: ["codex"],
      steeredAgentIds: ["codex"],
      mode: "ideate",
      critique: false,
      explicit: false,
      layer: "layer1_steer",
      reason: "将实时插话给正在干活的成员",
    },
    AGENTS,
  );
  assert.equal(steerSummary.kind, "steer");
  assert.equal(steerSummary.steered, true);
  assert.equal(steerSummary.targets.length, 1);

  const explicitSteer: RoutingDecision = {
    targetAgentIds: ["codex"],
    steeredAgentIds: ["codex"],
    mode: "execute",
    critique: false,
    explicit: true,
    layer: "layer1_explicit",
  };
  const explicitSteerSummary = summarizeRoutingPreview(explicitSteer, AGENTS);
  assert.equal(explicitSteerSummary.kind, "explicit");
  assert.equal(explicitSteerSummary.shortTag, "插话");

  const explicitAllSummary = summarizeRoutingPreview(
    {
      targetAgentIds: ["claude", "codex", "gemini"],
      mode: "ideate",
      critique: false,
      explicit: true,
      layer: "layer1_explicit",
    },
    AGENTS,
  );
  assert.equal(explicitAllSummary.kind, "explicit");
  assert.equal(explicitAllSummary.allSelected, true);
  assert.equal(explicitAllSummary.shortTag, "并行");
});

test("computeDraftRoutingPreview: excludes runtimeUnavailable agents from @all, mentions, and fallback lead", () => {
  const agentsWithUnready: Agent[] = [
    ...AGENTS,
    {
      id: "deepseek",
      name: "鲸鲸",
      displayName: "鲸鲸",
      avatar: "",
      color: "#4D6BFE",
      adapter: "deepseek",
      model: "",
      reasoningEffort: "",
      aliases: ["ds"],
      available: true,
      runtimeUnavailable: true,
      runtimeUnavailableReason: "未配置 DEEPSEEK_API_KEY",
      createdAt: "",
      updatedAt: "",
    },
  ];

  const all = computeDraftRoutingPreview("@all 看看", agentsWithUnready, "");
  assert.deepEqual(all.targetAgentIds, ["claude", "codex", "gemini"]);

  const unreadyLead = computeDraftRoutingPreview("帮我看看", agentsWithUnready, "deepseek");
  assert.deepEqual(unreadyLead.targetAgentIds, ["claude"]);

  const mentionUnready = computeDraftRoutingPreview("@鲸鲸 看下", agentsWithUnready, "");
  assert.equal(mentionUnready.explicit, false);
  assert.deepEqual(mentionUnready.targetAgentIds, ["claude"]);
});

test("computeTopicRoutingPreview: mirrors backend steer and fallback priority synchronously", () => {
  const steer = computeTopicRoutingPreview({
    text: "帮我顺便检查下边界",
    agents: AGENTS,
    leadAgentId: "claude",
    activeAgents: ["codex"],
  });
  assert.equal(steer.explicit, false);
  assert.equal(steer.layer, "layer1_steer");
  assert.deepEqual(steer.targetAgentIds, ["codex"]);
  assert.deepEqual(steer.steeredAgentIds, ["codex"]);
  assert.equal(steer.mode, "ideate");

  const explicitSteer = computeTopicRoutingPreview({
    text: "@codex @gemini 一起看",
    agents: AGENTS,
    activeAgents: ["codex"],
  });
  assert.equal(explicitSteer.explicit, true);
  assert.deepEqual(explicitSteer.targetAgentIds, ["codex", "gemini"]);
  assert.deepEqual(explicitSteer.steeredAgentIds, ["codex"]);

  const lastMention = computeTopicRoutingPreview({
    text: "",
    agents: AGENTS,
    messages: [
      { channel: "public", senderType: "user", content: "@gemini 帮我跑下测试", status: "complete" },
      { channel: "public", senderType: "agent", agentId: "codex", content: "完成", status: "complete" },
      { channel: "dm", senderType: "user", content: "@claude 私聊不算", status: "complete" },
    ],
  });
  assert.equal(lastMention.layer, "fallback");
  assert.deepEqual(lastMention.targetAgentIds, ["gemini"]);
  assert.match(lastMention.reason ?? "", /上次/);

  const lastReplier = computeTopicRoutingPreview({
    text: "",
    agents: AGENTS,
    messages: [
      { channel: "public", senderType: "user", content: "普通提问", status: "complete" },
      { channel: "public", senderType: "agent", agentId: "codex", content: "答复", status: "complete" },
      { channel: "public", senderType: "agent", agentId: "gemini", content: "输出中", status: "streaming" },
    ],
  });
  assert.deepEqual(lastReplier.targetAgentIds, ["codex"]);
  assert.match(lastReplier.reason ?? "", /最近/);

  const uncachedParticipantFallback = computeTopicRoutingPreview({
    text: "",
    agents: AGENTS,
    participantAgentIds: ["claude", "gemini"],
    messages: [],
  });
  assert.deepEqual(uncachedParticipantFallback.targetAgentIds, ["gemini"]);

  const topicGroup = computeTopicRoutingPreview({
    text: "@本话题 汇总一下",
    agents: AGENTS,
    preferredAgentIds: ["codex"],
    messages: [
      { channel: "public", senderType: "agent", agentId: "gemini", content: "收到", status: "complete" },
    ],
  });
  assert.equal(topicGroup.explicit, true);
  assert.deepEqual(topicGroup.targetAgentIds, ["codex", "gemini"]);

  assert.equal(sameRoutingDecision(steer, { ...steer, targetAgentIds: ["codex"] }), true);
  assert.equal(sameRoutingDecision(steer, explicitSteer), false);
});

test("computeTopicRoutingPreview: skips quota-exhausted agents on fallback while allowing explicit @mentions", () => {
  const withExhausted: Agent[] = AGENTS.map((a) =>
    a.id === "claude"
      ? { ...a, quotaExhausted: true, quotaExhaustedReason: "额度已耗尽（预计 14:30 恢复）" }
      : a,
  );

  // Fallback skips exhausted lead and selects next healthy agent.
  const fb = computeTopicRoutingPreview({
    text: "帮我继续推进",
    agents: withExhausted,
    leadAgentId: "claude",
  });
  assert.equal(fb.layer, "fallback");
  assert.deepEqual(fb.targetAgentIds, ["codex"]);

  // Explicit @mention still routes to exhausted agent.
  const ex = computeTopicRoutingPreview({
    text: "@林深 试试恢复了没",
    agents: withExhausted,
    leadAgentId: "claude",
  });
  assert.equal(ex.explicit, true);
  assert.deepEqual(ex.targetAgentIds, ["claude"]);

  // All exhausted still falls back to lead rather than returning empty targets.
  const allExhausted: Agent[] = AGENTS.map((a) => ({ ...a, quotaExhausted: true }));
  const fbAll = computeTopicRoutingPreview({
    text: "继续",
    agents: allExhausted,
    leadAgentId: "claude",
  });
  assert.deepEqual(fbAll.targetAgentIds, ["claude"]);
});

test("planRemoteRoutingPreview: skips cat-group topics and debounces typing while topic/key changes fire immediately", () => {
  const base = {
    variant: "chat" as const,
    topicId: "t1",
    isCatGroup: false,
    draftText: "打个招呼",
    topicChanged: false,
    keyChanged: false,
  };
  // Normal typing is debounced 150ms.
  assert.deepEqual(planRemoteRoutingPreview(base), { skip: false, delayMs: 150 });
  // Topic switch and refresh-key changes fire immediately.
  assert.deepEqual(planRemoteRoutingPreview({ ...base, topicChanged: true }), { skip: false, delayMs: 0 });
  assert.deepEqual(planRemoteRoutingPreview({ ...base, keyChanged: true }), { skip: false, delayMs: 0 });
  // Empty draft still fetches the default routing immediately.
  assert.deepEqual(planRemoteRoutingPreview({ ...base, draftText: "   " }), { skip: false, delayMs: 0 });
  // Cat-group topics resolve locally and never hit the remote preview API.
  assert.deepEqual(planRemoteRoutingPreview({ ...base, isCatGroup: true }), { skip: true, delayMs: 0 });
  // Draft variant and missing topic id never fetch.
  assert.deepEqual(planRemoteRoutingPreview({ ...base, variant: "draft" }), { skip: true, delayMs: 0 });
  assert.deepEqual(planRemoteRoutingPreview({ ...base, topicId: undefined }), { skip: true, delayMs: 0 });
});
