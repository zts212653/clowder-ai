import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, RoutingDecision } from "../src/lib/api.ts";
import {
  computeDraftRoutingPreview,
  computeTopicRoutingPreview,
  createRoutingPreviewScheduler,
  rememberRoutingFallback,
  resolvePendingRoutingPreview,
  resolveRecipientTooltip,
  sameRoutingDecision,
  summarizeRoutingPreview,
} from "../src/lib/routingPreview.ts";
import { clearViewCache } from "../src/lib/viewCache.ts";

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

test("pending preview keeps the confirmed recipient and tooltip when the last @ is off page", (t) => {
  t.after(clearViewCache);
  const request = { topicId: "long", refreshKey: "idle", draftText: "" };
  const history = [
    { channel: "public", senderType: "user", content: "@gemini help", status: "complete" },
    { channel: "public", senderType: "agent", agentId: "gemini", content: "ok", status: "complete" },
    ...Array.from({ length: 30 }, () => [
      { channel: "public", senderType: "user", content: "continue", status: "complete" },
      { channel: "public", senderType: "agent", agentId: "codex", content: "done", status: "complete" },
    ] as const).flat(),
  ] as const;
  const remote = computeTopicRoutingPreview({ agents: AGENTS, text: "", messages: history });
  rememberRoutingFallback(request, "", remote);
  const recent = computeTopicRoutingPreview({ agents: AGENTS, text: "", messages: history.slice(-60) });
  const summary = summarizeRoutingPreview(recent, AGENTS);
  assert.equal(summary.shortTag, "");
  assert.match(summary.tooltip, /最近回复/);
  for (const draftText of ["继", "继续", "继续 #3011", "mail me@codex.com", "`@codex`", ""]) {
    const local = computeTopicRoutingPreview({ agents: AGENTS, text: draftText, messages: history.slice(-60) });
    assert.deepEqual(local.targetAgentIds, ["codex"]);
    const pending = resolvePendingRoutingPreview(local, { ...request, draftText }, "", 60);
    assert.deepEqual(pending, remote);
    assert.equal(summarizeRoutingPreview(pending, AGENTS).shortTag, "");
    assert.match(summarizeRoutingPreview(pending, AGENTS).tooltip, /上次 @/);
    const sameRecipient = { ...local, targetAgentIds: remote.targetAgentIds };
    assert.deepEqual(resolvePendingRoutingPreview(sameRecipient, { ...request, draftText }, "", 60), remote);
  }
});

