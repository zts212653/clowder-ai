import type { Agent, AgentProfile, Locale } from "./api.ts";
import { tr } from "./i18n.ts";

export const AGENT_PROFILE_SUMMARY_MAX = 40;
export const AGENT_PROFILE_STRENGTHS_MAX = 160;
export const AGENT_PROFILE_CAUTIONS_MAX = 160;
export const AGENT_PROFILE_PERSONALITY_MAX = 120;
export const AGENT_PROFILE_MOMENTS_MAX = 240;

export type AgentProfileFieldKey = "summary" | "strengths" | "cautions" | "personality" | "moments";

export const PROFILE_FIELD_KEYS: readonly AgentProfileFieldKey[] = [
  "summary",
  "strengths",
  "cautions",
  "personality",
  "moments",
];

export function normalizeAgentProfile(profile?: Partial<AgentProfile> | null): AgentProfile {
  return {
    summary: profile?.summary ?? "",
    strengths: profile?.strengths ?? "",
    cautions: profile?.cautions ?? "",
    personality: profile?.personality ?? "",
    moments: profile?.moments ?? "",
    autoUpdate: profile?.autoUpdate ?? true,
    sources: Array.isArray(profile?.sources) ? profile.sources : [],
    updatedAt: profile?.updatedAt ?? "",
    version: typeof profile?.version === "number" ? profile.version : 0,
    pinnedFields: Array.isArray(profile?.pinnedFields) ? profile.pinnedFields : [],
  };
}

export function hasAgentProfileContent(profile?: Partial<AgentProfile> | null): boolean {
  if (!profile) return false;
  return Boolean(
    profile.summary?.trim() ||
      profile.strengths?.trim() ||
      profile.cautions?.trim() ||
      profile.personality?.trim() ||
      profile.moments?.trim(),
  );
}

type CalendarDayTime =
  | { kind: "today"; hm: string }
  | { kind: "yesterday"; hm: string }
  | { kind: "date"; md: string; hm: string };

function parseCalendarDayTime(iso: string | undefined, now: Date): CalendarDayTime | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const hm = `${hh}:${mm}`;
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return { kind: "today", hm };
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const isYesterday =
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate();
  if (isYesterday) return { kind: "yesterday", hm };
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const da = String(d.getDate()).padStart(2, "0");
  return { kind: "date", md: `${mo}-${da}`, hm };
}

export function formatAgentProfileUpdatedAt(
  iso: string | undefined,
  locale?: Locale,
  now: Date = new Date(),
): string {
  const parsed = parseCalendarDayTime(iso, now);
  if (!parsed) return tr("暂无实证沉淀", "No observations yet", locale);
  if (parsed.kind === "today") {
    return tr(`更新于 今天 ${parsed.hm}`, `Updated today ${parsed.hm}`, locale);
  }
  if (parsed.kind === "yesterday") {
    return tr(`更新于 昨天 ${parsed.hm}`, `Updated yesterday ${parsed.hm}`, locale);
  }
  return tr(`更新于 ${parsed.md} ${parsed.hm}`, `Updated ${parsed.md} ${parsed.hm}`, locale);
}

export function formatCompanionCadence(
  intervalHours: number | undefined,
  locale?: Locale,
): string {
  if (intervalHours && intervalHours >= 24 && intervalHours % 24 === 0) {
    const days = Math.round(intervalHours / 24);
    return days === 1
      ? tr("每日 1 次", "Daily", locale)
      : tr(`每 ${days} 天`, `Every ${days}d`, locale);
  }
  const hours = Math.max(1, Math.round(intervalHours || 4));
  return tr(`每 ${hours} 小时`, `Every ${hours}h`, locale);
}

export function formatCompanionLastOrganized(
  iso: string | undefined,
  locale?: Locale,
  now: Date = new Date(),
): string {
  const parsed = parseCalendarDayTime(iso, now);
  if (!parsed) return tr("尚未整理", "Not yet", locale);
  if (parsed.kind === "today") return tr(`上次 ${parsed.hm}`, `Last ${parsed.hm}`, locale);
  if (parsed.kind === "yesterday") {
    return tr(`上次 昨天 ${parsed.hm}`, `Last yesterday ${parsed.hm}`, locale);
  }
  return tr(`上次 ${parsed.md} ${parsed.hm}`, `Last ${parsed.md} ${parsed.hm}`, locale);
}

export function resolveCompanionMainAgentName(
  agents: Pick<Agent, "id" | "displayName">[],
  mainAgentId: string | undefined,
  locale?: Locale,
): string {
  if (mainAgentId) {
    const match = agents.find((a) => a.id === mainAgentId);
    if (match?.displayName?.trim()) return match.displayName;
  }
  return tr("主猫", "Main Cat", locale);
}

export function formatAgentProfilePromptPreview(
  agent: Pick<Agent, "id" | "displayName" | "adapter" | "model" | "reasoningEffort">,
  profile: AgentProfile,
): string {
  const summary = profile.summary.trim();
  const strengths = profile.strengths.trim().replace(/\n+/g, " ");
  const cautions = profile.cautions.trim().replace(/\n+/g, " ");
  const personality = profile.personality.trim().replace(/\n+/g, " ");
  const moments = profile.moments
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  let spec = agent.model ? `${agent.adapter} × ${agent.model}` : agent.adapter;
  if (agent.reasoningEffort?.trim()) {
    spec = `${spec} (${agent.reasoningEffort.trim()})`;
  }
  if (!summary && !strengths && !cautions && !personality && moments.length === 0) {
    return tr(
      `| \`${agent.id}\` | ${agent.displayName} | \`${spec}\` |\n（画像为空，不额外占用提示词空间）`,
      `| \`${agent.id}\` | ${agent.displayName} | \`${spec}\` |\n(Empty profile — takes no extra prompt tokens)`,
    );
  }

  const lines: string[] = [];
  if (personality || moments.length > 0) {
    lines.push(tr("【仅注入给自己】", "[Self-only]"));
    if (personality) lines.push(tr(`- 你的性格与口吻：${personality}`, `- Your personality & voice: ${personality}`));
    if (moments.length > 0) {
      lines.push(
        tr(
          "- 你和主人的相处片段与共同梗（自然承接，不要像背规则一样生硬复述）：",
          "- Shared moments & inside jokes with the user (carry naturally, never recite like rules):",
        ),
      );
      for (const m of moments) {
        lines.push(`  - ${m}`);
      }
    }
  }

  if (summary || strengths || cautions) {
    if (lines.length > 0) lines.push("");
    lines.push(tr("【自己可见，也列入所有队友的名册】", "[Shown to self and in all teammates’ rosters]"));
    lines.push(
      `| \`${agent.id}\` | ${agent.displayName} | \`${spec}\` | ${summary ? summary.replace(/\|/g, "\\|") : "—"} |`,
    );
    if (strengths || cautions) {
      lines.push("");
      lines.push(tr(
        "【自己和话题统筹可见】没有可调用的统筹时，所有队友都能看到。其他成员可用 clowder agent list 查询。",
        "[Self and topic lead] All teammates receive details when no lead is available. Others can use clowder agent list.",
      ));
      lines.push(tr(`- **${agent.displayName}**（\`${agent.id}\`）：`, `- **${agent.displayName}** (\`${agent.id}\`):`));
      if (strengths) lines.push(tr(`  - 擅长：${strengths}`, `  - Strengths: ${strengths}`));
      if (cautions) lines.push(tr(`  - 注意：${cautions}`, `  - Watch-outs: ${cautions}`));
    }
  }
  return lines.join("\n");
}
