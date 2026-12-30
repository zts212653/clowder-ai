import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, DetectedHarness } from "../src/lib/api.ts";
import { getActiveLocale, setActiveLocale } from "../src/lib/i18n.ts";
import { buildDefaultModelTooltip } from "../src/lib/modelPickerTooltip.ts";
import {
  areSameModelId,
  computeNextAgentEfforts,
  formatAgentRuntimeParts,
  formatDrawerModelLine,
  formatEffortBadge,
  formatEffortDefaultTag,
  formatEffortTooltip,
  isOffEffort,
  formatEffortShort,
  resolveAgentEffortMeta,
  resolveAgentRuntimeDisplay,
  resolveEffortTier,
  resolveMessageRuntimeMeta,
  resolveModelOption,
  resolveModelOptionById,
  shortenModelLabel,
} from "../src/lib/topicEffort.ts";

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: overrides.id ?? "codex",
    name: overrides.name ?? "砚砚",
    displayName: overrides.displayName ?? "砚砚",
    avatar: overrides.avatar ?? "",
    color: overrides.color ?? "#171715",
    adapter: overrides.adapter ?? "codex",
    model: overrides.model ?? "gpt-6.3-astra",
    reasoningEffort: overrides.reasoningEffort ?? "",
    aliases: overrides.aliases ?? [],
    available: overrides.available ?? true,
    createdAt: overrides.createdAt ?? "2026-12-15T00:00:00Z",
    updatedAt: overrides.updatedAt ?? "2026-12-15T00:00:00Z",
  };
}

const HARNESSES: DetectedHarness[] = [
  {
    id: "codex",
    label: "Codex",
    binary: "codex",
    installed: true,
    models: ["gpt-6.3-astra", "gpt-6.2-astra"],
    defaultModel: "gpt-6.3-astra",
    defaultEffort: "medium",
    defaultEffortLevels: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
    modelOptions: [
      {
        id: "gpt-6.3-astra",
        label: "GPT-6.3 Astra",
        defaultEffort: "medium",
        effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
      },
      {
        id: "gpt-6.2-astra",
        label: "GPT-6.2 Astra",
        defaultEffort: "low",
        effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"],
      },
    ],
  },
];

test("resolveAgentEffortMeta prefers selected model levels and falls back to harness default", () => {
  const astra = makeAgent({ model: "gpt-6.3-astra" });
  const astraMeta = resolveAgentEffortMeta(astra, HARNESSES);
  assert.ok(astraMeta.efforts.includes("persistent"));
  assert.equal(astraMeta.defaultEffort, "medium");

  const v62 = makeAgent({ model: "gpt-6.2-astra" });
  const v62Meta = resolveAgentEffortMeta(v62, HARNESSES);
  assert.ok(!v62Meta.efforts.includes("persistent"));
  assert.equal(v62Meta.defaultEffort, "low");

  const cliDefault = makeAgent({ model: "" });
  const defMeta = resolveAgentEffortMeta(cliDefault, HARNESSES);
  assert.ok(defMeta.efforts.includes("persistent"));
  assert.equal(defMeta.defaultEffort, "medium");
});

test("computeNextAgentEfforts stores overrides, removes matches with global default, and clears cleanly", () => {
  const a1 = makeAgent({ id: "codex", reasoningEffort: "high" });
  const m1 = computeNextAgentEfforts({}, a1, "persistent");
  assert.deepEqual(m1, { codex: "persistent" });

  // Setting to agent's explicit global reasoningEffort removes the override.
  const m2 = computeNextAgentEfforts(m1, a1, "high");
  assert.deepEqual(m2, {});

  // Preserves other agents' overrides while clearing target.
  const a2 = makeAgent({ id: "claude", reasoningEffort: "" });
  const m3 = computeNextAgentEfforts({ codex: "persistent", claude: "max" }, a2, "");
  assert.deepEqual(m3, { codex: "persistent" });
});

test("off levels stay selectable but disappear beside names", () => {
  for (const level of ["off", "none", " OFF "]) {
    assert.equal(isOffEffort(level), true);
    assert.equal(formatEffortBadge(level), "");
    assert.equal(formatEffortDefaultTag(level), "默认");
    assert.equal(formatEffortTooltip(level, true), "思考强度：默认（关闭）");
    assert.equal(formatEffortTooltip(level, false), "思考强度：关闭");
  }
  assert.equal(formatEffortDefaultTag(""), "默认");
  assert.equal(formatEffortTooltip("", true), "");
  assert.equal(formatEffortDefaultTag("medium"), "默认·中");
  assert.equal(formatEffortBadge("custom"), "custom");
  assert.equal(formatEffortBadge("minimal"), "最低");
});

