import type { Agent, DetectedHarness, ModelOption, Usage } from "./api";
import { tr } from "./i18n.ts";

export const EFFORT_SHORT: Record<string, string> = {
  get off() { return tr("关闭", "Off"); },
  get none() { return tr("关闭", "Off"); },
  get disabled() { return tr("关闭", "Off"); },
  get enabled() { return tr("开", "On"); },
  get minimal() { return tr("最低", "Min"); },
  get low() { return tr("低", "Low"); },
  get medium() { return tr("中", "Med"); },
  get high() { return tr("高", "High"); },
  get xhigh() { return tr("极高", "XHigh"); },
  get max() { return tr("最大", "Max"); },
  ultra: "Ultra",
  get persistent() { return tr("持续", "Persistent"); },
};

/**
 * Semantic heat tier (0..5) for reasoning effort badges so the same effort word
 * keeps a consistent visual temperature across harnesses with 3, 4, 5, or 7 tiers.
 */
export type EffortTier = 0 | 1 | 2 | 3 | 4 | 5;

const EFFORT_TIER_MAP: Record<string, EffortTier> = {
  off: 0,
  none: 0,
  disabled: 0,
  enabled: 2,
  minimal: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 4,
  ultra: 5,
  persistent: 5,
};

export function resolveEffortTier(
  level: string,
  availableLevels?: readonly string[],
): EffortTier | null {
  const key = level.trim().toLowerCase();
  if (!key) return null;
  if (key in EFFORT_TIER_MAP) {
    return EFFORT_TIER_MAP[key];
  }
  if (availableLevels && availableLevels.length > 1) {
    const idx = availableLevels.findIndex((lv) => lv.trim().toLowerCase() === key);
    if (idx >= 0) {
      const scaled = Math.round((idx / (availableLevels.length - 1)) * 4) + 1;
      return Math.max(1, Math.min(5, scaled)) as EffortTier;
    }
  }
  return 2;
}

export function formatEffortShort(level: string): string {
  const key = level.trim().toLowerCase();
  return EFFORT_SHORT[key] ?? level;
}
export function isOffEffort(level: string): boolean {
  const key = level.trim().toLowerCase();
  return key === "off" || key === "none" || key === "disabled";
}

export function formatEffortBadge(level: string): string {
  const clean = level.trim();
  return isOffEffort(clean) ? "" : formatEffortShort(clean);
}

export function formatEffortDefaultTag(defaultEffort: string): string {
  const short = formatEffortBadge(defaultEffort);
  return short ? tr(`默认·${short}`, `Default · ${short}`) : tr("默认", "Default");
}

export function formatEffortTooltip(level: string, isDefault: boolean): string {
  const short = formatEffortShort(level.trim());
  if (!short) return "";
  return isDefault
    ? tr(`思考强度：默认（${short}）`, `Reasoning effort: default (${short})`)
    : tr(`思考强度：${short}`, `Reasoning effort: ${short}`);
}

export function isSameEffort(a: string | undefined, b: string | undefined): boolean {
  const ca = (a ?? "").trim().toLowerCase();
  const cb = (b ?? "").trim().toLowerCase();
  return Boolean(ca && cb && ca === cb);
}

export function resolveEffectiveTopicOverride(
  topicOverride: string | undefined,
  baseEffort: string | undefined,
): string {
  const clean = (topicOverride ?? "").trim();
  if (!clean || isSameEffort(clean, baseEffort)) return "";
  return clean;
}

export function resolveAgentTopicEffort(
  agent: Pick<Agent, "id" | "reasoningEffort">,
  agentEfforts: Record<string, string>,
  meta?: AgentEffortMeta,
) {
  const global = (agent.reasoningEffort ?? "").trim();
  const baseDefault = global || (meta?.defaultEffort ?? "");
  const override = resolveEffectiveTopicOverride(agentEfforts[agent.id], baseDefault);
  const effective = override || baseDefault;
  return {
    global,
    baseDefault,
    override,
    effective,
    tier: resolveEffortTier(effective, meta?.efforts),
    tabLabel: override === "persistent" ? "∞" : formatEffortBadge(effective),
    title: formatEffortBadgeTooltip({
      effort: effective,
      source: override ? "topic" : global ? "agent" : "default",
      overridden: Boolean(override),
      defaultEffort: baseDefault,
    }),
  };
}

