import type {
  AccountView,
  AccountsSnapshot,
  Agent,
  AgentRoute,
  AgentRoutePolicy,
  DetectedHarness,
  ModelOption,
} from "./api";
import { tr } from "./i18n.ts";

export const MAX_AGENT_ROUTES = 12;
export const PROVIDER_KEY_BINDING_PREFIX = "provkey:";

export interface MemberSavePayload {
  name?: string;
  displayName?: string;
  customName?: boolean;
  avatar: string;
  color: string;
  adapter: Agent["adapter"];
  accountId: string;
  model: string;
  reasoningEffort: string;
  codexServiceTier: NonNullable<Agent["codexServiceTier"]>;
  claudeCacheTtl: NonNullable<Agent["claudeCacheTtl"]>;
  routes?: AgentRoute[];
  routePolicy?: AgentRoutePolicy;
  aliases: string[];
  available: boolean;
}

export function normalizeAgentRoute(r: AgentRoute): AgentRoute {
  const adapter = (r.adapter ?? "").trim();
  const tier = adapter === "codex" ? (r.codexServiceTier ?? "") : "";
  const cacheTtl = adapter === "claude" ? (r.claudeCacheTtl ?? "") : "";
  return {
    adapter,
    accountId: (r.accountId ?? "").trim(),
    model: (r.model ?? "").trim(),
    reasoningEffort: (r.reasoningEffort ?? "").trim(),
    codexServiceTier: tier,
    claudeCacheTtl: cacheTtl,
  };
}

export function normalizeAgentRoutePolicy(raw?: string): "priority" | "balance" {
  return (raw ?? "").trim().toLowerCase() === "balance" ? "balance" : "priority";
}

export function getEffectiveAgentRoutes(
  agent: Pick<Agent, "adapter" | "accountId" | "model" | "reasoningEffort" | "codexServiceTier" | "claudeCacheTtl" | "routes">,
): AgentRoute[] {
  if (agent.routes && agent.routes.length > 0) {
    return agent.routes.map(normalizeAgentRoute);
  }
  return [
    normalizeAgentRoute({
      adapter: agent.adapter,
      accountId: agent.accountId ?? "",
      model: agent.model ?? "",
      reasoningEffort: agent.reasoningEffort ?? "",
      codexServiceTier: agent.codexServiceTier ?? "",
      claudeCacheTtl: agent.claudeCacheTtl ?? "",
    }),
  ];
}

export function withUpdatedAgentRoutes(
  draft: Agent,
  nextRoutes: readonly AgentRoute[],
  nextPolicy?: AgentRoutePolicy,
): Agent {
  const normalized = (nextRoutes.length > 0 ? nextRoutes : getEffectiveAgentRoutes(draft)).map(
    normalizeAgentRoute,
  );
  const primary = normalized[0];
  const policy: AgentRoutePolicy =
    nextPolicy !== undefined
      ? normalizeAgentRoutePolicy(nextPolicy) === "balance"
        ? "balance"
        : ""
      : normalizeAgentRoutePolicy(draft.routePolicy) === "balance"
        ? "balance"
        : "";
  return {
    ...draft,
    adapter: primary.adapter,
    accountId: primary.accountId ?? "",
    model: primary.model ?? "",
    reasoningEffort: primary.reasoningEffort ?? "",
    codexServiceTier: primary.adapter === "codex" ? primary.codexServiceTier ?? "" : "",
    claudeCacheTtl: primary.adapter === "claude" ? primary.claudeCacheTtl ?? "" : "",
    routes: normalized.length > 1 ? normalized : undefined,
    routePolicy: policy,
  };
}

