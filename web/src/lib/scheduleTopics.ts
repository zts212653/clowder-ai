import type { Schedule } from "./api";

/**
 * Returns the set of topic IDs currently bound to at least one enabled
 * recurring schedule (`topicMode === "reuse"`). Topics that only ran a
 * schedule historically, whose schedule is paused/deleted, or one-off topics
 * created by `"new"` mode schedules are excluded.
 */
export function collectActiveScheduleTopicIds(
  schedules: ReadonlyArray<Pick<Schedule, "enabled" | "topicMode" | "topicId">>,
): Set<string> {
  const set = new Set<string>();
  for (const s of schedules) {
    if (!s.enabled || s.topicMode !== "reuse") continue;
    const topicId = s.topicId?.trim();
    if (topicId) set.add(topicId);
  }
  return set;
}