export function formatEffortBadgeTooltip(params: {
  effort: string;
  source?: string;
  overridden?: boolean;
  defaultEffort?: string;
}): string {
  const clean = params.effort.trim();
  const label = formatEffortShort(clean);
  if (!label) return "";
  const src = (params.source ?? "").trim().toLowerCase();
  if (params.overridden) {
    const baseClean = (params.defaultEffort ?? "").trim();
    const baseLabel = baseClean && !isSameEffort(clean, baseClean) ? formatEffortShort(baseClean) : "";
    if (src === "turn") {
      return baseLabel
        ? tr(`思考强度：${label}（本轮派单指定，默认 ${baseLabel}）`, `Reasoning effort: ${label} (set for this turn, default ${baseLabel})`)
        : tr(`思考强度：${label}（本轮派单指定）`, `Reasoning effort: ${label} (set for this turn)`);
    }
    return baseLabel
      ? tr(`思考强度：${label}（本话题临时调整，默认 ${baseLabel}）`, `Reasoning effort: ${label} (topic override, default ${baseLabel})`)
      : tr(`思考强度：${label}（本话题临时调整）`, `Reasoning effort: ${label} (topic override)`);
  }
  return formatEffortTooltip(clean, src === "default");
}


export interface AgentEffortMeta {
  efforts: string[];
  defaultEffort: string;
}

const TRAILING_GROUP_SUFFIX_RE =
  /\s*·\s*(routing group|ChatGPT|Devin|Grok|DeepSeek|OpenCode Go)$/i;

function pickCleanModelLabel(adapter: string, opt: ModelOption): string {
  const raw = (opt.label || opt.id).trim();
  if (!raw) return "";
  if ((adapter === "claude" || adapter === "codex") && opt.id.includes("/")) {
    return raw.replace(TRAILING_GROUP_SUFFIX_RE, "").trim() || raw;
  }
  return raw;
}

function findEffectiveModelOption(
  agentModel: string,
  harness?: DetectedHarness,
): ModelOption | undefined {
  const options = harness?.modelOptions ?? [];
  const explicit = agentModel.trim();
  if (explicit) {
    return resolveModelOption(explicit, options);
  }
  const defId = (harness?.defaultModel ?? "").trim();
  if (defId) {
    const byId = resolveModelOption(defId, options);
    if (byId) return byId;
  }
  return options.find((o) => o.isDefault);
}

export function resolveAgentEffortMeta(
  agent: Pick<Agent, "adapter" | "model">,
  harnesses: readonly DetectedHarness[],
): AgentEffortMeta {
  const harness = harnesses.find((h) => h.id === agent.adapter);
  const explicit = (agent.model ?? "").trim();
  const selectedOpt = findEffectiveModelOption(explicit, harness);
  const explicitDisablesEffort = Boolean(
    explicit &&
      selectedOpt &&
      selectedOpt.effortLevels !== undefined &&
      selectedOpt.effortLevels.length === 0 &&
      !(selectedOpt.defaultEffort ?? "").trim(),
  );
  if (explicitDisablesEffort) {
    return { efforts: [], defaultEffort: "" };
  }
  const efforts =
    selectedOpt?.effortLevels && selectedOpt.effortLevels.length > 0
      ? selectedOpt.effortLevels
      : harness?.defaultEffortLevels ?? [];
  const defaultEffort = (selectedOpt?.defaultEffort || harness?.defaultEffort || "").trim();
  return { efforts, defaultEffort };
}

export interface AgentRuntimeDisplay {
  modelId: string;
  modelLabel: string;
  modelShortLabel: string;
  isDefaultModel: boolean;
  effort: string;
  effortLabel: string;
  effortTier: EffortTier | null;
  effortSource: "topic" | "agent" | "default" | "none";
  effortTitle: string;
}

export interface FormattedAgentRuntime {
  harnessLabel: string;
  modelLabel: string;
  modelShortLabel: string;
  isDefaultModel: boolean;
  modelPart: string;
  shortModelPart: string;
  effortPart: string;
  effortTier: EffortTier | null;
  fullText: string;
  effortSource: AgentRuntimeDisplay["effortSource"];
  effortTitle: string;
}