test("agent badges retain the effective level and source", () => {
  for (const [base, choice, label] of [["off", "", ""], ["high", "off", ""], ["high", "", "高"]]) {
    const harness = { ...HARNESSES[0], modelOptions: [], defaultEffort: base, defaultEffortLevels: ["off", "high"] };
    const display = resolveAgentRuntimeDisplay(makeAgent({ reasoningEffort: choice }), [harness]);
    assert.equal(display.effortLabel, label);
    assert.equal(display.effort, choice || base);
    assert.equal(display.effortSource, choice ? "agent" : "default");
    if (!label) assert.equal(display.effortTier, 0);
  }
});

test("message details distinguish default off from explicit and historical off", () => {
  for (const effortSource of ["default", "agent", undefined] as const) {
    const meta = resolveMessageRuntimeMeta({
      agent: makeAgent(), harnesses: HARNESSES, harnessLabel: "Codex",
      usage: { reasoningEffort: "off", effortSource },
    });
    assert.equal(meta.effortBadge, "");
    assert.doesNotMatch(meta.line, /关闭/);
    assert.ok(meta.modelDetails.includes(effortSource === "default" ? "思考档位：默认（关闭）" : "思考档位：关闭"));
  }
});

test("formatEffortShort maps off, minimal, persistent and preserves unknown values", () => {
  assert.equal(formatEffortShort("off"), "关闭");
  assert.equal(formatEffortShort("minimal"), "最低");
  assert.equal(formatEffortShort("persistent"), "持续");
  assert.equal(formatEffortShort("ultra"), "Ultra");
  assert.equal(formatEffortShort("custom"), "custom");
});

test("boolean enabled/disabled effort values render as on/off without leaking provider-native strings", () => {
  assert.equal(formatEffortShort("enabled"), "开");
  assert.equal(formatEffortShort(" ENABLED "), "开");
  assert.equal(formatEffortShort("disabled"), "关闭");
  assert.equal(formatEffortBadge("enabled"), "开");
  assert.equal(formatEffortBadge("disabled"), "");
  assert.equal(isOffEffort("disabled"), true);
  assert.equal(isOffEffort("enabled"), false);
  assert.equal(resolveEffortTier("enabled"), 2);
  assert.equal(resolveEffortTier("disabled"), 0);
  assert.equal(formatEffortTooltip("enabled", true), "思考强度：默认（开）");
  assert.equal(formatEffortTooltip("enabled", false), "思考强度：开");
  assert.equal(formatEffortTooltip("disabled", true), "思考强度：默认（关闭）");
  assert.equal(formatEffortTooltip("disabled", false), "思考强度：关闭");
  assert.equal(formatEffortDefaultTag("enabled"), "默认·开");
  assert.equal(formatEffortDefaultTag("disabled"), "默认");

  const prevLocale = getActiveLocale();
  try {
    setActiveLocale("en");
    assert.equal(formatEffortShort("enabled"), "On");
    assert.equal(formatEffortShort("disabled"), "Off");
    assert.equal(formatEffortBadge("disabled"), "");
    assert.equal(formatEffortTooltip("enabled", false), "Reasoning effort: On");
  } finally {
    setActiveLocale(prevLocale);
  }
});

test("resolveEffortTier keeps consistent semantic heat tiers across 3-to-7-level harnesses and interpolates unknown labels", () => {
  assert.equal(resolveEffortTier(""), null);
  assert.equal(resolveEffortTier("off"), 0);
  assert.equal(resolveEffortTier("none"), 0);
  assert.equal(resolveEffortTier("minimal"), 0);
  assert.equal(resolveEffortTier("low"), 1);
  assert.equal(resolveEffortTier("medium"), 2);
  assert.equal(resolveEffortTier("high"), 3);
  assert.equal(resolveEffortTier("xhigh"), 4);
  assert.equal(resolveEffortTier("max"), 4);
  assert.equal(resolveEffortTier("ultra"), 5);
  assert.equal(resolveEffortTier("persistent"), 5);

  // Same effort word maps to the exact same tier regardless of harness ladder size
  const devin3 = ["medium", "high", "max"];
  const codex7 = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
  assert.equal(resolveEffortTier("high", devin3), resolveEffortTier("high", codex7));
  assert.equal(resolveEffortTier("max", devin3), resolveEffortTier("max", codex7));

  // Unknown custom effort labels interpolate monotonically across availableLevels
  const custom = ["eco", "balanced", "deep", "turbo"];
  assert.equal(resolveEffortTier("eco", custom), 1);
  assert.equal(resolveEffortTier("turbo", custom), 5);
  assert.ok((resolveEffortTier("balanced", custom) ?? 0) < (resolveEffortTier("deep", custom) ?? 0));
  assert.equal(resolveEffortTier("mystery"), 2);
});

