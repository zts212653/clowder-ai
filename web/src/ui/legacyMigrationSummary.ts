import type { LegacyDetectResponse } from "../lib/api/systemTypes.ts";

export type LegacySourceCounts = NonNullable<LegacyDetectResponse["activeSource"]>["counts"];

export interface LegacySummaryLines {
  primary: string;
  secondary: string;
  isZeroRecommended: boolean;
  showReviewOptionsCTA: boolean;
}

export function buildLegacySummaryLines(
  counts: LegacySourceCounts | undefined,
  L: (zh: string, en: string) => string,
): LegacySummaryLines {
  if (!counts) {
    return { primary: "", secondary: "", isZeroRecommended: false, showReviewOptionsCTA: false };
  }
  const cats = counts.cats ?? 0;
  const providers = counts.providers ?? 0;
  const skills = counts.skills ?? 0;
  const skillsOpt = counts.skillsOptional ?? 0;
  const skillsSkip = counts.skillsSkipped ?? 0;
  const mcps = counts.mcps ?? 0;
  const mcpsOpt = counts.mcpsOptional ?? 0;
  const mcpsSkip = counts.mcpsSkipped ?? 0;
  const memories = counts.memories ?? 0;
  const transcripts = counts.transcripts ?? 0;

  const totalOpt = skillsOpt + mcpsOpt;
  const totalSkip = skillsSkip + mcpsSkip;
  const hasOtherData = memories > 0 || transcripts > 0;
  const isZeroRecommended = cats === 0 && providers === 0 && skills === 0 && mcps === 0;
  const showReviewOptionsCTA = isZeroRecommended && totalOpt > 0 && !hasOtherData;

  const primaryParts = [
    cats > 0
      ? L(`${cats} 位成员`, `${cats} ${cats === 1 ? "member" : "members"}`)
      : L("未发现用户成员", "No user members"),
    providers > 0 ? L(`${providers} 个服务商`, `${providers} ${providers === 1 ? "provider" : "providers"}`) : "",
    skills > 0 ? L(`推荐 ${skills} 个技能`, `${skills} recommended ${skills === 1 ? "skill" : "skills"}`) : "",
    mcps > 0 ? L(`推荐 ${mcps} 个外部 MCP`, `${mcps} recommended external MCP`) : "",
  ].filter(Boolean);

  if (isZeroRecommended && (totalOpt > 0 || totalSkip > 0)) {
    primaryParts.push(L("推荐 0 个技能 · 0 个外部 MCP", "0 recommended skills · 0 external MCP"));
  }

  const secondaryParts: string[] = [];
  if (isZeroRecommended && totalSkip > 0) {
    secondaryParts.push(L("已过滤旧版专属项", "Legacy built-in items filtered"));
  }
  if (totalOpt > 0) {
    secondaryParts.push(L(`另有 ${totalOpt} 项可选`, `${totalOpt} optional`));
  }
  if (totalSkip > 0) {
    secondaryParts.push(L(`已跳过 ${totalSkip} 项`, `${totalSkip} skipped`));
  }
  if (memories > 0) {
    secondaryParts.push(L(`${memories} 份记忆`, `${memories} ${memories === 1 ? "memory" : "memories"}`));
  }
  if (transcripts > 0) {
    secondaryParts.push(L(`${transcripts} 份对话记录`, `${transcripts} ${transcripts === 1 ? "transcript" : "transcripts"}`));
  }

  return {
    primary: primaryParts.join(" · "),
    secondary: secondaryParts.join(" · "),
    isZeroRecommended,
    showReviewOptionsCTA,
  };
}
