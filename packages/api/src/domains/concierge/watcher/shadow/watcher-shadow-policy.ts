export type WatcherShadowChannel = 'nudge' | 'remember' | 'suggestion' | 'desk';
export type WatcherShadowStratum = 'command_long' | 'other_long' | 'short';

export interface WatcherShadowFirstIntent {
  caseId: string;
  occurredAt: number;
  followupUntil: number;
  roundId: string;
  invocationId: string;
  memberCatId: string;
  guidanceDigest: string;
  channel: WatcherShadowChannel;
  route: string;
}

export interface WatcherShadowCase extends WatcherShadowFirstIntent {
  studyId: string;
  userId: string;
  threadId: string;
  group: 'normal' | 'shadow';
  stratum: WatcherShadowStratum;
  payload: unknown;
  material: unknown;
  receipt?: { status: 'sealed' | 'accepted' | 'not_accepted' | 'unverified'; httpStatus?: number; at: number };
}

export interface WatcherShadowAssignment {
  threadId: string;
  assignedAt: number;
  stratum: WatcherShadowStratum;
  preWorkRounds: number;
  /** Counting stops at six: sufficient for the frozen <=5 / >5 strata, not a total. */
  preWorkRoundsAtLeast?: boolean;
  classification?: string;
  preWorkWindow?: { since: number; until: number; throughSequence: number };
  preWorkInvocationIds?: string[];
  group: 'normal' | 'shadow';
  first?: WatcherShadowFirstIntent;
  rejectedIntents?: WatcherShadowFirstIntent[];
}

export interface WatcherShadowState {
  v: 1;
  userId: string;
  studyId: string;
  revision: number;
  /** Owner switches conflict only with other control edits, not background case writes. */
  controlRevision: number;
  enabled: boolean;
  seed: string;
  startedAt: number;
  enrollmentEndsAt: number;
  enrollmentClosedAt?: number;
  assignments: Record<string, WatcherShadowAssignment>;
  exemptions: Array<{ threadId: string; sourceMessageId: string; quote: string }>;
  controlEvents: Array<{ at: number; enabled: boolean }>;
  commandThreadIds?: string[];
}

export const WATCHER_SHADOW_WINDOW_MS = 7 * 86_400_000;

export function watcherShadowEnrollmentOpen(state: WatcherShadowState, now: number): boolean {
  return state.enabled && state.enrollmentClosedAt === undefined && now < state.enrollmentEndsAt;
}

/** Experiment silence is separate from the household watcher and thread preferences. */
export function watcherShadowSilences(state: WatcherShadowState | null, threadId: string, now: number): boolean {
  const assignment = state?.assignments[threadId];
  return Boolean(
    state?.enabled && assignment?.group === 'shadow' && assignment.first && now < assignment.first.followupUntil,
  );
}