test("resolveAgentRuntimeDisplay resolves live CLI default model & effort when agent uses defaults", () => {
  const harnesses: DetectedHarness[] = [
    ...HARNESSES,
    {
      id: "devin",
      label: "Devin",
      binary: "devin",
      installed: true,
      models: ["swe-2-high"],
      defaultModel: "swe-2-high",
      defaultModelLabel: "SWE-2 High",
      defaultEffort: "high",
      defaultEffortLevels: ["medium", "high", "max"],
      modelOptions: [
        {
          id: "swe-2-high",
          label: "SWE-2 High",
          isDefault: true,
          defaultEffort: "high",
          effortLevels: ["medium", "high", "max"],
        },
      ],
    },
    {
      id: "deepseek",
      label: "DeepSeek (DSH)",
      binary: "dsh",
      installed: true,
      models: ['["deepseek-account","deepseek-flash"]'],
      defaultModel: '["deepseek-account","deepseek-flash"]',
      defaultModelLabel: "DeepSeek Account · DeepSeek-V4.1-Flash",
      defaultEffort: "high",
      defaultEffortLevels: ["off", "low", "high", "max"],
      modelOptions: [
        {
          id: '["deepseek-account","deepseek-flash"]',
          label: "DeepSeek Account · DeepSeek-V4.1-Flash",
          isDefault: true,
          defaultEffort: "high",
          effortLevels: ["off", "low", "high", "max"],
        },
      ],
    },
    {
      id: "kimi",
      label: "Kimi Code",
      binary: "kimi",
      installed: true,
      models: ["kimi-k2-thinking"],
      modelsSource: "fallback",
      defaultModel: "",
      defaultModelLabel: "",
      defaultEffort: "",
    },
  ];

  // Devin default model + default effort
  const devinAgent = makeAgent({ id: "devin", adapter: "devin", model: "", reasoningEffort: "" });
  const devinDisp = resolveAgentRuntimeDisplay(devinAgent, harnesses);
  assert.equal(devinDisp.isDefaultModel, true);
  assert.equal(devinDisp.modelLabel, "SWE-2 High");
  assert.equal(devinDisp.effort, "high");
  assert.equal(devinDisp.effortSource, "default");
  const devinFmt = formatAgentRuntimeParts("Devin", devinDisp);
  assert.equal(devinFmt.modelPart, "Devin × SWE-2 High");
  assert.equal(devinFmt.effortPart, "高");
  assert.equal(devinFmt.fullText, "Devin × SWE-2 High · 高");

  // DeepSeek tuple ID resolves to human-readable defaultModelLabel and compact short label
  const dshAgent = makeAgent({ id: "deepseek", adapter: "deepseek", model: "", reasoningEffort: "" });
  const dshFmt = formatAgentRuntimeParts(
    "DeepSeek (DSH)",
    resolveAgentRuntimeDisplay(dshAgent, harnesses),
  );
  assert.equal(dshFmt.fullText, "DeepSeek (DSH) × DeepSeek Account · DeepSeek-V4.1-Flash · 高");
  assert.equal(dshFmt.modelShortLabel, "DeepSeek-V4.1-Flash");
  assert.equal(dshFmt.shortModelPart, "DeepSeek (DSH) × DeepSeek-V4.1-Flash");

  // shortenModelLabel strips redundant account prefixes and trailing channel tags
  assert.equal(shortenModelLabel("DeepSeek Account · DeepSeek-V4.1-Flash"), "DeepSeek-V4.1-Flash");
  assert.equal(
    shortenModelLabel("Magpie · DeepSeek V4.1 Flash 1214 · routing group"),
    "DeepSeek V4.1 Flash 1214",
  );
  assert.equal(shortenModelLabel("Fable · routing group"), "Fable");
  assert.equal(shortenModelLabel("Adaptive · Devin"), "Adaptive");
  assert.equal(shortenModelLabel("GPT-6.1 Sol · ChatGPT"), "GPT-6.1 Sol");
  assert.equal(shortenModelLabel("Gemini 4 Neon"), "Gemini 4 Neon");
  assert.equal(shortenModelLabel("devin/swe-2-1[1m]"), "devin/swe-2-1[1m]");

  // Topic override beats agent global effort and harness default
  const codexAgent = makeAgent({
    id: "codex",
    adapter: "codex",
    model: "gpt-6.3-astra",
    reasoningEffort: "high",
  });
  const codexAgentFmt = formatAgentRuntimeParts(
    "Codex",
    resolveAgentRuntimeDisplay(codexAgent, harnesses),
  );
  assert.equal(codexAgentFmt.fullText, "Codex × GPT-6.3 Astra · 高");
  assert.equal(codexAgentFmt.effortSource, "agent");

  const codexTopicFmt = formatAgentRuntimeParts(
    "Codex",
    resolveAgentRuntimeDisplay(codexAgent, harnesses, "persistent"),
  );
  assert.equal(codexTopicFmt.fullText, "Codex × GPT-6.3 Astra · 持续");
  assert.equal(codexTopicFmt.effortSource, "topic");

  // Fallback harness with no probed defaultModel degrades cleanly to 默认模型
  const kimiAgent = makeAgent({ id: "kimi", adapter: "kimi", model: "", reasoningEffort: "" });
  const kimiFmt = formatAgentRuntimeParts(
    "Kimi Code",
    resolveAgentRuntimeDisplay(kimiAgent, harnesses),
  );
  assert.equal(kimiFmt.modelPart, "Kimi Code · 默认模型");
  assert.equal(kimiFmt.effortPart, "");
  assert.equal(kimiFmt.fullText, "Kimi Code · 默认模型");
});