const ACCOUNT_PREFIX_SEGMENT_RE = /\b(account|official|api|proxy|relay|default)\b/i;

/**
 * Strips redundant account/channel segments separated by " · " for compact UI display
 * while preserving the full label for tooltips.
 * Examples:
 * - "DeepSeek Account · DeepSeek-V4.1-Flash" -> "DeepSeek-V4.1-Flash"
 * - "Magpie · DeepSeek V4.1 Flash 1214 · routing group" -> "DeepSeek V4.1 Flash 1214"
 * - "GPT-6.1 Sol · ChatGPT" -> "GPT-6.1 Sol"
 * - "Fable · routing group" -> "Fable"
 */
export function shortenModelLabel(label: string): string {
  const trimmed = label.trim();
  if (!trimmed || !trimmed.includes("·")) return trimmed;
  const cleaned = trimmed.replace(TRAILING_GROUP_SUFFIX_RE, "").trim() || trimmed;
  if (!cleaned.includes("·")) return cleaned;
  const parts = cleaned
    .split(/\s*·\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length < 2) return cleaned;
  if (ACCOUNT_PREFIX_SEGMENT_RE.test(parts[0])) {
    return parts.slice(1).join(" · ");
  }
  if (/[\d-]/.test(parts[0])) {
    return parts[0];
  }
  return parts[parts.length - 1];
}

export function resolveAgentRuntimeDisplay(
  agent: Pick<Agent, "adapter" | "model" | "reasoningEffort">,
  harnesses: readonly DetectedHarness[],
  topicEffortOverride?: string,
): AgentRuntimeDisplay {
  const harness = harnesses.find((h) => h.id === agent.adapter);
  const explicit = (agent.model ?? "").trim();
  const matchedOpt = findEffectiveModelOption(explicit, harness);

  let modelId = "";
  let modelLabel = "";
  const isDefaultModel = explicit === "";
  if (!isDefaultModel) {
    modelId = explicit;
    modelLabel = matchedOpt ? pickCleanModelLabel(agent.adapter, matchedOpt) : agent.adapter === "deepseek" ? dshRoute(explicit) : explicit;
  } else {
    const defId = (harness?.defaultModel ?? "").trim();
    const defLabel = (harness?.defaultModelLabel ?? "").trim();
    modelId = defId || (matchedOpt?.id ?? "").trim();
    if (defLabel) {
      modelLabel =
        matchedOpt && defLabel === matchedOpt.label
          ? pickCleanModelLabel(agent.adapter, matchedOpt)
          : defLabel;
    } else if (matchedOpt) {
      modelLabel = pickCleanModelLabel(agent.adapter, matchedOpt);
    } else {
      modelLabel = agent.adapter === "deepseek" ? dshRoute(modelId) : modelId;
    }
  }

  const agentEffort = (agent.reasoningEffort ?? "").trim();
  const meta = resolveAgentEffortMeta(agent, harnesses);
  const baseEffort = agentEffort || meta.defaultEffort;
  const topicOv = resolveEffectiveTopicOverride(topicEffortOverride, baseEffort);

  let effort = "";
  let effortSource: AgentRuntimeDisplay["effortSource"] = "none";
  if (topicOv) {
    effort = topicOv;
    effortSource = "topic";
  } else if (agentEffort) {
    effort = agentEffort;
    effortSource = "agent";
  } else if (meta.defaultEffort) {
    effort = meta.defaultEffort;
    effortSource = "default";
  }

  return {
    modelId,
    modelLabel,
    modelShortLabel: shortenModelLabel(modelLabel),
    isDefaultModel,
    effort,
    effortLabel: formatEffortBadge(effort),
    effortTier: resolveEffortTier(effort, meta.efforts),
    effortSource,
    effortTitle: formatEffortBadgeTooltip({
      effort,
      source: effortSource,
      overridden: effortSource === "topic",
      defaultEffort: baseEffort,
    }),
  };
}