export function pickNextDefaultRoute(
  existingRoutes: readonly AgentRoute[],
  accountsSnap: AccountsSnapshot | null,
): AgentRoute {
  const primary = normalizeAgentRoute(
    existingRoutes[0] ?? { adapter: "claude", accountId: "", model: "", reasoningEffort: "" },
  );
  const usedAccounts = new Set(
    existingRoutes
      .filter((r) => r.adapter === primary.adapter)
      .map((r) => (r.accountId ?? "").trim()),
  );
  const spareAccount = (accountsSnap?.accounts ?? []).find(
    (a) => a.adapter === primary.adapter && !a.lapsed && !usedAccounts.has(a.id),
  );
  if (spareAccount) {
    return normalizeAgentRoute({
      ...primary,
      accountId: spareAccount.id,
    });
  }
  return normalizeAgentRoute(existingRoutes[existingRoutes.length - 1] ?? primary);
}

function quotaModelGroupKey(model: string): "gemini" | "claude_gpt" | "" {
  const m = model.trim().toLowerCase();
  if (!m) return "";
  if (m.includes("gemini")) return "gemini";
  if (
    m.includes("claude") ||
    m.includes("opus") ||
    m.includes("sonnet") ||
    m.includes("haiku") ||
    m.includes("gpt")
  ) {
    return "claude_gpt";
  }
  return "";
}

export interface RouteQuotaHint {
  text: string;
  tone: "muted" | "warn" | "danger";
}

export interface ResolvedRouteAccountRef {
  boundAcc?: AccountView | null;
  boundProvKey?: { invalid: boolean; quotaDetail?: string } | null;
}

export function computeRouteQuotaHint(
  route: AgentRoute,
  accountsSnap: AccountsSnapshot | null,
  harness: DetectedHarness | undefined,
  L: (zh: string, en: string) => string,
  nowMs = Date.now(),
  resolved?: ResolvedRouteAccountRef,
): RouteQuotaHint | null {
  if (harness && !harness.installed) return { text: L("CLI 未安装", "CLI not installed"), tone: "danger" };
  if (!accountsSnap) return null;

  const accId = (route.accountId ?? "").trim();
  if (accId) {
    let provKey = resolved?.boundProvKey;
    if (provKey === undefined) {
      for (const p of accountsSnap.providers ?? []) {
        const k = p.keys.find((item) => item.bindingId === accId);
        if (k) {
          provKey = { invalid: Boolean(k.probe?.invalid), quotaDetail: k.probe?.balance || k.probe?.status || "" };
          break;
        }
      }
    }
    if (provKey) {
      return provKey.invalid
        ? { text: L("密钥失效", "Invalid key"), tone: "danger" }
        : { text: provKey.quotaDetail || L("按量 API 密钥", "Pay-as-you-go key"), tone: "muted" };
    }
    if (accId.startsWith(PROVIDER_KEY_BINDING_PREFIX)) {
      return { text: L("绑定密钥已失效", "Bound key missing"), tone: "danger" };
    }
  }

  const adapterAccounts = (accountsSnap.accounts ?? []).filter((a) => a.adapter === route.adapter);
  const target = accId
    ? resolved?.boundAcc !== undefined
      ? resolved.boundAcc
      : adapterAccounts.find((a) => a.id === accId) ?? null
    : adapterAccounts.find((a) => a.active) ?? (adapterAccounts.length === 1 ? adapterAccounts[0] : null);
  if (!target) {
    return accId ? { text: L("绑定账号已失效", "Bound account missing"), tone: "danger" } : null;
  }
  if (target.lapsed) {
    return { text: L("凭据已失效", "Expired"), tone: "danger" };
  }
  const q = target.quota;
  if (!q) return null;
  const effModel = (route.model || harness?.defaultModel || "").trim();
  const groupKey = route.adapter === "antigravity" ? quotaModelGroupKey(effModel) : "";
  const windows = q.windows ?? [];
  const matchedAnyGroup = Boolean(
    groupKey && windows.some((w) => quotaModelGroupKey(w.group ?? "") === groupKey),
  );
  let hasUsed = false;
  let maxUsed = 0;
  for (const w of windows) {
    const wg = quotaModelGroupKey(w.group ?? "");
    if (groupKey && wg !== groupKey && (wg !== "" || (matchedAnyGroup && (w.group ?? "").trim() !== ""))) {
      continue;
    }
    if (w.display && w.usedPercent === 0) continue;
    if (w.resetsAt) {
      const resetMs = Date.parse(w.resetsAt);
      if (!Number.isNaN(resetMs) && resetMs <= nowMs) continue;
    }
    if (!hasUsed || w.usedPercent > maxUsed) {
      hasUsed = true;
      maxUsed = w.usedPercent;
    }
  }
  if (hasUsed) {
    const remaining = Math.max(0, Math.round(100 - maxUsed));
    const tone: RouteQuotaHint["tone"] = maxUsed >= 99.5 ? "danger" : maxUsed >= 80 ? "warn" : "muted";
    if (groupKey === "gemini") {
      return { text: L(`Gemini 池 余 ${remaining}%`, `Gemini ${remaining}% left`), tone };
    }
    if (groupKey === "claude_gpt") {
      return { text: L(`Claude 池 余 ${remaining}%`, `Claude ${remaining}% left`), tone };
    }
    return { text: L(`余 ${remaining}%`, `${remaining}% left`), tone };
  }
  if (q.balance) {
    return { text: L(`余额 ${q.balance}`, `Balance ${q.balance}`), tone: "muted" };
  }
  return null;
}

