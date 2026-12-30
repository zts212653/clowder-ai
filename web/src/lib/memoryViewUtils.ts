import { tr } from "./i18n.ts";
import { ApiError, isAgentReady, type Agent, type MemoryConfig, type MemoryItem, type Project } from "./api.ts";
export const MEMORY_KINDS = [
  { value: "profile", get label() { return tr("画像", "Profile"); } }, { value: "preference", get label() { return tr("偏好", "Preference"); } },
  { value: "rule", get label() { return tr("规则", "Rule"); } }, { value: "reference", get label() { return tr("参考", "Reference"); } },
  { value: "fact", get label() { return tr("事实", "Fact"); } }, { value: "procedure", get label() { return tr("流程", "Procedure"); } },
  { value: "episode", get label() { return tr("经历", "Episode"); } },
] as const;
export type MemoryKindValue = (typeof MEMORY_KINDS)[number]["value"];
export const MEMORY_SCOPES = [
  { value: "global", get label() { return tr("全局", "Global"); } }, { value: "project", get label() { return tr("项目", "Project"); } }, { value: "agent", get label() { return tr("成员", "Member"); } },
] as const;
const KIND_VALUES = new Set<string>(MEMORY_KINDS.map((item) => item.value));
export const isMemoryKind = (value: unknown): value is MemoryKindValue =>
  typeof value === "string" && KIND_VALUES.has(value);
export const memoryKindLabel = (kind: string): string =>
  MEMORY_KINDS.find((item) => item.value === kind)?.label ?? (kind || tr("未分类", "Uncategorized"));
export const memoryScopeLabel = (scope: string): string => {
  if (scope === "all") return tr("全部范围", "All scopes");
  return MEMORY_SCOPES.find((item) => item.value === scope)?.label ?? (scope || tr("未知范围", "Unknown scope"));
};
export function memoryDreamReasonLabel(reason?: string): string {
  if (reason === "correction") return tr("写入时更新", "Updated on save");
  if (reason === "manual") return tr("手动整理", "Manual organize");
  return tr("空闲整理", "Idle organize");
}
export function memoryDreamActionLabel(action?: string): string {
  switch (action) {
    case "superseded": return tr("被新记忆替代", "Superseded by newer memory");
    case "merge": return tr("提纯合并", "Merged & refined");
    case "merged": return tr("已并入合并项", "Merged into refined memory");
    case "update": return tr("原地更新", "Updated in place");
    default: return tr("与保留项重复", "Duplicate of kept memory");
  }
}
export type MemoryConfigDraft = {
  enabled: boolean; dreamEnabled: boolean;
  dreamIntervalMinutes: string; agentId: string;
};
export function toMemoryConfigDraft(config?: MemoryConfig): MemoryConfigDraft {
  return {
    enabled: Boolean(config?.enabled), dreamEnabled: Boolean(config?.dreamEnabled),
    dreamIntervalMinutes: String(config?.dreamIntervalMinutes ?? 60),
    agentId: config?.agentId || "",
  };
}
export function isMemoryConfigDirty(draft: MemoryConfigDraft, config?: MemoryConfig): boolean {
  if (!config) return false;
  return draft.enabled !== Boolean(config.enabled)
    || draft.dreamEnabled !== Boolean(config.dreamEnabled)
    || draft.dreamIntervalMinutes !== String(config.dreamIntervalMinutes)
    || draft.agentId !== (config.agentId || "");
}
export function memoryAutomationLabel(draft: Pick<MemoryConfigDraft, "enabled" | "dreamEnabled">): string {
  const active = [draft.enabled ? tr("自动摘要", "Auto summary") : "", draft.dreamEnabled ? tr("自动做梦", "Auto Dream") : ""].filter(Boolean);
  return active.length ? tr(`${active.join("、")}已开启`, `${active.join(" and ")} enabled`) : tr("默认关闭", "Off by default");
}
export function findMemoryAgent(agents: Agent[], agentId: string): Agent | undefined {
  return agentId ? agents.find((agent) => agent.id === agentId) : undefined;
}
export function readyMemoryAgents(agents: Agent[]): Agent[] {
  return agents.filter(isAgentReady);
}
export function findReadyMemoryAgent(agents: Agent[], agentId: string): Agent | undefined {
  return findMemoryAgent(readyMemoryAgents(agents), agentId);
}
export function memorySummary(config: MemoryConfig | undefined, agents: Agent[]) {
  if (!config) return { state: "loading", label: tr("读取中…", "Loading…") } as const;
  const agent = findReadyMemoryAgent(agents, config.agentId);
  if (config.enabled && agent) {
    return { state: "on", label: tr("自动摘要 · ", "Auto summary · ") + agentName(agent), agent } as const;
  }
  if (!agent && (config.enabled || config.dreamEnabled)) {
    return { state: "unavailable", label: tr("负责猫猫已失效", "Assigned cat unavailable") } as const;
  }
  return { state: "off", label: tr("自动摘要未开启", "Auto summary off") } as const;
}
const WINDOWS_PROJECT_PATH = /^(?:[A-Za-z]:[\\/]|\\\\)/;
/**
 * Display-only alias matching Go procutil.PathKey for already-cleaned Windows
 * project paths. POSIX paths keep their case so distinct paths never collide.
 */
export function memoryProjectAlias(raw: string): string {
  const trimmed = raw.trim();
  if (!WINDOWS_PROJECT_PATH.test(trimmed)) return "";
  return trimmed.replace(/\//g, "\\").toLowerCase();
}
export function buildMemoryProjectMap(projects: Project[]): Map<string, Project> {
  const map = new Map<string, Project>();
  for (const project of projects) {
    map.set(project.id, project);
    const path = project.path?.trim() ?? "";
    if (!path) continue;
    map.set(project.path, project);
    const alias = memoryProjectAlias(path);
    if (alias) map.set(alias, project);
  }
  return map;
}
export function withEditingMemoryItem(items: MemoryItem[], editing: MemoryItem | null): MemoryItem[] {
  return editing && !items.some((item) => item.id === editing.id) ? [editing, ...items] : items;
}
export const errorText = (err: unknown): string => err instanceof Error ? err.message : String(err);
export function memoryDreamErrorNotice(err: unknown):
  | { kind: "busy"; text: string }
  | { kind: "err"; text: string; detail: string } {
  if (err instanceof ApiError && err.status === 409 && err.code === "memory_dream_busy") {
    return { kind: "busy", text: tr("记忆整理正在进行", "Consolidation is already running.") };
  }
  return { kind: "err", text: tr("整理失败", "Could not organize memories"), detail: memoryDreamErrorText(err) };
}
export function memoryDreamErrorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === "memory_dream_conflict") {
      return tr("整理期间记忆有变动，已保留新内容，请重新整理", "Memories changed during consolidation. Your changes were kept. Please run consolidation again.");
    }
    if (err.status === 504 || err.code === "memory_dream_timeout" || err.code === "memory_timeout") {
      return tr(
        "整理超时，已完成的范围已保留，不会重复整理，请稍后重试",
        "Consolidation timed out. Completed scopes were kept and will not be replayed automatically; please try again later.",
      );
    }
    if (err.status === 499 || err.code === "request_canceled") {
      return tr("整理已取消", "Consolidation canceled");
    }
  }
  return errorText(err);
}
export const agentName = (agent: Agent): string => agent.displayName || agent.name || agent.id;
export function parsePositiveMinutes(raw: string): number | null {
  const text = String(raw ?? "").trim();
  const value = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}
export function formatMemoryDateTime(iso: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