export function formatAgentRuntimeParts(
  harnessLabel: string,
  display: AgentRuntimeDisplay,
): FormattedAgentRuntime {
  const label = harnessLabel.trim();
  const defaultModelText = tr("默认模型", "Default model");
  const modelPart = display.modelLabel
    ? label
      ? `${label} × ${display.modelLabel}`
      : display.modelLabel
    : label
      ? `${label} · ${defaultModelText}`
      : defaultModelText;
  const shortModel = display.modelShortLabel || display.modelLabel;
  const shortModelPart = shortModel
    ? label
      ? `${label} × ${shortModel}`
      : shortModel
    : label
      ? `${label} · ${defaultModelText}`
      : defaultModelText;
  const effortPart = display.effortLabel;
  const fullText = effortPart ? `${modelPart} · ${effortPart}` : modelPart;
  return {
    harnessLabel: label,
    modelLabel: display.modelLabel,
    modelShortLabel: shortModel,
    isDefaultModel: display.isDefaultModel,
    modelPart,
    shortModelPart,
    effortPart,
    effortTier: display.effortTier,
    fullText,
    effortSource: display.effortSource,
    effortTitle: display.effortTitle,
  };
}

export function computeNextAgentEfforts(
  current: Record<string, string>,
  agent: Pick<Agent, "id" | "reasoningEffort">,
  nextEffort: string,
  defaultEffort = "",
): Record<string, string> {
  const clean = nextEffort.trim();
  const base = (agent.reasoningEffort ?? "").trim() || defaultEffort.trim();
  const nextMap: Record<string, string> = {};
  for (const [k, v] of Object.entries(current)) {
    const ck = k.trim();
    const cv = v.trim();
    if (ck && cv && ck !== agent.id) {
      nextMap[ck] = cv;
    }
  }
  if (clean && !isSameEffort(clean, base)) {
    nextMap[agent.id] = clean;
  }
  return nextMap;
}

const DATE_SNAPSHOT_SUFFIX_RE = /-\d{8}$/;
const EFFORT_SUFFIX_RE = /-(persistent|minimal|medium|xhigh|ultra|high|none|low|max|off)$/;

const CONTEXT_SUFFIX_RE = /\[\d+[km]\]$/i;

function modelParts(id: string) {
  let model = id.trim();
  let provider = "";
  if (model.startsWith("[")) {
    try {
      const tuple = JSON.parse(model);
      if (Array.isArray(tuple) && tuple.length === 2 && tuple.every((v) => typeof v === "string")) {
        [provider, model] = tuple;
      }
    } catch {
      // Keep opaque model IDs intact.
    }
  }
  const slash = model.lastIndexOf("/");
  return {
    provider: provider || (slash < 0 ? "" : model.slice(0, slash)),
    slug: model.slice(slash + 1).replace(CONTEXT_SUFFIX_RE, ""),
  };
}

function normalizeModelSlug(modelId: string): string {
  return modelParts(modelId).slug.toLowerCase();
}

function isOrchestratorWorker(adapter: string | undefined, requested: string, actual: string) {
  return adapter === "antigravity" && /orchestrator/i.test(requested) &&
    normalizeModelSlug(actual) === "gemini-flash-worker-agy";
}

/**
 * Reports whether two model IDs represent the same underlying model, tolerating
 * provider prefixes (e.g. `openai/gpt-6.3-astra` vs `gpt-6.3-astra`), dated
 * snapshot suffixes (e.g. `claude-opus-4-6-20260514` vs `claude-opus-4-6`), and
 * an effort suffix present on one side only (e.g. requested `gemini-4-neon-high`
 * vs backend base `gemini-4-neon`), while still flagging canary/variant suffixes
 * such as `gemini-4-neon-r`, `gemini-4-neon-d`, or `gemini-4-hydrogen-tiered-high`.
 */
