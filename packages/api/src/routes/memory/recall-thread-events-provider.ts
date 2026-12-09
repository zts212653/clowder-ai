import { cueRecallThreadEventsResponseSchema } from '@clowder-ai/plugin-memory-contract/cue';
import { tasteMemoryCorrectionTargetSchema } from '@clowder-ai/plugin-memory-contract/taste';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { IThreadStore } from '../../domains/cats/services/stores/ports/ThreadStore.js';
import { callMemoryOwner, type MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveSessionUserId } from '../../utils/request-identity.js';
import { classifyMemoryInvocationAccess, type MemoryInvocationReaders } from '../memory-invocation-access.js';
import type { RecallCandidateView } from '../recall-candidate-view.js';
import type { RecallCueCoordinate, RecallSourceView } from '../recall-cue-view.js';
import { withRecallMetricsSignal } from '../recall-metrics-request.js';

export interface RecallThreadEventsProvider extends Required<MemoryInvocationReaders> {
  ownerUserId: string;
  provider: Pick<MemoryPluginHost, 'attempt'>;
}

const isPrivateSource = (kind: RecallSourceView['kind'], anchor: string) =>
  kind === 'taste'
    ? tasteMemoryCorrectionTargetSchema.shape.sourceAnchor.safeParse(anchor).success
    : kind === 'person_entity' && anchor.startsWith('person-memory:');

function hasProjectedSource(
  view: RecallSourceView,
): view is RecallSourceView & { invocationId: string; cueId: string } {
  const { invocationId, cueId, sourceRevision, anchor, title, memoryHref, sourceUnavailableReason } = view;
  const hasMetadata =
    title ||
    memoryHref ||
    sourceUnavailableReason === 'source_corrected' ||
    sourceUnavailableReason === 'source_forgotten';
  return Boolean(invocationId && cueId && sourceRevision && hasMetadata && isPrivateSource(view.kind, anchor));
}

export function createRecallThreadSourceProjection(
  opts: RecallThreadEventsProvider,
  request: FastifyRequest,
  reply: FastifyReply,
  threadStore: Pick<IThreadStore, 'get'>,
  scope: { userId: string; threadId: string; threadOwner: string; limit: number },
) {
  const { userId, threadId, threadOwner, limit } = scope;
  const privateOwner =
    userId === opts.ownerUserId && resolveSessionUserId(request) === userId && threadOwner === userId;
  const bindings = new Map<string, ReturnType<typeof classifyMemoryInvocationAccess>>();
  const access = (invocationId: string) => {
    let binding = bindings.get(invocationId);
    if (!binding) {
      binding = classifyMemoryInvocationAccess(opts, userId, threadId, invocationId);
      bindings.set(invocationId, binding);
    }
    return binding;
  };
  let pending: Promise<RecallSourceView[]> | undefined;
  const load = () =>
    (pending ??= withRecallMetricsSignal(request, reply, async (signal) => {
      const result = await callMemoryOwner(
        opts.provider,
        { operation: 'cue.recall_thread_events', input: { threadId, limit } },
        cueRecallThreadEventsResponseSchema,
        userId,
        { threadId, privateOwnerAccess: true, signal, assertCurrent: request.assertSessionCurrent },
      );
      if ('status' in result) return [];
      const current = await threadStore.get(threadId);
      request.assertSessionCurrent?.();
      signal.throwIfAborted();
      if (!current || current.deletedAt || current.createdBy !== userId) return [];
      return result.sourceViews.filter((view) => isPrivateSource(view.kind, view.anchor));
    }).catch(() => []));

  return {
    async read(cue: RecallCueCoordinate & { presented?: number }): Promise<RecallCandidateView | undefined> {
      const kind = cue.resolver_family;
      if (!isPrivateSource(kind, cue.source_anchor)) return undefined;
      const unavailable: RecallCandidateView = { kind, href: null, titleStatus: 'unavailable' };
      const binding = await access(cue.invocation_id);
      if (binding.status !== 200)
        return binding.unverified ? undefined : { ...unavailable, sourceUnavailableReason: 'scope_revoked' };
      if (!privateOwner || cue.presented !== 1) return undefined;
      const matches = (await load()).filter(
        (view) =>
          view.kind === kind &&
          view.invocationId === cue.invocation_id &&
          view.cueId === cue.cue_id &&
          view.anchor === cue.source_anchor &&
          view.sourceRevision === cue.source_revision,
      );
      return matches.length === 1 ? matches[0] : unavailable;
    },
    async additionalViews(existing: RecallSourceView[], invocationIds: string[]) {
      if (!privateOwner) return;
      const occupied = existing.filter((view) => view.cueId);
      const seen = new Set(invocationIds);
      const candidates = (await load()).filter(hasProjectedSource);
      for (const view of candidates) {
        if (occupied.length >= 200) break;
        const invocationId = view.invocationId;
        const withinInvocationLimit = seen.has(invocationId) || seen.size < 100;
        const alreadyProjected = occupied.some(
          (entry) => entry.invocationId === invocationId && entry.cueId === view.cueId,
        );
        if (!withinInvocationLimit || alreadyProjected) continue;
        if ((await access(invocationId)).status !== 200) continue;
        request.assertSessionCurrent?.();
        occupied.push(view);
        existing.push(view);
        seen.add(invocationId);
      }
      invocationIds.splice(0, invocationIds.length, ...seen);
    },
  };
}
