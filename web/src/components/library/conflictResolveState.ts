import type {
  LibrarySkillConflictAction,
  LibrarySkillConflictResolution,
} from "../../lib/api";

export interface ConflictMatchTarget {
  key: string;
  skillName: string;
  agents: string[];
}

export interface ConflictRetryState {
  action: LibrarySkillConflictAction;
  failedByKey: Record<string, string>;
}

/**
 * Maps failed resolve results back to displayed conflict directory groups in O(N).
 * Matches by skill name + any overlapping agent ID so single-sided SameAs twins
 * (e.g. only "agy" installed while response includes ["agy", "antigravity"]) still resolve.
 */
export function collectFailedConflictMap(
  entries: ConflictMatchTarget[],
  results: LibrarySkillConflictResolution[],
  fallbackMsg: string,
): Record<string, string> {
  const bySkillAndAgent = new Map<string, ConflictMatchTarget>();
  for (const entry of entries) {
    for (const id of entry.agents) {
      bySkillAndAgent.set(`${entry.skillName}\0${id}`, entry);
    }
  }
  const nextFailed: Record<string, string> = {};
  for (const r of results) {
    if (r.status !== "failed") continue;
    for (const id of r.agents) {
      const match = bySkillAndAgent.get(`${r.name}\0${id}`);
      if (match) {
        nextFailed[match.key] = r.error || fallbackMsg;
        break;
      }
    }
  }
  return nextFailed;
}

/**
 * Atomically transitions retry state after a resolve attempt.
 * On HTTP/network error, clears retry state so stale actions/scopes can never cross-contaminate.
 */
export function nextConflictRetryState(
  outcome:
    | { ok: true; action: LibrarySkillConflictAction; failedByKey: Record<string, string> }
    | { ok: false },
): ConflictRetryState | null {
  if (!outcome.ok) return null;
  if (Object.keys(outcome.failedByKey).length === 0) return null;
  return {
    action: outcome.action,
    failedByKey: outcome.failedByKey,
  };
}
