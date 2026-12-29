import type { Schedule, Topic } from "./api";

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

/**
 * Returns true when a topic is associated with a schedule configured with `silent: true`,
 * covering both dedicated/new topics (`topic.scheduleId === s.id`) and bound reuse topics
 * (`s.topicMode === "reuse" && s.topicId === topic.id`).
 */
export function isSilentScheduleTopic(
  topic: Pick<Topic, "id" | "scheduleId">,
  schedules: ReadonlyArray<Pick<Schedule, "id" | "silent" | "topicMode" | "topicId">>,
): boolean {
  const sid = topic.scheduleId?.trim() ?? "";
  for (const s of schedules) {
    if (!s.silent) continue;
    if (sid && s.id === sid) return true;
    if (s.topicMode === "reuse" && s.topicId?.trim() === topic.id) return true;
  }
  return false;
}
