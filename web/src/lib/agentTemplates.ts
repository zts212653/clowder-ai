import type { Agent, AgentProfile, RoleTemplate } from "./api.ts";

export function hasTemplateTargetFields(profile?: Partial<AgentProfile> | null): boolean {
  if (!profile) return false;
  return Boolean(
    profile.summary?.trim() ||
    profile.strengths?.trim() ||
    profile.cautions?.trim(),
  );
}

export function shouldShowDraftCollabGuide(agents: readonly Agent[]): boolean {
  const ready = agents.filter((a) => a.available && !a.runtimeUnavailable);
  return ready.length >= 2 && ready.every((a) => !hasTemplateTargetFields(a.profile)) &&
    ready.some((a) => a.profile?.autoUpdate !== false);
}

export function buildProfileFromTemplate(role: RoleTemplate): {
  summary: string;
  strengths: string;
  cautions: string;
} {
  return {
    summary: role.summary,
    strengths: role.strengths,
    cautions: role.cautions,
  };
}