function serializeRoutesSig(routes: readonly AgentRoute[]): string {
  return routes
    .map((raw) => {
      const r = normalizeAgentRoute(raw);
      return `${r.adapter}\0${r.accountId ?? ""}\0${r.model ?? ""}\0${r.reasoningEffort ?? ""}\0${r.codexServiceTier ?? ""}\0${r.claudeCacheTtl ?? ""}`;
    })
    .join("\x1f");
}

export function deriveMentionHandle(displayName: string): string {
  return displayName.trim().replace(/\s+/g, "-");
}

function normalizeMemberNameKey(raw: string): string {
  return raw.trim().replace(/^@+/, "").trim().toLowerCase();
}

export function findDuplicateMemberName(
  candidate: Pick<Agent, "id" | "name" | "displayName">,
  existingAgents: readonly Pick<Agent, "id" | "name" | "displayName">[],
): string | null {
  const candEntries: Array<{ key: string; label: string }> = [];
  const seenCand = new Set<string>();
  for (const raw of [candidate.displayName, candidate.name]) {
    const label = raw.trim().replace(/^@+/, "").trim();
    const key = normalizeMemberNameKey(raw);
    if (!key || seenCand.has(key)) continue;
    seenCand.add(key);
    candEntries.push({ key, label });
  }
  if (candEntries.length === 0) return null;

  for (const other of existingAgents) {
    if (candidate.id && other.id === candidate.id) continue;
    const otherKeys = new Set(
      [other.displayName, other.name].map(normalizeMemberNameKey).filter(Boolean),
    );
    for (const entry of candEntries) {
      if (otherKeys.has(entry.key)) {
        return entry.label;
      }
    }
  }
  return null;
}

export function pickUniqueMemberName(
  baseName: string,
  existingAgents: readonly Pick<Agent, "name" | "displayName">[],
): { displayName: string; name: string; usedBase: boolean } {
  const base = baseName.trim() || "Member";
  const used = new Set<string>();
  for (const a of existingAgents) {
    const dk = normalizeMemberNameKey(a.displayName);
    const nk = normalizeMemberNameKey(a.name);
    if (dk) used.add(dk);
    if (nk) used.add(nk);
  }
  const isFree = (display: string) => {
    const handle = deriveMentionHandle(display);
    return !used.has(normalizeMemberNameKey(display)) && !used.has(normalizeMemberNameKey(handle));
  };
  if (isFree(base)) {
    return { displayName: base, name: deriveMentionHandle(base), usedBase: true };
  }
  for (let n = 2; n < 10000; n++) {
    const display = `${base} ${n}`;
    if (isFree(display)) {
      return { displayName: display, name: deriveMentionHandle(display), usedBase: false };
    }
  }
  const fallback = `${base} ${Date.now()}`;
  return { displayName: fallback, name: deriveMentionHandle(fallback), usedBase: false };
}