test("resolveAgentRuntimeDisplay omits default effort when selected model explicitly disables effort", () => {
  const harnesses: DetectedHarness[] = [
    {
      id: "claude",
      label: "Claude Code",
      binary: "claude",
      installed: true,
      models: ["fast-no-effort"],
      defaultModel: "opus",
      defaultEffort: "high",
      defaultEffortLevels: ["low", "medium", "high"],
      modelOptions: [
        {
          id: "fast-no-effort",
          label: "Fast",
          effortLevels: [],
        },
      ],
    },
  ];
  const agent = makeAgent({
    id: "claude",
    adapter: "claude",
    model: "fast-no-effort",
    reasoningEffort: "",
  });
  const disp = resolveAgentRuntimeDisplay(agent, harnesses);
  assert.equal(disp.effort, "");
  assert.equal(disp.effortSource, "none");
  assert.equal(formatAgentRuntimeParts("Claude Code", disp).fullText, "Claude Code × Fast");
});

test("areSameModelId ignores provider prefix and dated snapshot suffixes while catching real reroutes", () => {
  assert.equal(areSameModelId("gpt-6.3-astra", "gpt-6.3-astra"), true);
  assert.equal(areSameModelId("openai/gpt-6.3-astra", "gpt-6.3-astra"), true);
  assert.equal(areSameModelId("claude-opus-4-6", "claude-opus-4-6-20260514"), true);
  assert.equal(areSameModelId("gpt-6.3-astra", "gpt-6-luna"), false);
  assert.equal(areSameModelId("gpt-5.5", "gpt-5.3-codex"), false);
});

