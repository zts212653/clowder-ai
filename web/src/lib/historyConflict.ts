import type { AgentProfile, AgentProfilePatch, AgentProfileSnapshot, CompanionMemorySnapshot } from "./api.ts";
import { ApiError } from "./api/client.ts";
import { tr } from "./i18n.ts";
import type { Locale } from "./api/topicsTypes.ts";

export interface ProfileConflictPayload {
  currentVersion: number;
  currentProfile: AgentProfile | null;
}

export interface MemoryConflictPayload {
  currentVersion: number;
  currentContent: string;
}

export function createLatestRequestGuard(initialKey: string) {
  let key = initialKey;
  let seq = 0;
  return {
    reset: (nextKey: string) => {
      key = nextKey;
      seq += 1;
    },
    begin: () => ({ key, seq: ++seq }),
    isCurrent: (t: { key: string; seq: number }) => t.key === key && t.seq === seq,
  };
}

export const resolveConflictLabels = (kind: "patch" | "restore", locale?: Locale) => ({
  keep: tr("采用最新版本", "Use latest version", locale),
  overwrite:
    kind === "restore"
      ? tr("先存快照再恢复", "Snapshot & restore", locale)
      : tr("先存快照再保存我的修改", "Snapshot & save mine", locale),
});

export function historyReasonText(reason: string | undefined, locale?: Locale): string {
  switch ((reason ?? "").trim().toLowerCase()) {
    case "manual":
      return tr("手动编辑前快照", "Before manual edit", locale);
    case "agent":
      return tr("主猫更新前快照", "Before Main Cat update", locale);
    case "auto":
    case "system":
      return tr("系统自动更新前快照", "Before automatic update", locale);
    case "update":
      return tr("更新前快照", "Before update", locale);
    case "before_restore":
    case "restore":
      return tr("恢复旧版前备份", "Backup before restore", locale);
    case "clear":
      return tr("清空前备份", "Backup before clear", locale);
    default:
      return reason?.trim() || tr("历史版本快照", "Version snapshot", locale);
  }
}

export function formatSnapshotTimestamp(iso: string | undefined): string {
  if (!iso) return "—";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export const togglePinnedField = (current: readonly string[], key: string): string[] => {
  const norm = key.trim().toLowerCase();
  if (!norm) return [...current];
  return current.includes(norm) ? current.filter((x) => x !== norm) : [...current, norm];
};

export const buildVisibleAgentsPatch = (visibleAgents: string[], expectedVersion: number) => ({
  visibleAgents,
  expectedVersion,
});

export function formatProfileSnapshotText(
  snap: Pick<AgentProfileSnapshot, "summary" | "strengths" | "cautions" | "personality" | "moments">,
  locale?: Locale,
): string {
  const out: string[] = [];
  if (snap.summary?.trim()) out.push(`${tr("分工", "Role", locale)}: ${snap.summary.trim()}`);
  if (snap.strengths?.trim()) out.push(`${tr("擅长", "Strengths", locale)}: ${snap.strengths.trim()}`);
  if (snap.cautions?.trim()) out.push(`${tr("避坑", "Cautions", locale)}: ${snap.cautions.trim()}`);
  if (snap.personality?.trim()) out.push(`${tr("性格", "Voice", locale)}: ${snap.personality.trim()}`);
  if (snap.moments?.trim()) out.push(`${tr("片段", "Moments", locale)}: ${snap.moments.trim()}`);
  return out.join("\n") || tr("（空内容）", "(Empty)", locale);
}

export const formatMemorySnapshotPreview = (snap: Pick<CompanionMemorySnapshot, "content">, locale?: Locale) =>
  (snap.content ?? "").trim() || tr("（空内容）", "(Empty)", locale);

export function describeProfilePatchTarget(patch: AgentProfilePatch, fallback: string, locale?: Locale): string {
  if (patch.clear) return tr("清空画像内容", "Clear profile", locale);
  if (patch.autoUpdate !== undefined && patch.summary === undefined && patch.strengths === undefined) {
    return patch.autoUpdate ? tr("允许主猫自动更新：开启", "Allow auto-updates: On", locale) : tr("允许主猫自动更新：锁定", "Allow auto-updates: Locked", locale);
  }
  if (patch.pinnedFields !== undefined && patch.summary === undefined && patch.strengths === undefined) {
    return patch.pinnedFields.length > 0 ? tr(`固定字段：${patch.pinnedFields.join("、")}`, `Pinned fields: ${patch.pinnedFields.join(", ")}`, locale) : tr("取消全部字段固定", "Unpin all fields", locale);
  }
  return fallback;
}

export function describeMemoryPatchTarget(
  patch: { content?: string; pinned?: boolean; autoUpdate?: boolean; syncCli?: boolean; visibleAgents?: string[]; title?: string; prompt?: string; maxChars?: number },
  fallback: string,
  locale?: Locale,
): string {
  if (patch.pinned !== undefined) return patch.pinned ? tr("固定此记忆：开启", "Pin memory: On", locale) : tr("固定此记忆：取消", "Pin memory: Off", locale);
  if (patch.autoUpdate !== undefined) return patch.autoUpdate ? tr("自动更新：开启", "Auto-update: On", locale) : tr("自动更新：关闭", "Auto-update: Off", locale);
  if (patch.syncCli !== undefined) return patch.syncCli ? tr("同步到外部 CLI：开启", "Sync to external CLIs: On", locale) : tr("同步到外部 CLI：关闭", "Sync to external CLIs: Off", locale);
  if (patch.visibleAgents !== undefined) return tr("更新可见成员范围", "Update visible members", locale);
  if (patch.content === "" && patch.title === undefined && patch.prompt === undefined && patch.maxChars === undefined) return tr("清空记忆内容", "Clear memory content", locale);
  return fallback;
}

function readConflict409(err: unknown) {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  const ver = err.data?.currentVersion;
  return typeof ver === "number" && Number.isFinite(ver) ? { currentVersion: ver, data: err.data } : null;
}

export const parseProfileConflict = (err: unknown): ProfileConflictPayload | null => {
  const c = readConflict409(err);
  if (!c) return null;
  const raw = c.data?.currentProfile;
  return {
    currentVersion: c.currentVersion,
    currentProfile: raw && typeof raw === "object" ? (raw as AgentProfile) : null,
  };
};

export const parseMemoryConflict = (err: unknown): MemoryConflictPayload | null => {
  const c = readConflict409(err);
  return c
    ? {
        currentVersion: c.currentVersion,
        currentContent: typeof c.data?.currentContent === "string" ? c.data.currentContent : "",
      }
    : null;
};

export const countRunes = (text: string): number => Array.from(text).length;