export function areSameModelId(
  requested: string,
  actual: string,
  options?: { adapter?: string; harness?: DetectedHarness },
): boolean {
  const reqRaw = requested.trim().toLowerCase();
  const actRaw = actual.trim().toLowerCase();
  if (!reqRaw || !actRaw) return true;
  if (reqRaw === actRaw) return true;
  const { adapter, harness } = options ?? {};
  if (isOrchestratorWorker(adapter, reqRaw, actRaw)) return true;
  const resolved = reqRaw === "default"
    ? harness?.defaultModel
    : harness?.modelOptions?.find((o) => o.id.toLowerCase() === reqRaw)?.resolvedModel;
  const reqSlug = normalizeModelSlug(resolved || reqRaw);
  const actSlug = normalizeModelSlug(actRaw);
  if (reqSlug === actSlug) return true;
  if (!resolved && adapter === "claude" && /^(opus|sonnet|haiku|fable)$/.test(reqRaw)) {
    return actSlug === "claude-" + reqRaw || actSlug.startsWith("claude-" + reqRaw + "-");
  }
  const reqNoDate = reqSlug.replace(DATE_SNAPSHOT_SUFFIX_RE, "");
  const actNoDate = actSlug.replace(DATE_SNAPSHOT_SUFFIX_RE, "");
  if (reqNoDate === actNoDate && (reqNoDate !== reqSlug || actNoDate !== actSlug)) {
    return true;
  }
  const reqNoEffort = reqNoDate.replace(EFFORT_SUFFIX_RE, "");
  const actNoEffort = actNoDate.replace(EFFORT_SUFFIX_RE, "");
  const reqHasEffort = reqNoEffort !== reqNoDate;
  const actHasEffort = actNoEffort !== actNoDate;
  return reqHasEffort !== actHasEffort && reqNoEffort === actNoEffort;
}

export function resolveModelOption<T extends ModelOption>(
  modelId: string,
  options: readonly T[],
): T | undefined {
  const clean = modelId.trim();
  if (!clean || options.length === 0) return undefined;
  const exact = options.find((o) => o.id === clean);
  if (exact) return exact;
  const lower = clean.toLowerCase();
  const ci = options.find((o) => o.id.toLowerCase() === lower);
  if (ci) return ci;
  const base = lower.replace(CONTEXT_SUFFIX_RE, "");
  const matched = options.find((o) => o.id.toLowerCase().replace(CONTEXT_SUFFIX_RE, "") === base)
    ?? options.find((o) => o.resolvedModel?.toLowerCase() === lower)
    ?? options.find((o) => o.resolvedModel?.toLowerCase().replace(CONTEXT_SUFFIX_RE, "") === base);
  if (matched) return matched;
  const slug = normalizeModelSlug(clean);
  if (!slug) return undefined;
  return options.find((o) => normalizeModelSlug(o.id) === slug)
    ?? options.find((o) => o.resolvedModel && normalizeModelSlug(o.resolvedModel) === slug);
}

export function resolveModelOptionById(
  modelId: string,
  harness?: DetectedHarness,
): ModelOption | undefined {
  return resolveModelOption(modelId, harness?.modelOptions ?? []);
}

export function resolveModelLabel(
  adapter: string,
  modelId: string,
  harness?: DetectedHarness,
): { label: string; shortLabel: string } {
  const clean = modelId.trim();
  if (!clean) return { label: "", shortLabel: "" };
  const matched = resolveModelOptionById(clean, harness);
  const slug = modelParts(clean).slug;
  const label = matched?.label && matched.label !== matched.id
    ? pickCleanModelLabel(adapter, matched)
    : slug;
  return {
    label,
    shortLabel: label === slug && slug.length > 24
      ? slug.slice(0, 9) + "…" + slug.slice(-12)
      : shortenModelLabel(label),
  };
}

export interface MessageRuntimeFallback {
  line: string;
  modelBadge: string;
  effortBadge: string;
  effortTier: EffortTier | null;
  effortOverridden: boolean;
  effortTitle?: string;
}

export interface ResolvedMessageRuntimeMeta {
  line: string;
  modelBadge: string;
  modelTitle: string;
  modelDetails: string[];
  modelProvider: string;
  actualModelId: string;
  requestedModelId: string;
  isRerouted: boolean;
  requestedModelLabel: string;
  actualModelLabel: string;
  effortBadge: string;
  effortTier: EffortTier | null;
  effortOverridden: boolean;
  requestedEffort: string;
  isEffortFallback: boolean;
  requestedEffortLabel: string;
  effortTitle: string;
}

export function formatDrawerModelLine(
  meta: Pick<
    ResolvedMessageRuntimeMeta,
    "line" | "isRerouted" | "requestedModelLabel" | "isEffortFallback" | "requestedEffortLabel"
  >,
): string {
  const requestedParts: string[] = [];
  if (meta.isRerouted && meta.requestedModelLabel) {
    requestedParts.push(meta.requestedModelLabel);
  }
  if (meta.isEffortFallback && meta.requestedEffortLabel) {
    requestedParts.push(meta.requestedEffortLabel);
  }
  if (requestedParts.length === 0) return meta.line;
  const req = requestedParts.join(" · ");
  return tr(`${meta.line}（原请求 ${req}）`, `${meta.line} (requested ${req})`);
}