export function parseMemberAliases(aliasesText: string): string[] {
  return aliasesText
    .split(/[,，\s]+/)
    .map((s) => s.trim().replace(/^@/, ""))
    .filter(Boolean);
}

export function buildMemberSyncSignature(agent: Agent, uiStyle: string): string {
  const routes = getEffectiveAgentRoutes(agent);
  return [
    agent.id,
    agent.displayName,
    agent.name,
    agent.customName ? "1" : "0",
    agent.avatar,
    agent.color,
    agent.adapter,
    agent.accountId ?? "",
    agent.model,
    agent.reasoningEffort ?? "",
    agent.codexServiceTier ?? "",
    agent.claudeCacheTtl ?? "",
    serializeRoutesSig(routes),
    normalizeAgentRoutePolicy(agent.routePolicy),
    agent.available ? "1" : "0",
    agent.aliases.join(","),
    uiStyle,
  ].join("|");
}

export function shouldRollbackFailedMemberDraft(
  targetDraft: Agent,
  targetAliasesText: string,
  saved?: Agent,
): boolean {
  if (!saved) return false;
  return (
    targetDraft.displayName === saved.displayName &&
    targetDraft.name === saved.name &&
    targetAliasesText === saved.aliases.join(", ")
  );
}

export function buildMemberUpdatePayload(
  draft: Agent,
  aliasesText: string,
  saved?: Agent,
  existingAgents?: readonly Pick<Agent, "id" | "name" | "displayName">[],
): { ok: true; payload: MemberSavePayload } | { ok: false; error: string } {
  const displayName = draft.displayName.trim();
  const rawName = draft.name.trim();
  const validDisplayKey = normalizeMemberNameKey(displayName);
  const validNameKey = normalizeMemberNameKey(rawName);
  if (!validDisplayKey && !validNameKey) {
    return { ok: false, error: tr("请填写成员名称", "Please enter a member name") };
  }
  const effectiveDisplay = validDisplayKey ? displayName : rawName;
  const name = validNameKey ? rawName : deriveMentionHandle(effectiveDisplay);
  const resolvedDisplay = effectiveDisplay || name;

  const nameEdited =
    !saved || resolvedDisplay !== saved.displayName || name !== saved.name;
  if (existingAgents && nameEdited) {
    const dup = findDuplicateMemberName(
      { id: draft.id, name, displayName: resolvedDisplay },
      existingAgents,
    );
    if (dup) {
      return {
        ok: false,
        error: tr(
          `成员名称「${dup}」已存在，请换一个名称`,
          `Member name "${dup}" already exists. Please choose another name.`,
        ),
      };
    }
  }

  const effectiveRoutes = getEffectiveAgentRoutes(draft);
  const primary = effectiveRoutes[0];
  const hadMultiRoutes = (saved?.routes?.length ?? 0) > 1;
  const normalizedPolicy = normalizeAgentRoutePolicy(draft.routePolicy);
  const savedPolicy = normalizeAgentRoutePolicy(saved?.routePolicy);

  const basePayload: MemberSavePayload = {
    avatar: draft.avatar,
    color: draft.color,
    adapter: primary.adapter,
    accountId: primary.accountId ?? "",
    model: primary.model ?? "",
    reasoningEffort: primary.reasoningEffort ?? "",
    codexServiceTier: primary.adapter === "codex" ? primary.codexServiceTier ?? "" : "",
    claudeCacheTtl: primary.adapter === "claude" ? primary.claudeCacheTtl ?? "" : "",
    aliases: parseMemberAliases(aliasesText),
    available: draft.available,
  };
  if (effectiveRoutes.length > 1 || hadMultiRoutes) {
    basePayload.routes = effectiveRoutes;
  }
  if (normalizedPolicy === "balance" || normalizedPolicy !== savedPolicy) {
    basePayload.routePolicy = normalizedPolicy === "balance" ? "balance" : "priority";
  }

  if (saved) {
    if (!saved.customName && !nameEdited) {
      // Omit name/displayName when user did not touch name on a default-following member
      // so cross-tab locale/style switches never accidentally lock a stale default name.
      return { ok: true, payload: basePayload };
    }
    return {
      ok: true,
      payload: {
        ...basePayload,
        name,
        displayName: resolvedDisplay,
        customName: saved.customName || nameEdited,
      },
    };
  }

  return {
    ok: true,
    payload: {
      ...basePayload,
      name,
      displayName: resolvedDisplay,
    },
  };
}

