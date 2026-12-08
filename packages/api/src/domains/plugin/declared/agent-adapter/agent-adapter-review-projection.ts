import {
  type AgentAdapterControlObserver,
  type AgentAdapterReviewEvent,
  type AgentAdapterReviewSnapshot,
  agentAdapterReviewSnapshot,
} from '@clowder-ai/agent-contract';

type ReviewCoordinate = Pick<AgentAdapterReviewSnapshot, 'reviewThreadId' | 'turnId'>;
type ReviewAccepted = Extract<AgentAdapterReviewEvent, { kind: 'accepted' }>;
type ReviewSettled = Extract<AgentAdapterReviewEvent, { kind: 'settled' }>;
type ReviewNotification = Exclude<AgentAdapterReviewEvent, ReviewAccepted>;
const settledStatus = { completed: 'completed', failed: 'failed', interrupted: 'failed' } as const;

/** Serializes authorized review updates and binds each Worker reply to the acknowledged review. */
export function createAgentAdapterReviewProjection({
  runtimeSessionId,
  signal,
  observe,
  onUpdate,
}: {
  runtimeSessionId: string;
  signal: AbortSignal;
  observe: AgentAdapterControlObserver;
  onUpdate?: (review: AgentAdapterReviewSnapshot) => void | Promise<void>;
}) {
  const pending: Array<{ coordinate: ReviewCoordinate; event: ReviewNotification }> = [];
  let accepted: ReviewCoordinate | undefined;
  let terminalQueued = false;
  let publish = Promise.resolve();
  let resolveTerminal!: (review: AgentAdapterReviewSnapshot) => void;
  let rejectTerminal!: (reason: unknown) => void;
  const terminal = new Promise<AgentAdapterReviewSnapshot>((resolve, reject) => {
    resolveTerminal = resolve;
    rejectTerminal = reject;
  });
  void terminal.catch(() => undefined);

  const matches = (candidate: ReviewCoordinate) =>
    accepted?.reviewThreadId === candidate.reviewThreadId && accepted.turnId === candidate.turnId;
  const report = (event: AgentAdapterReviewEvent, publishUpdate = true) => {
    if (terminalQueued) return;
    terminalQueued = event.kind === 'settled';
    publish = publish.then(async () => {
      signal.throwIfAborted();
      const review = agentAdapterReviewSnapshot.parse(await observe(event));
      const status = event.kind === 'settled' ? settledStatus[event.status] : undefined;
      if (
        !matches(review) ||
        review.runtimeSessionId !== runtimeSessionId ||
        review.status !== (status ?? 'running') ||
        review.result?.status !== status
      )
        throw new Error('authoritative_native_review_response_invalid');
      signal.throwIfAborted();
      if (publishUpdate) await onUpdate?.(review);
      if (status) resolveTerminal(review);
    });
    void publish.catch(rejectTerminal);
  };

  return {
    record(coordinate: ReviewCoordinate, event: ReviewNotification) {
      if (terminalQueued || signal.aborted) return;
      if (!accepted) pending.push({ coordinate, event });
      else if (matches(coordinate)) report(event);
    },
    accept(event: ReviewAccepted, acknowledgedTerminal?: ReviewSettled) {
      accepted = event;
      const early = pending
        .splice(0)
        .filter(({ coordinate }) => matches(coordinate))
        .map(({ event }) => event);
      const earlyTerminal = early.findIndex(({ kind }) => kind === 'settled');
      const earlyItems = early
        .slice(0, earlyTerminal < 0 ? early.length : earlyTerminal)
        .flatMap((entry) => (entry.kind === 'item' ? [entry.item] : []));
      report({ ...event, items: [...earlyItems, ...event.items] });
      if (acknowledgedTerminal) report(acknowledgedTerminal, false);
      else if (earlyTerminal >= 0) report(early[earlyTerminal]);
      return terminal;
    },
  };
}