function buildModelDetailsLines(params: {
  isRerouted: boolean;
  worker: boolean;
  hasMessageModel: boolean;
  requestedModelId: string;
  actualModelId: string;
  configuredId: string;
  modelBadge: string;
  modelProvider: string;
  summary: string;
  effortBadge: string;
}): { modelTitle: string; modelDetails: string[] } {
  const {
    isRerouted, worker, hasMessageModel, requestedModelId, actualModelId,
    configuredId, modelBadge, modelProvider, summary, effortBadge,
  } = params;
  const modelDetails: string[] = [];
  if (isRerouted) {
    modelDetails.push(
      tr("服务端更换了模型", "Server changed the model"),
      tr("请求：", "Requested: ") + requestedModelId,
      tr("实际：", "Actual: ") + actualModelId,
    );
  } else if (worker) {
    modelDetails.push(
      tr("主模型：", "Main model: ") + requestedModelId,
      tr("执行模型：", "Worker model: ") + actualModelId,
    );
  } else if (modelBadge && (hasMessageModel || configuredId !== modelBadge)) {
    modelDetails.push(summary);
  }
  if (modelProvider) modelDetails.push(tr("渠道：", "Provider: ") + modelProvider);
  if (!isRerouted && !worker) {
    if (hasMessageModel) modelDetails.push(tr("模型 ID：", "Model ID: ") + actualModelId);
    else if (configuredId || modelBadge) {
      modelDetails.push(tr("配置模型：", "Configured model: ") + (configuredId || modelBadge));
    }
  }
  const modelTitle = modelDetails.join("\n");
  if (effortBadge) modelDetails.push(tr("思考档位：", "Effort: ") + effortBadge);
  return { modelTitle, modelDetails };
}

/**
 * Resolves the displayed model and reasoning effort for a single message bubble.
 * Prefers the message's own recorded runtime snapshot (`usage.model`, `usage.requestedModel`,
 * `usage.reasoningEffort`) over the agent's live config so server-side reroutes (e.g. Codex
 * `model/rerouted`) and historical model/effort snapshots stay accurate per message.
 */