test("resolveMessageRuntimeMeta shows actual rerouted model and preserves per-message snapshot", () => {
  const harnesses: DetectedHarness[] = [
    {
      id: "codex",
      label: "Codex",
      binary: "codex",
      installed: true,
      models: ["gpt-6.3-astra", "gpt-6-luna"],
      defaultModel: "gpt-6.3-astra",
      defaultEffort: "medium",
      defaultEffortLevels: ["low", "medium", "high", "xhigh"],
      modelOptions: [
        {
          id: "gpt-6.3-astra",
          label: "GPT-6.3 Astra",
          effortLevels: ["low", "medium", "high", "xhigh"],
          defaultEffort: "medium",
        },
        {
          id: "gpt-6-luna",
          label: "GPT-6 Luna",
          effortLevels: ["low", "medium", "high"],
          defaultEffort: "medium",
        },
      ],
    },
  ];
  // Agent currently configured to gpt-6.3-astra / medium, but this turn was rerouted to gpt-6-luna with topic effort xhigh.
  const agent = makeAgent({ id: "codex", adapter: "codex", model: "gpt-6.3-astra", reasoningEffort: "medium" });
  const rerouted = resolveMessageRuntimeMeta({
    usage: {
      adapter: "codex",
      model: "gpt-6-luna",
      requestedModel: "gpt-6.3-astra",
      reasoningEffort: "xhigh",
      effortSource: "topic",
    },
    agent,
    harnesses,
    harnessLabel: "Codex",
    fallback: {
      line: "Codex × GPT-6.3 Astra · 中",
      modelBadge: "GPT-6.3 Astra",
      effortBadge: "中",
      effortTier: 2,
      effortOverridden: false,
    },
  });
  assert.equal(rerouted.isRerouted, true);
  assert.equal(rerouted.modelBadge, "GPT-6 Luna");
  assert.equal(rerouted.requestedModelLabel, "GPT-6.3 Astra");
  assert.equal(rerouted.effortBadge, "极高");
  assert.equal(rerouted.effortOverridden, true);
  assert.match(rerouted.modelTitle, /gpt-6\.3-astra.*gpt-6-luna/s);
  assert.equal(rerouted.line, "Codex × GPT-6 Luna · 极高");

  // Same-model dated snapshot must NOT be flagged as rerouted.
  const sameSnapshot = resolveMessageRuntimeMeta({
    usage: {
      adapter: "claude",
      model: "claude-opus-4-6-20260514",
      requestedModel: "claude-opus-4-6",
      reasoningEffort: "high",
      effortSource: "agent",
    },
    harnesses: [],
    harnessLabel: "Claude Code",
  });
  assert.equal(sameSnapshot.isRerouted, false);
  assert.equal(sameSnapshot.effortOverridden, false);

  // Legacy message without usage.model falls back cleanly to live agent runtime meta.
  const legacy = resolveMessageRuntimeMeta({
    usage: { inputTokens: 100, outputTokens: 20 },
    agent,
    harnesses,
    harnessLabel: "Codex",
    fallback: {
      line: "Codex × GPT-6.3 Astra · 中",
      modelBadge: "GPT-6.3 Astra",
      effortBadge: "中",
      effortTier: 2,
      effortOverridden: false,
    },
  });
  assert.equal(legacy.isRerouted, false);
  assert.equal(legacy.modelBadge, "GPT-6.3 Astra");
  assert.equal(legacy.effortBadge, "中");

  // Antigravity effort-suffixed request vs base response is same model; canary variants are flagged.
  assert.equal(areSameModelId("gemini-4-neon-high", "gemini-4-neon"), true);
  assert.equal(areSameModelId("gemini-4-neon-xhigh", "gemini-4-neon"), true);
  assert.equal(areSameModelId("gemini-4-neon-xhigh", "gemini-4-neon-r"), false);
  assert.equal(areSameModelId("gemini-4-neon-medium", "gemini-4-neon-d"), false);
  assert.equal(areSameModelId("gemini-4-hydrogen-high", "gemini-4-hydrogen-tiered-high"), false);
  assert.equal(areSameModelId("gemini-4-neon-xhigh", "gemini-4-neon-low"), false);

  const agyVariant = resolveMessageRuntimeMeta({
    usage: {
      adapter: "antigravity",
      model: "gemini-4-neon-r",
      requestedModel: "gemini-4-neon-xhigh",
      reasoningEffort: "xhigh",
      effortSource: "agent",
    },
    harnesses: [
      {
        id: "antigravity",
        label: "Antigravity",
        binary: "agy",
        installed: true,
        models: ["gemini-4-neon-xhigh"],
        modelOptions: [{ id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" }],
      },
    ],
    harnessLabel: "Antigravity",
  });
  assert.equal(agyVariant.isRerouted, true);
  assert.equal(agyVariant.modelBadge, "gemini-4-neon-r");
  assert.match(agyVariant.modelTitle, /gemini-4-neon-xhigh.*gemini-4-neon-r/s);
});

test("message badges distinguish planner, worker and real variant", () => {
  const adapter = "antigravity";
  const planner = "gemini-pro-orchestrator-neon";
  const worker = "gemini-flash-worker-agy";
  const resolve = (model: string, requestedModel = planner) => resolveMessageRuntimeMeta({
    usage: { adapter, requestedModel, model },
    harnesses: [{ id: adapter, label: "Antigravity", binary: "agy", installed: true, models: [planner],
      modelOptions: [{ id: planner, label: "Orchestrator (Neon)" }] }],
  });
  for (const id of [planner, worker]) {
    const meta = resolve(id);
    assert.equal(meta.modelBadge, "Orchestrator (Neon)");
    assert.equal(meta.isRerouted, false);
    assert.ok(meta.modelTitle.includes(id));
    assert.ok(meta.modelTitle.includes(planner));
  }
  assert.ok(resolve(planner + "-r").isRerouted);
  assert.ok(resolve(worker, "gemini-4-neon").isRerouted);
});

test("Claude resolves aliases before offline family fallback and preserves the route", () => {
  const adapter = "claude";
  const model = "kitcoding-claude/claude-opus-5-5";
  const harness: DetectedHarness = {
    id: adapter, label: "Claude", binary: adapter, installed: true, models: ["opus"], defaultModel: model,
    modelOptions: [{ id: "opus", label: "Opus 5.5", resolvedModel: model }],
  };
  for (const requestedModel of ["opus", "default", model + "[1m]"]) {
    const meta = resolveMessageRuntimeMeta({ usage: { adapter, requestedModel, model }, harnesses: [harness] });
    assert.equal(meta.modelBadge, "Opus 5.5");
    assert.equal(meta.isRerouted, false);
    assert.equal(meta.modelProvider, "kitcoding-claude");
    assert.ok(meta.modelTitle.includes(model));
  }
  const routed = { id: "auto/claude-opus-5-5[1m]", label: "Claude Opus 5.5 · routing group" };
  harness.modelOptions?.push(routed);
  assert.equal(resolveModelOptionById("auto/claude-opus-5-5", harness)?.id, routed.id);
  assert.equal(resolveModelOptionById(model, harness)?.id, "opus");
  const emptySlug = { ...harness, modelOptions: [{ id: "provider/" }] };
  assert.equal(resolveModelOptionById("[1m]", emptySlug), undefined);
  assert.equal(resolveModelOptionById("other/", emptySlug), undefined);
  assert.equal(areSameModelId("opus", "claude-sonnet-5", { adapter, harness }), false);
  assert.equal(areSameModelId("opus", "claude-opus-4", { adapter, harness }), false);
  for (const family of ["opus", "sonnet", "haiku", "fable"]) {
    assert.ok(areSameModelId(family, "claude-" + family + "-5", { adapter }));
  }
});

test("provider paths, JSON tuples, long fallback names and missing snapshots", () => {
  for (const [adapter, requestedModel, model, label, provider] of [
    ["pi", "google-ai-ultra/gemini-4-neon", "gemini-4-neon", "Gemini Neon", "google-ai-ultra"],
    ["deepseek", '["magpie","opencode-go/deepseek-v4.1-flash"]', "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", "magpie"],
  ]) {
    const meta = resolveMessageRuntimeMeta({
      usage: { adapter, requestedModel, model },
      harnesses: [{ id: adapter, label: adapter, binary: adapter, installed: true, models: [requestedModel],
        modelOptions: [{ id: requestedModel, label }] }],
    });
    assert.equal(meta.modelBadge, label);
    assert.equal(meta.modelProvider, provider);
    assert.equal(meta.isRerouted, false);
  }
  const model = "route/gemini-4-hydrogen-experimental-tiered-high";
  const long = resolveMessageRuntimeMeta({ usage: { model }, harnesses: [] });
  assert.match(long.modelBadge, /^gemini-4-…-tiered-high$/);
  assert.ok(long.modelTitle.includes(model));
  const config = resolveMessageRuntimeMeta({ agent: makeAgent({ model }), harnesses: [] });
  assert.equal(config.actualModelId, "");
  assert.equal(config.isRerouted, false);
  assert.ok(config.modelTitle.includes(model));
  assert.ok(areSameModelId("a[200k]", "a"));
});

test("DSH displays offline tuples without a catalog", () => {
  assert.equal(resolveAgentRuntimeDisplay({ adapter: "deepseek", reasoningEffort: "", model: '["ollama","qwen3:8b"]' }, []).modelLabel, "ollama/qwen3:8b");
});

test("resolveModelOption and runtime display match prefixed and bare model IDs with exact priority", () => {
  const bareList = [
    {
      id: "alpha-pro-v1",
      label: "Alpha Pro",
      effortLevels: ["low", "high"],
      defaultEffort: "high",
    },
  ];
  const prefixedList = [
    {
      id: "vendor/alpha-pro-v1",
      label: "Alpha Pro",
      effortLevels: ["low", "high"],
      defaultEffort: "high",
    },
  ];
  const bothList = [
    {
      id: "alpha-pro-v1",
      label: "Alpha Pro (Bare)",
      effortLevels: ["low", "medium"],
      defaultEffort: "low",
    },
    {
      id: "vendor/alpha-pro-v1",
      label: "Alpha Pro (Vendor)",
      effortLevels: ["low", "high"],
      defaultEffort: "high",
    },
  ];

  // Stored prefixed ID vs bare catalog list
  assert.equal(resolveModelOption("vendor/alpha-pro-v1", bareList)?.id, "alpha-pro-v1");
  // Stored bare ID vs prefixed catalog list
  assert.equal(resolveModelOption("alpha-pro-v1", prefixedList)?.id, "vendor/alpha-pro-v1");
  // Both present: exact match takes priority over loose slug fallback
  assert.equal(resolveModelOption("vendor/alpha-pro-v1", bothList)?.id, "vendor/alpha-pro-v1");
  assert.equal(resolveModelOption("alpha-pro-v1", bothList)?.id, "alpha-pro-v1");

  const bareHarness: DetectedHarness = {
    id: "custom-acp",
    label: "Custom ACP",
    binary: "custom-acp",
    installed: true,
    models: ["alpha-pro-v1"],
    defaultEffortLevels: ["low", "medium", "high"],
    defaultEffort: "medium",
    modelOptions: bareList,
  };
  const prefixedHarness: DetectedHarness = {
    ...bareHarness,
    models: ["vendor/alpha-pro-v1"],
    modelOptions: prefixedList,
  };
  const bothHarness: DetectedHarness = {
    ...bareHarness,
    models: ["alpha-pro-v1", "vendor/alpha-pro-v1"],
    modelOptions: bothList,
  };

  // Prefixed saved model against bare catalog resolves friendly label + per-model efforts
  const dispPrefixed = resolveAgentRuntimeDisplay(
    { adapter: "custom-acp", model: "vendor/alpha-pro-v1", reasoningEffort: "" },
    [bareHarness],
  );
  assert.equal(dispPrefixed.modelLabel, "Alpha Pro");
  assert.equal(dispPrefixed.effort, "high");
  assert.deepEqual(
    resolveAgentEffortMeta({ adapter: "custom-acp", model: "vendor/alpha-pro-v1" }, [bareHarness]),
    { efforts: ["low", "high"], defaultEffort: "high" },
  );

  // Bare saved model against prefixed catalog resolves friendly label + per-model efforts
  const dispBare = resolveAgentRuntimeDisplay(
    { adapter: "custom-acp", model: "alpha-pro-v1", reasoningEffort: "" },
    [prefixedHarness],
  );
  assert.equal(dispBare.modelLabel, "Alpha Pro");
  assert.equal(dispBare.effort, "high");
  assert.deepEqual(
    resolveAgentEffortMeta({ adapter: "custom-acp", model: "alpha-pro-v1" }, [prefixedHarness]),
    { efforts: ["low", "high"], defaultEffort: "high" },
  );

  // Both present: exact match wins for label and per-model effort
  const dispExactPrefixed = resolveAgentRuntimeDisplay(
    { adapter: "custom-acp", model: "vendor/alpha-pro-v1", reasoningEffort: "" },
    [bothHarness],
  );
  assert.equal(dispExactPrefixed.modelLabel, "Alpha Pro (Vendor)");
  assert.equal(dispExactPrefixed.effort, "high");

  const dispExactBare = resolveAgentRuntimeDisplay(
    { adapter: "custom-acp", model: "alpha-pro-v1", reasoningEffort: "" },
    [bothHarness],
  );
  assert.equal(dispExactBare.modelLabel, "Alpha Pro (Bare)");
  assert.equal(dispExactBare.effort, "low");
});

test("resolveMessageRuntimeMeta surfaces requestedEffort fallback tooltip in zh and en", () => {
  const prevLocale = getActiveLocale();
  try {
    setActiveLocale("zh-CN");
    const zh = resolveMessageRuntimeMeta({
      usage: {
        adapter: "antigravity",
        model: "glm-5.4",
        reasoningEffort: "max",
        requestedEffort: "xhigh",
        effortSource: "topic",
      },
      harnesses: [],
      harnessLabel: "Antigravity",
    });
    assert.equal(zh.isEffortFallback, true);
    assert.equal(zh.effortBadge, "最大");
    assert.equal(zh.requestedEffort, "xhigh");
    assert.equal(zh.requestedEffortLabel, "极高");
    assert.equal(zh.effortTitle, "原请求 极高，实际 最大");
    assert.ok(zh.modelDetails.includes("思考档位：原请求 极高，实际 最大"));
    assert.equal(formatDrawerModelLine(zh), "Antigravity × glm-5.4 · 最大（原请求 极高）");

    // Combined model reroute + effort fallback formats both requested values cleanly.
    const bothZh = resolveMessageRuntimeMeta({
      usage: {
        adapter: "codex",
        model: "gpt-6-luna",
        requestedModel: "gpt-6.3-astra",
        reasoningEffort: "high",
        requestedEffort: "xhigh",
        effortSource: "topic",
      },
      harnesses: [],
      harnessLabel: "Codex",
    });
    assert.equal(formatDrawerModelLine(bothZh), "Codex × gpt-6-luna · 高（原请求 gpt-6.3-astra · 极高）");

    // Fallback down to off/none still keeps a visible effort badge so tooltip remains accessible.
    const offZh = resolveMessageRuntimeMeta({
      usage: {
        adapter: "antigravity",
        model: "glm-5.4",
        reasoningEffort: "off",
        requestedEffort: "high",
        effortSource: "topic",
      },
      harnesses: [],
      harnessLabel: "Antigravity",
    });
    assert.equal(offZh.isEffortFallback, true);
    assert.equal(offZh.effortBadge, "关闭");
    assert.equal(offZh.effortTitle, "原请求 高，实际 关闭");

    // Compatible effort (omitted or equal requestedEffort) must not flag fallback.
    const clean = resolveMessageRuntimeMeta({
      usage: {
        adapter: "antigravity",
        model: "glm-5.4",
        reasoningEffort: "max",
        requestedEffort: "MAX",
        effortSource: "topic",
      },
      harnesses: [],
      harnessLabel: "Antigravity",
    });
    assert.equal(clean.isEffortFallback, false);
    assert.equal(clean.requestedEffort, "");
    assert.equal(clean.effortTitle, "思考强度：最大（本话题临时调整）");
    assert.equal(formatDrawerModelLine(clean), "Antigravity × glm-5.4 · 最大");

    // English i18n parity.
    setActiveLocale("en");
    const en = resolveMessageRuntimeMeta({
      usage: {
        adapter: "antigravity",
        model: "glm-5.4",
        reasoningEffort: "max",
        requestedEffort: "xhigh",
        effortSource: "topic",
      },
      harnesses: [],
      harnessLabel: "Antigravity",
    });
    assert.equal(en.isEffortFallback, true);
    assert.equal(en.effortBadge, "Max");
    assert.equal(en.requestedEffortLabel, "XHigh");
    assert.equal(en.effortTitle, "Requested XHigh, actual Max");
    assert.ok(en.modelDetails.includes("Effort: Requested XHigh, actual Max"));
    assert.equal(formatDrawerModelLine(en), "Antigravity × glm-5.4 · Max (requested XHigh)");
  } finally {
    setActiveLocale(prevLocale);
  }
});

test("buildDefaultModelTooltip surfaces model ID and avoids duplicating leading ID prefix", () => {
  assert.equal(
    buildDefaultModelTooltip({ defaultModel: "claude-opus-5-6", defaultModelLabel: "Opus 5.6", defaultDescription: "claude-opus-5-6 · Opus 5.6" }),
    "CLI 默认 · Opus 5.6\nclaude-opus-5-6 · Opus 5.6",
  );
  assert.equal(
    buildDefaultModelTooltip({ defaultModel: "opencode/big-pickle", defaultModelLabel: "Big Pickle" }),
    "CLI 默认 · Big Pickle\nopencode/big-pickle",
  );
});

test("same-as-default effort overrides stay unbadged and effortTitle explains real overrides", () => {
  const prevLocale = getActiveLocale();
  try {
    setActiveLocale("zh-CN");
    const globalAgent = makeAgent({ reasoningEffort: "xhigh" });
    const defaultAgent = makeAgent({ reasoningEffort: "" });

    // computeNextAgentEfforts clears overrides matching either agent global (CI) or CLI default.
    assert.deepEqual(computeNextAgentEfforts({ codex: "high" }, globalAgent, "XHIGH"), {});
    assert.deepEqual(computeNextAgentEfforts({ codex: "high" }, defaultAgent, "MEDIUM", "medium"), {});
    assert.deepEqual(computeNextAgentEfforts({}, defaultAgent, "high", "medium"), { codex: "high" });

    // resolveAgentRuntimeDisplay does not mark same-as-default topic overrides as "topic".
    const sameGlobalDisp = resolveAgentRuntimeDisplay(globalAgent, HARNESSES, "XHIGH");
    assert.equal(sameGlobalDisp.effortSource, "agent");
    assert.equal(sameGlobalDisp.effortTitle, "思考强度：极高");
    const sameCliDisp = resolveAgentRuntimeDisplay(defaultAgent, HARNESSES, "medium");
    assert.equal(sameCliDisp.effortSource, "default");
    assert.equal(sameCliDisp.effortTitle, "思考强度：默认（中）");
    const realTopicDisp = resolveAgentRuntimeDisplay(globalAgent, HARNESSES, "low");
    assert.equal(realTopicDisp.effortSource, "topic");
    assert.equal(realTopicDisp.effortTitle, "思考强度：低（本话题临时调整，默认 极高）");

    // resolveMessageRuntimeMeta suppresses dot on historical same-as-default overrides & adds tooltips.
    for (const [ag, eff, src, wantOv, wantTitle] of [
      [globalAgent, "xhigh", "turn", false, "思考强度：极高"],
      [globalAgent, "xhigh", "topic", false, "思考强度：极高"],
      [defaultAgent, "medium", "topic", false, "思考强度：默认（中）"],
      [globalAgent, "low", "topic", true, "思考强度：低（本话题临时调整，默认 极高）"],
      [defaultAgent, "xhigh", "turn", true, "思考强度：极高（本轮派单指定，默认 中）"],
    ] as const) {
      const m = resolveMessageRuntimeMeta({
        agent: ag,
        harnesses: HARNESSES,
        harnessLabel: "Codex",
        usage: { reasoningEffort: eff, effortSource: src },
      });
      assert.equal(m.effortOverridden, wantOv);
      assert.equal(m.effortTitle, wantTitle);
    }

    // Streaming fallback before usage.reasoningEffort arrives keeps the override tooltip.
    const streaming = resolveMessageRuntimeMeta({
      agent: globalAgent,
      harnesses: HARNESSES,
      harnessLabel: "Codex",
      fallback: {
        line: "Codex × GPT-6.3 Astra · 低",
        modelBadge: "GPT-6.3 Astra",
        effortBadge: "低",
        effortTier: 1,
        effortOverridden: true,
        effortTitle: realTopicDisp.effortTitle,
      },
    });
    assert.equal(streaming.effortOverridden, true);
    assert.equal(streaming.effortTitle, "思考强度：低（本话题临时调整，默认 极高）");

    setActiveLocale("en");
    const enTurn = resolveMessageRuntimeMeta({
      agent: defaultAgent,
      harnesses: HARNESSES,
      harnessLabel: "Codex",
      usage: { reasoningEffort: "xhigh", effortSource: "turn" },
    });
    assert.equal(enTurn.effortOverridden, true);
    assert.equal(enTurn.effortTitle, "Reasoning effort: XHigh (set for this turn, default Med)");
  } finally {
    setActiveLocale(prevLocale);
  }
});