export function hasMemberChanges(payload: MemberSavePayload, saved: Agent): boolean {
  if (
    (payload.displayName !== undefined && payload.displayName !== saved.displayName) ||
    (payload.name !== undefined && payload.name !== saved.name) ||
    payload.avatar !== saved.avatar ||
    payload.color !== saved.color ||
    payload.adapter !== saved.adapter ||
    payload.accountId !== (saved.accountId ?? "") ||
    payload.model !== saved.model ||
    payload.codexServiceTier !== (saved.codexServiceTier ?? "") ||
    payload.claudeCacheTtl !== (saved.claudeCacheTtl ?? "") ||
    payload.reasoningEffort !== (saved.reasoningEffort ?? "") ||
    payload.available !== saved.available
  ) {
    return true;
  }
  if (payload.routes && serializeRoutesSig(payload.routes) !== serializeRoutesSig(getEffectiveAgentRoutes(saved))) {
    return true;
  }
  if (
    payload.routePolicy !== undefined &&
    normalizeAgentRoutePolicy(payload.routePolicy) !== normalizeAgentRoutePolicy(saved.routePolicy)
  ) {
    return true;
  }
  if (payload.aliases.length !== saved.aliases.length) {
    return true;
  }
  return payload.aliases.some((alias, idx) => alias !== saved.aliases[idx]);
}

export function reorderAgentIds(ids: string[], fromIndex: number, toIndex: number): string[] {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= ids.length ||
    toIndex >= ids.length ||
    fromIndex === toIndex
  ) {
    return ids.slice();
  }
  const next = ids.slice();
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

export function applyAgentOrder<T extends { id: string }>(
  items: T[],
  orderedIds: string[] | null,
): T[] {
  if (!orderedIds || orderedIds.length === 0) return items;
  const byId = new Map(items.map((item) => [item.id, item]));
  const result: T[] = [];
  const seen = new Set<string>();
  for (const id of orderedIds) {
    const item = byId.get(id);
    if (item && !seen.has(id)) {
      seen.add(id);
      result.push(item);
    }
  }
  for (const item of items) {
    if (!seen.has(item.id)) {
      result.push(item);
    }
  }
  return result;
}

export function supportsFast(model: ModelOption | null): boolean | undefined {
  return model?.serviceTiers?.some((tier) => tier === "priority" || tier === "fast");
}

export interface MemberDeleteErrorState {
  agentId: string;
  message: string;
}

export function resolvePostDeleteSelectedId(
  currentSelectedId: string,
  deletedId: string,
  remainingAgents: readonly Pick<Agent, "id">[],
): string | null {
  if (currentSelectedId !== deletedId) return null;
  return remainingAgents[0]?.id ?? "";
}

export function resolveMemberDeleteError(
  err: MemberDeleteErrorState | null,
  activeAgentId: string,
): string {
  if (!err || !activeAgentId || err.agentId !== activeAgentId) return "";
  return err.message;
}
