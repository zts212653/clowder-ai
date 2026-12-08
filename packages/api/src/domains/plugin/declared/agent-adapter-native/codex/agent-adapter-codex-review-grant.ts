import {
  type AgentAdapterControlObserver,
  type AgentAdapterReviewEvent,
  type AgentAdapterReviewItem,
  type AgentAdapterReviewSnapshot,
  agentAdapterReviewSnapshot,
} from '@clowder-ai/agent-contract';
import { asCodexAppServerRecord } from '../../../../cats/services/agents/providers/CodexAppServerEventMapper.js';
import { runCodexAppServerNativeRpc } from '../../../../cats/services/agents/providers/CodexAppServerNativeRpc.js';
import type { AgentCarrierSession, ProviderNativeReviewRequest } from '../../../../cats/services/types.js';

type ReviewCoordinate = { reviewThreadId: string; turnId: string };
type ReviewNotification = Exclude<AgentAdapterReviewEvent, { kind: 'accepted' }>;

function projectItem(value: unknown, completedAt: unknown): AgentAdapterReviewItem | undefined {
  const item = asCodexAppServerRecord(value);
  if (typeof item?.id !== 'string' || typeof completedAt !== 'number' || !Number.isFinite(completedAt)) return;
  const { id, type, review, text } = item;
  if (type === 'enteredReviewMode' && typeof review === 'string')
    return { id, kind: 'mode_entered', text: review, completedAt };
  if (type === 'exitedReviewMode' && typeof review === 'string')
    return { id, kind: 'mode_exited', text: review, completedAt };
  if (type === 'agentMessage' && typeof text === 'string') return { id, kind: 'message', text, completedAt };
}

function reviewTarget(target: ProviderNativeReviewRequest['target']) {
  switch (target.kind) {
    case 'uncommitted_changes':
      return { type: 'uncommittedChanges' };
    case 'base_branch':
      return { type: 'baseBranch', branch: target.branch };
    case 'commit':
      return { type: 'commit', sha: target.sha, ...(target.title ? { title: target.title } : {}) };
    case 'custom':
      return { type: 'custom', instructions: target.instructions };
  }
}

export function requestAuthorizedCodexReview(input: {
  wire: AgentCarrierSession;
  sessionId: string;
  timeoutMs: number;
  signal: AbortSignal;
  request: ProviderNativeReviewRequest;
  observe: AgentAdapterControlObserver;
  onUpdate?: (review: AgentAdapterReviewSnapshot) => void | Promise<void>;
}): Promise<AgentAdapterReviewSnapshot> {
  const { wire, sessionId, timeoutMs, signal, request, observe, onUpdate } = input;
  const pending: Array<{ coordinate: ReviewCoordinate; event: ReviewNotification }> = [];
  let coordinate: ReviewCoordinate | undefined;
  let startRequested = false;
  let terminalQueued = false;
  let publish = Promise.resolve();
  let resolveTerminal!: (value: AgentAdapterReviewSnapshot) => void;
  let rejectTerminal!: (reason: unknown) => void;
  const terminal = new Promise<AgentAdapterReviewSnapshot>((resolve, reject) => {
    resolveTerminal = resolve;
    rejectTerminal = reject;
  });
  void terminal.catch(() => undefined);
  const matches = (candidate: ReviewCoordinate) =>
    coordinate?.reviewThreadId === candidate.reviewThreadId && coordinate.turnId === candidate.turnId;
  const report = (event: AgentAdapterReviewEvent, publishUpdate = true) => {
    if (terminalQueued) return;
    terminalQueued = event.kind === 'settled';
    publish = publish.then(async () => {
      signal.throwIfAborted();
      const review = agentAdapterReviewSnapshot.parse(await observe(event));
      const terminalStatus =
        event.kind === 'settled' ? (event.status === 'completed' ? 'completed' : 'failed') : undefined;
      if (
        !matches(review) ||
        review.runtimeSessionId !== sessionId ||
        review.status !== (terminalStatus ?? 'running') ||
        review.result?.status !== terminalStatus
      )
        throw new Error('authoritative_native_review_response_invalid');
      signal.throwIfAborted();
      if (publishUpdate) await onUpdate?.(review);
      if (terminalStatus) resolveTerminal(review);
    });
    void publish.catch(rejectTerminal);
  };

  return runCodexAppServerNativeRpc({
    wire,
    threadId: sessionId,
    timeoutMs,
    signal,
    onNotification(message) {
      if (!startRequested || terminalQueued || signal.aborted) return;
      const params = asCodexAppServerRecord(message.params);
      if (typeof params?.threadId !== 'string') return;
      const turn = asCodexAppServerRecord(params.turn);
      const turnId = message.method === 'turn/completed' ? turn?.id : params.turnId;
      if (typeof turnId !== 'string') return;
      const candidate = { reviewThreadId: params.threadId, turnId };
      if (coordinate && !matches(candidate)) return;
      let event: ReviewNotification | undefined;
      if (message.method === 'item/completed') {
        const item = projectItem(params.item, params.completedAtMs);
        if (item) event = { kind: 'item', item };
      } else if (message.method === 'turn/completed') {
        const status = turn?.status;
        event = {
          kind: 'settled',
          status: status === 'completed' || status === 'interrupted' ? status : 'failed',
          hasError: typeof asCodexAppServerRecord(turn?.error)?.message === 'string',
        };
      }
      if (!event) return;
      if (coordinate) report(event);
      else pending.push({ coordinate: candidate, event });
    },
    async run(client) {
      startRequested = true;
      const response = asCodexAppServerRecord(
        await client.request('review/start', {
          threadId: sessionId,
          target: reviewTarget(request.target),
          delivery: request.delivery,
        }),
      );
      const turn = asCodexAppServerRecord(response?.turn);
      const reviewThreadId = response?.reviewThreadId;
      const turnId = turn?.id;
      if (
        typeof reviewThreadId !== 'string' ||
        !reviewThreadId ||
        typeof turnId !== 'string' ||
        !turnId ||
        (request.delivery === 'inline' && reviewThreadId !== sessionId)
      )
        throw new Error('authoritative_native_review_response_invalid');
      coordinate = { reviewThreadId, turnId };
      const early = pending
        .splice(0)
        .filter((candidate) => matches(candidate.coordinate))
        .map(({ event }) => event);
      const earlyTerminal = early.findIndex(({ kind }) => kind === 'settled');
      const earlyItems = early
        .slice(0, earlyTerminal < 0 ? early.length : earlyTerminal)
        .flatMap((event) => (event.kind === 'item' ? [event.item] : []));
      const now = Date.now();
      const initialItems = Array.isArray(turn.items) ? turn.items.flatMap((item) => projectItem(item, now) ?? []) : [];
      report({ kind: 'accepted', ...coordinate, items: [...earlyItems, ...initialItems] });
      if (turn.status === 'completed' || turn.status === 'failed' || turn.status === 'interrupted') {
        report(
          {
            kind: 'settled',
            status: turn.status,
            hasError: typeof asCodexAppServerRecord(turn.error)?.message === 'string',
          },
          false,
        );
      } else if (earlyTerminal >= 0) {
        report(early[earlyTerminal]);
      }
      return terminal;
    },
  });
}