export function resolveMessageRuntimeMeta(params: {
  usage?: Usage;
  agent?: Pick<Agent, "adapter" | "model" | "reasoningEffort">;
  harnesses: readonly DetectedHarness[];
  harnessLabel?: string;
  fallback?: MessageRuntimeFallback | null;
}): ResolvedMessageRuntimeMeta {
  const { usage, agent, harnesses, harnessLabel = "", fallback } = params;
  const adapter = (usage?.adapter ?? agent?.adapter ?? "").trim();
  const harness = harnesses.find((h) => h.id === adapter);

  const actualModelId = (usage?.model ?? "").trim();
  const requestedModelId = (usage?.requestedModel ?? "").trim();
  const hasMessageModel = actualModelId !== "";
  const worker = isOrchestratorWorker(adapter, requestedModelId, actualModelId);
  const actualResolved = hasMessageModel
    ? resolveModelLabel(adapter, worker ? requestedModelId : actualModelId, harness)
    : null;
  const isRerouted = Boolean(
    actualModelId && requestedModelId && !areSameModelId(requestedModelId, actualModelId, { adapter, harness }),
  );
  const requestedResolved = isRerouted ? resolveModelLabel(adapter, requestedModelId, harness) : null;

  const configuredId = requestedModelId || agent?.model || harness?.defaultModel || "";
  const modelBadge = hasMessageModel
    ? actualResolved!.shortLabel || actualModelId
    : fallback?.modelBadge && fallback.modelBadge !== configuredId
      ? fallback.modelBadge
      : resolveModelLabel(adapter, configuredId, harness).shortLabel;
  const actualModelLabel = hasMessageModel ? actualResolved!.label || actualModelId : modelBadge;
  const requestedModelLabel = requestedResolved ? requestedResolved.shortLabel || requestedModelId : "";

  const messageEffort = (usage?.reasoningEffort ?? "").trim();
  const rawRequestedEffort = (usage?.requestedEffort ?? "").trim();
  const hasMessageEffort = messageEffort !== "";
  const isEffortFallback = Boolean(
    hasMessageEffort &&
      rawRequestedEffort &&
      rawRequestedEffort.toLowerCase() !== messageEffort.toLowerCase(),
  );
  const requestedEffort = isEffortFallback ? rawRequestedEffort : "";
  const requestedEffortLabel = isEffortFallback ? formatEffortShort(requestedEffort) : "";
  let effortBadge = fallback?.effortBadge ?? "";
  let effortDetail = effortBadge;
  let effortTitle = fallback?.effortTitle ?? "";
  let effortTier = fallback?.effortTier ?? null;
  let effortOverridden = Boolean(fallback?.effortOverridden);
  const baseEffort = agent
    ? (agent.reasoningEffort ?? "").trim() || resolveAgentEffortMeta(agent, harnesses).defaultEffort
    : "";

  if (hasMessageEffort) {
    const optForEffort = resolveModelOptionById(worker ? requestedModelId : actualModelId || requestedModelId, harness);
    const availableEfforts = optForEffort?.effortLevels?.length ? optForEffort.effortLevels : harness?.defaultEffortLevels;
    effortBadge = formatEffortBadge(messageEffort) || (isEffortFallback ? formatEffortShort(messageEffort) : "");
    effortTier = resolveEffortTier(messageEffort, availableEfforts);
    const src = (usage?.effortSource ?? "").trim().toLowerCase();
    const actualEffortLabel = formatEffortShort(messageEffort);
    effortOverridden = (src === "topic" || src === "turn") && !isSameEffort(requestedEffort || messageEffort, baseEffort);
    if (isEffortFallback) {
      effortTitle = tr(
        `原请求 ${requestedEffortLabel}，实际 ${actualEffortLabel}`,
        `Requested ${requestedEffortLabel}, actual ${actualEffortLabel}`,
      );
      effortDetail = effortTitle;
    } else {
      const effectiveSource = effortOverridden
        ? src
        : src === "topic" || src === "turn"
          ? ((agent?.reasoningEffort ?? "").trim() ? "agent" : "default")
          : src;
      effortTitle = formatEffortBadgeTooltip({
        effort: messageEffort,
        source: effectiveSource,
        overridden: effortOverridden,
        defaultEffort: baseEffort,
      });
      effortDetail = effectiveSource === "default" && isOffEffort(messageEffort)
        ? tr("默认（关闭）", "Default (Off)")
        : actualEffortLabel;
    }
  } else if (!effortTitle && effortBadge) {
    effortTitle = formatEffortBadgeTooltip({
      effort: effortBadge,
      overridden: effortOverridden,
      defaultEffort: baseEffort,
    });
  }

  let line = fallback?.line ?? "";
  if (hasMessageModel || hasMessageEffort) {
    const cleanHarness = harnessLabel.trim();
    const modelLabelForLine = hasMessageModel ? actualModelLabel : modelBadge;
    const modelPart = modelLabelForLine
      ? (cleanHarness ? `${cleanHarness} × ${modelLabelForLine}` : modelLabelForLine)
      : (cleanHarness ? `${cleanHarness} · ${tr("默认模型", "Default model")}` : "");
    line = effortBadge ? (modelPart ? `${modelPart} · ${effortBadge}` : effortBadge) : modelPart;
  }

  const modelProvider = modelParts(actualModelId).provider || modelParts(hasMessageModel ? requestedModelId : configuredId).provider;
  const summary = [harnessLabel || harness?.label || adapter, modelBadge].filter(Boolean).join(" · ");
  const { modelTitle, modelDetails } = buildModelDetailsLines({
    isRerouted, worker, hasMessageModel, requestedModelId, actualModelId,
    configuredId, modelBadge, modelProvider, summary, effortBadge: effortDetail,
  });

  return {
    line, modelBadge, modelTitle, modelDetails, modelProvider, requestedModelId,
    actualModelId, isRerouted, requestedModelLabel, actualModelLabel: modelBadge,
    effortBadge, effortTier, effortOverridden,
    requestedEffort, isEffortFallback, requestedEffortLabel, effortTitle,
  };
}

export function dshRoute(model: string) {
  try {
    const pair = JSON.parse(model);
    if (Array.isArray(pair) && pair.length === 2) return pair.join("/");
  } catch { /* Plain model ID */ }
  return model;
}