test("pending preview respects mentions, active agents, modes and changes in routing context", (t) => {
  t.after(clearViewCache);
  const request = { topicId: "one", refreshKey: "idle", draftText: "" };
  const preview = (text: string, activeAgents: string[] = []) => computeTopicRoutingPreview({
    text, agents: AGENTS, activeAgents, preferredAgentIds: ["codex", "claude"],
  });
  const remote = computeTopicRoutingPreview({
    text: "", agents: AGENTS, messages: [
      { channel: "public", senderType: "user", content: "@gemini help", status: "complete" },
    ],
  });
  rememberRoutingFallback(request, "", remote);
  for (const [draftText, active] of [["@codex", []], ["@all", []], ["#ideate", []], ["", ["codex"]]] as const) {
    const local = preview(draftText, [...active]);
    const next = { ...request, draftText };
    assert.equal(resolvePendingRoutingPreview(local, next, "", 60), local);
    rememberRoutingFallback(next, "", local);
  }
  const draft = { ...request, draftText: "continue" };
  const local = preview(draft.draftText);
  assert.deepEqual(resolvePendingRoutingPreview(local, draft, "", 60), remote);
  assert.equal(resolvePendingRoutingPreview(local, { ...draft, topicId: "two" }, "", 60), local);
  assert.equal(resolvePendingRoutingPreview(local, { ...draft, refreshKey: "changed" }, "", 60), local);
  assert.equal(resolvePendingRoutingPreview(local, draft, "claude", 60), local);
  const critique = resolvePendingRoutingPreview(preview("#critique"), { ...draft, draftText: "#critique" }, "", 60);
  assert.deepEqual(critique, { ...remote, critique: true });
  assert.equal(summarizeRoutingPreview(preview("#ideate"), AGENTS).shortTag, "并行");
  rememberRoutingFallback(draft, "", local);
  assert.deepEqual(resolvePendingRoutingPreview(local, draft, "", 60), local);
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

test("createRoutingPreviewScheduler: aborts real request signals on draft change, topic change and unmount, and never requests for cat-group", async () => {
  const decision: RoutingDecision = {
    targetAgentIds: ["claude"],
    mode: "execute",
    critique: false,
    explicit: false,
    layer: "fallback",
  };
  const scheduled: Array<{ callback: () => void; delayMs: number }> = [];
  const deferreds: Array<{ resolve: (d: RoutingDecision) => void }> = [];
  const calls: Array<{ topicId: string; content: string; signal?: AbortSignal }> = [];
  const decisions: string[] = [];
  const scheduler = createRoutingPreviewScheduler();

  const run = (overrides: Partial<Parameters<typeof scheduler.run>[0]> = {}) =>
    scheduler.run({
      variant: "chat",
      topicId: "t1",
      isCatGroup: false,
      draftText: "hello",
      refreshKey: "k1",
      fetchPreview: (topicId, content, signal) => {
        calls.push({ topicId, content, signal });
        return new Promise<RoutingDecision>((resolve) => {
          deferreds.push({ resolve });
        });
      },
      onDecision: (request) => decisions.push(`${request.topicId}:${request.draftText}`),
      schedule: (callback, delayMs) => {
        scheduled.push({ callback, delayMs });
        return scheduled.length;
      },
      cancelSchedule: () => {},
      ...overrides,
    });
  const fireLast = () => scheduled[scheduled.length - 1].callback();

  // 1. Initial topic fires immediately with a live AbortSignal.
  const cleanup1 = run();
  assert.equal(scheduled[scheduled.length - 1].delayMs, 0);
  fireLast();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].signal?.aborted, false);

  // 2. Draft change: cleanup aborts the in-flight request; typing debounces 150ms.
  cleanup1();
  assert.equal(calls[0].signal?.aborted, true);
  deferreds[0].resolve(decision);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(decisions, [], "late resolution of a cancelled request must be ignored");

  const cleanup2 = run({ draftText: "hello world" });
  assert.equal(scheduled[scheduled.length - 1].delayMs, 150);
  // Cancel before the debounce timer fires: no request is ever sent for that draft.
  cleanup2();
  fireLast();
  assert.equal(calls.length, 1);

  // 3. Same draft retried: fires after 150ms with a fresh live signal, then cleanup aborts it.
  const cleanup3 = run({ draftText: "hello world" });
  fireLast();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].content, "hello world");
  assert.equal(calls[1].signal?.aborted, false);
  cleanup3();
  assert.equal(calls[1].signal?.aborted, true);

  // 4. Topic switch fires immediately against the new topic and delivers its decision.
  const cleanup4 = run({ topicId: "t2", draftText: "" });
  assert.equal(scheduled[scheduled.length - 1].delayMs, 0);
  fireLast();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].topicId, "t2");
  deferreds[2].resolve(decision);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(decisions, ["t2:"]);

  // 5. Unmount cleanup aborts the in-flight request.
  cleanup4();
  assert.equal(calls[2].signal?.aborted, true);

  // 6. Refresh-key change fires immediately and its cleanup aborts again.
  const cleanup5 = run({ topicId: "t2", draftText: "", refreshKey: "k2" });
  assert.equal(scheduled[scheduled.length - 1].delayMs, 0);
  fireLast();
  assert.equal(calls.length, 4);
  cleanup5();
  assert.equal(calls[3].signal?.aborted, true);

  // 7. Cat-group topics, draft variant and missing topic never schedule or request.
  let skipped = 0;
  const scheduledBefore = scheduled.length;
  const cleanupCat = run({ isCatGroup: true, onSkip: () => { skipped += 1; } });
  cleanupCat();
  run({ variant: "draft" });
  run({ topicId: undefined });
  assert.equal(scheduled.length, scheduledBefore);
  assert.equal(calls.length, 4);
  assert.equal(skipped, 1);
});

test("recipient tooltip only adds what the trigger does not show", () => {
  const person = { ...AGENTS[0], id: "group-human:wang", name: "老王", displayName: "老王" };
  const [cat, other] = AGENTS;
  const pair = `${cat.displayName}、${other.displayName}`;
  const tip = (
    over: Partial<RoutingDecision>,
    draft: { isCatGroup?: boolean; mentionedAll?: boolean; selectedAgents?: Agent[]; nameClipped?: boolean } = {},
  ) =>
    resolveRecipientTooltip({
      summary: summarizeRoutingPreview(
        { targetAgentIds: [cat.id], mode: "execute", critique: false, explicit: false, ...over },
        AGENTS,
      ),
      isCatGroup: false, mentionedAll: false, selectedAgents: [], nameClipped: false, ...draft,
    });
  const lead = { reason: "默认交给话题统筹" };
  const last = { reason: "沿用上次 @ 的首位成员" };
  const steer = { layer: "layer1_steer" };
  const none = { targetAgentIds: [] };
  const both = { explicit: true, targetAgentIds: [cat.id, other.id] };
  const group = { isCatGroup: true };
  for (const [got, want] of [
    [tip(lead), ""],
    [tip({ explicit: true }), ""],
    [tip(last), "沿用上次 @ 的首位成员"],
    [tip(steer), `实时插话给 ${cat.displayName}`],
    [tip(both), `${pair}（串行）`],
    // A clipped name is completed without losing the reason.
    [tip(lead, { nameClipped: true }), cat.displayName],
    [tip(last, { nameClipped: true }), `${cat.displayName}\n沿用上次 @ 的首位成员`],
    [tip(steer, { nameClipped: true }), `实时插话给 ${cat.displayName}`],
    // Group people never appear in the routing summary.
    [tip({ explicit: true }, { ...group, selectedAgents: [cat] }), ""],
    [tip({ explicit: true }, { ...group, selectedAgents: [person, cat] }), `已选：老王、${cat.displayName}`],
    [tip({ explicit: true }, { ...group, mentionedAll: true, selectedAgents: [person, cat] }), `已选：所有人、${cat.displayName}`],
    [tip(none, { ...group, mentionedAll: true }), "已选全体成员"],
    [tip(none, { ...group, selectedAgents: [person] }), "已选：老王"],
    [tip(none), "选择要呼叫的成员"],
  ]) assert.equal(got, want);
});
