import type { AgentMessage } from '../../../types.js';

/**
 * An unchanged lifecycle state is recorded again after this long, so transcript
 * readers (a running invocation's observed end and duration) keep a recent
 * activity time.
 */
export const LIFECYCLE_TRANSCRIPT_HEARTBEAT_MS = 30_000;

function appServerLifecycle(msg: AgentMessage): Record<string, unknown> | undefined {
  if (msg.type !== 'status') return undefined;
  const lifecycle = msg.metadata?.diagnostics?.appServerLifecycle;
  return typeof lifecycle === 'object' && lifecycle !== null ? (lifecycle as Record<string, unknown>) : undefined;
}

/**
 * The Codex app-server client re-yields its lifecycle snapshot for every
 * notification of a turn. Live consumers still
 * receive every refresh for activity age and stall warnings. The transcript
 * keeps a lifecycle status when something other than its activity time changed
 * for that session, and otherwise once per heartbeat. Create one per
 * invocation; call it only for an event that is about to be appended.
 */
export function createLifecycleTranscriptFilter(
  heartbeatMs = LIFECYCLE_TRANSCRIPT_HEARTBEAT_MS,
): (msg: AgentMessage, sessionId: string) => boolean {
  let recorded: { key: string; at: number } | undefined;
  return (msg, sessionId) => {
    const lifecycle = appServerLifecycle(msg);
    if (!lifecycle) return true;
    const { lastActivityAt, ...state } = lifecycle;
    const at = typeof lastActivityAt === 'number' ? lastActivityAt : Date.now();
    const key = JSON.stringify([
      sessionId,
      ...Object.entries(state).sort(([left], [right]) => left.localeCompare(right)),
    ]);
    if (recorded?.key === key && at - recorded.at < heartbeatMs) return false;
    recorded = { key, at };
    return true;
  };
}
