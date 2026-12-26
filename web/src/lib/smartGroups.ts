import type { GroupChanges } from "./api";
export type Grain = "auto" | "compact" | "detailed";
export function targetRange(n: number, grain: Grain) {
  let [lo, hi] =
    n >= 50
      ? [5, 8]
      : n >= 30
        ? [4, 6]
        : n >= 15
          ? [3, 5]
          : n >= 6
            ? [2, 4]
            : [1, 2];
  hi = Math.min(n, hi);
  if (grain === "compact") {
    hi = Math.min(4, hi);
    lo = 3;
  }
  if (grain === "detailed") lo = 6;
  return [Math.min(lo, hi), hi];
}
export type Suggestion = {
  topicId: string;
  groupName: string;
  expectedGroupName: string;
  selected: boolean;
};
export function previewChanges(
  rows: Suggestion[],
  names: Map<string, string>,
  existing: string[],
) {
  const assignments = rows
    .filter((r) => r.selected)
    .map(({ topicId, groupName, expectedGroupName }) => ({
      topicId,
      groupName: (names.get(groupName) ?? groupName).trim(),
      expectedGroupName,
    }))
    .filter((r) => r.groupName !== r.expectedGroupName);
  const addGroups = [
    ...new Set(
      assignments.map((a) => a.groupName).filter((n) => !existing.includes(n)),
    ),
  ];
  return { assignments, addGroups } satisfies GroupChanges;
}

export function previewNames(
  groups: string[],
  existing: string[],
  names: Map<string, string>,
  other?: string,
) {
  const used = new Set(existing.map((n) => n.trim()));
  let invalid = false;
  for (const key of groups) {
    if (existing.includes(key)) continue;
    const name = (names.get(key) ?? key).trim();
    if (!name || used.has(name)) invalid = true;
    used.add(name);
  }
  const options = new Map<string, string>();
  for (const key of [...existing, ...groups, ...(other ? [other] : [])]) {
    const name = (names.get(key) ?? key).trim();
    if (name && !options.has(name)) options.set(name, key);
  }
  return {
    invalid,
    choices: [...options].map(([label, value]) => ({ label, value })),
  };
}

type Member = import("./api").Agent;
export const lightMember = (a: Member) => /^(low|minimal|none|off)$/.test(a.reasoningEffort ?? "");
export const heavyMember = (a: Member) => /^(high|xhigh|max|ultra)$/.test(a.reasoningEffort ?? "");
export const needsAutoDowngrade = (a: Member) => heavyMember(a) || a.reasoningEffort === "medium";
export function suggestMember(ready: Member[], saved: string | null) {
  return ready.find(a => a.id === saved) ?? ready.find(lightMember) ??
    ready.find(a => !heavyMember(a)) ?? ready[0];
}
export function elapsedClock(ms: number) {
  return [Math.floor(ms / 60000), Math.floor(ms / 1000) % 60]
    .map(n => String(n).padStart(2, "0")).join(":");
}

export function autoGroupToast(
  result: import("./api").GroupResult,
  L: (zh: string, en: string) => string,
  undo: (changes: GroupChanges, options: { skipExpand: boolean; toastOnError: boolean }) => void,
) {
  if (result.source !== "auto" || !result.updatedTopics?.length) return;
  const topics = result.updatedTopics;
  return {
    text: topics.length === 1
      ? L("已自动归入「" + topics[0].groupName + "」", "Automatically grouped in “" + topics[0].groupName + "”")
      : L("已自动归组 " + topics.length + " 个新会话", "Auto-grouped " + topics.length + " new topics"),
    undo: () => undo(result.previous, { skipExpand: true, toastOnError: true }),
  };
}
