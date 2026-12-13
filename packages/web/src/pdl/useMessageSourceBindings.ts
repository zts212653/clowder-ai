'use client';
import {
  isValidRichBlock,
  type MatterPage,
  type MatterWriteSnapshot,
  type MessageSearchAnswerView,
  type MessageSearchResponse,
  matterWriteRefSchema,
  messageSearchAnswerRefSchema,
  messageSearchResponseSchema,
  REMEMBER_TARGETS,
  type RememberGroupRow,
  type RichCardBlock,
  type ThreadArtifactDTO,
  workReferenceSchema,
} from '@cat-cafe/shared';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { z } from 'zod';
import { createQuoteContextAttachment } from '@/components/chat-context-reference';
import { workspaceFileSourceFromUrl } from '@/components/content-review/file-source';
import { recoveryPending } from '@/components/managed-job/recovery-projection';
import { isPersonDetail, type PersonDetail } from '@/components/memory/page/people-types';
import { isApprovalItemBatchDecidable } from '@/lib/approval-features';
import { useApprovalHubStore } from '@/stores/approvalHubStore';
import { useChatStore } from '@/stores/chatStore';
import { apiSessionIdentity } from '@/utils/api-session-identity';
import type { ChatData } from './chat-models';
import { guessAndRenderCardType } from './message-cards';
import { request, write } from './owner-api';
import {
  decideProposal,
  type ProposalBinding,
  proposalRecoveryState,
  proposalTarget,
  readProposal,
  recheckProposal,
} from './proposal-models';

const groupSchema = z.object({
  v: z.literal(1),
  groupId: z.string().min(1),
  rows: z
    .array(
      z.object({
        itemId: z.string().min(1),
        target: z.enum(REMEMBER_TARGETS),
        statusCode: z.number().int(),
        proposalId: z.string().optional(),
        messageId: z.string().optional(),
        resultRef: z.string().optional(),
        personId: z.string().optional(),
        status: z.string().optional(),
        error: z.string().optional(),
        matterWriteRef: matterWriteRefSchema.optional(),
      }),
    )
    .min(1)
    .max(4),
});
interface GroupRead {
  rows: {
    row: RememberGroupRow;
    matter?: MatterPage;
    write?: MatterWriteSnapshot | { error: string };
    person?: PersonDetail;
    original?: { block: RichCardBlock; coordinate: { threadId: string; messageId: string; messageRevision: string } };
    error?: string;
  }[];
  error?: string;
}
async function readMemoryGroup(block: RichCardBlock, threadId: string): Promise<GroupRead> {
  const group = groupSchema.parse(block.meta!.memoryGroup);
  const producers: Partial<Record<RememberGroupRow['target'], string>> = {
    profile: 'F231',
    taste: 'F221',
    person: 'F276',
    entity: 'F260',
    event_correction: 'F321',
  };
  const wanted = group.rows.filter(
    (row) => row.statusCode < 400 && !row.error && row.proposalId && producers[row.target],
  );
  const originals: Record<string, NonNullable<GroupRead['rows'][number]['original']>> = {};
  let before: string | undefined;
  while (wanted.some((row) => !originals[row.itemId])) {
    const page = await request<{
      messages: (import('@/stores/chat-types').ChatMessage & { deletedAt?: number; _tombstone?: boolean })[];
      hasMore: boolean;
    }>('/api/messages?' + new URLSearchParams({ threadId, limit: '50', ...(before ? { before } : {}) }));
    for (const row of wanted.filter((row) => !originals[row.itemId]))
      for (const message of page.messages) {
        if (
          (row.messageId && row.messageId !== message.id) ||
          message.deletedAt ||
          message._tombstone ||
          typeof message.timestamp !== 'number'
        )
          continue;
        const original = message.extra?.rich?.blocks
          .filter(isValidRichBlock)
          .find((candidate): candidate is RichCardBlock => {
            if (candidate.kind !== 'card') return false;
            const stamp = candidate.meta?.approval;
            return (
              !!stamp &&
              typeof stamp === 'object' &&
              'producerId' in stamp &&
              stamp.producerId === producers[row.target] &&
              'canonicalProposalId' in stamp &&
              stamp.canonicalProposalId === row.proposalId
            );
          });
        if (original) {
          originals[row.itemId] = {
            block: original,
            coordinate: { threadId, messageId: message.id, messageRevision: String(message.timestamp) },
          };
          break;
        }
      }
    const oldest = page.messages[0],
      next = page.hasMore && oldest ? `${oldest.timestamp}:${oldest.id}` : undefined;
    if (!next || next === before) break;
    before = next;
  }
  return {
    rows: await Promise.all(
      group.rows.map(async (row) => {
        if (row.statusCode >= 400 || row.error) return { row };
        try {
          if (row.target === 'matter' && row.resultRef && row.matterWriteRef) {
            const ref = new URLSearchParams({
              actorKey: row.matterWriteRef.actorKey,
              requestId: row.matterWriteRef.requestId,
            });
            const write = await request<MatterWriteSnapshot>(
              `/api/memory/matters/${encodeURIComponent(row.resultRef)}/write-receipt?${ref}`,
            ).catch((error: Error) => ({ error: error.message }));
            return { row, write };
          }
          if (row.target === 'matter' && row.resultRef) {
            const matter = await request<MatterPage>(
              `/api/memory/matters/${encodeURIComponent(row.resultRef)}?limit=3`,
            );
            if (matter.matter.matterId !== row.resultRef) throw new Error('source_changed');
            return { row, matter };
          }
          if (row.target === 'person_revision' && row.personId && row.resultRef) {
            const person = await request<PersonDetail>(`/api/memory/people/${encodeURIComponent(row.personId)}`);
            if (!isPersonDetail(person) || person.personId !== row.personId) throw new Error('source_changed');
            return { row, person };
          }
          return { row, original: originals[row.itemId] };
        } catch (error) {
          return { row, error: (error as Error).message };
        }
      }),
    ),
  };
}
interface HoldRead {
  taskId?: string;
  recovery?: unknown;
  job?: { state: string; recovery?: unknown };
}
interface Generation {
  messageIds: string[];
  hasAppendedInputs: boolean;
  complete: boolean;
}
interface Source {
  mid: string;
  blockId: string;
  kind: 'evidence' | 'work' | 'generation' | 'memory_group';
  block?: RichCardBlock;
  query: Record<string, string>;
  reference?: unknown;
}

/** Message metadata supplies locators; the original owners supply all displayed evidence and work versions. */
export function useMessageSourceBindings(data: ChatData, needed: boolean | number = false) {
  const session = useSyncExternalStore(
    apiSessionIdentity.subscribe,
    apiSessionIdentity.getSnapshot,
    apiSessionIdentity.getSnapshot,
  );
  const generationReads = useRef<{
    scope: string;
    entries: Map<string, { version: string; result: Promise<Generation> }>;
    messageIds: Set<string>;
  }>();
  type Records = {
    evidence: Record<string, { blockId: string; view: MessageSearchAnswerView & { response: MessageSearchResponse } }>;
    works: Record<string, ThreadArtifactDTO>;
    generations: Record<string, Generation>;
    holds?: Record<string, HoldRead>;
    memoryGroups?: Record<string, GroupRead>;
  };
  const { records, inboxProposals, failure } = useMemo(
    () => ({
      records: { current: { evidence: {}, works: {}, generations: {}, holds: {} } as Records },
      inboxProposals: { current: {} as Record<string, ProposalBinding> },
      failure: { current: null as unknown },
    }),
    [session.generation, data.threadId],
  );
  const [groupRevision, refreshGroup] = useState(0);
  const [holdBusy, setHoldBusy] = useState<Record<string, boolean>>({});
  const [holdRevision, recheckHold] = useState(0);
  const holdIds = JSON.stringify([
    ...new Set(
      data.messages.flatMap((m) =>
        m.source?.connector === 'hold-ball' && typeof m.source.meta?.taskId === 'string' ? [m.source.meta.taskId] : [],
      ),
    ),
  ]);

  const [revision, changed] = useState(0);
  const sources = data.messages.flatMap((message) => [
    ...guessAndRenderCardType(message, data.threadId).flatMap<Source>((card) =>
      card.type === 'evidence'
        ? [
            {
              mid: card.mid,
              blockId: card.blockId,
              kind: 'evidence' as const,
              query: { messageId: card.mid, blockId: card.blockId },
            },
          ]
        : card.type === 'work'
          ? [
              {
                mid: card.mid,
                blockId: card.blockId,
                kind: 'work' as const,
                query: { threadId: data.threadId },
                reference: card.block.meta!.reference,
              },
            ]
          : [],
    ),
    ...(message.extra?.rich?.blocks ?? []).flatMap<Source>((block) => {
      if (block.kind === 'card' && block.meta?.kind === 'memory_group')
        return [{ mid: message.id, blockId: block.id, kind: 'memory_group', query: {}, block }];
      if (block.kind === 'file') {
        const source = workspaceFileSourceFromUrl(block.url);
        if (source && /\.mp4$/i.test(source.path))
          return [
            {
              mid: message.id,
              blockId: block.id,
              kind: 'work' as const,
              query: { threadId: data.threadId, worktreeId: source.worktreeId, path: source.path },
            },
          ];
      }
      return [];
    }),
  ]);
  const generationVersions = new Map<string, string>();
  const inputVersion = JSON.stringify(data.messages.map((message) => [message.id, message.deliveredAt]));
  for (const message of data.messages) {
    const lifecycle = message.lifecycle;
    if (lifecycle?.kind !== 'response') continue;
    sources.push({ mid: message.id, blockId: '', kind: 'generation', query: {} });
    // Reaching the end of a scan does not make a live response final. New inputs can still arrive.
    generationVersions.set(
      message.id,
      JSON.stringify([lifecycle, lifecycle.status === 'processing' ? inputVersion : null]),
    );
  }
  const identity = JSON.stringify([sources, data.messages.map((m) => [m.id, m.lifecycle]), inputVersion]);
  const sourceScope = useRef<AbortController>();
  useEffect(() => {
    if (!needed) return;
    const controller = new AbortController();
    sourceScope.current = controller;
    return () => controller.abort();
  }, [needed, data.threadId, session.generation]);
  useEffect(() => {
    if (!needed || !sourceScope.current) return;
    const signal = sourceScope.current.signal;
    let active = true;
    const scope = JSON.stringify([session.generation, data.threadId, needed]);
    const messageIds = new Set(data.messages.map((message) => message.id));
    const previous = generationReads.current;
    const sameScope = previous?.scope === scope && [...previous.messageIds].every((id) => messageIds.has(id));
    const reads = sameScope ? previous.entries : new Map<string, { version: string; result: Promise<Generation> }>();
    generationReads.current = { scope, entries: reads, messageIds };
    const clearSources = !sameScope && Object.keys(records.current.generations).length > 0;
    records.current = {
      ...records.current,
      evidence: {},
      works: {},
      generations: sameScope
        ? Object.fromEntries(Object.entries(records.current.generations).filter(([mid]) => generationVersions.has(mid)))
        : {},
    };
    failure.current = null;
    if (clearSources) changed((n) => n + 1);
    const readSource = async (source: (typeof sources)[number]) => {
      if (source.kind === 'memory_group') {
        let value: GroupRead;
        try {
          value = await readMemoryGroup(source.block!, data.threadId);
        } catch (error) {
          value = { rows: [], error: (error as Error).message };
        }
        if (active)
          records.current = {
            ...records.current,
            memoryGroups: { ...records.current.memoryGroups, [source.mid + ':' + source.blockId]: value },
          };
        return;
      }
      if (source.kind === 'generation') {
        const version = generationVersions.get(source.mid)!;
        let entry = reads.get(source.mid);
        if (entry?.version !== version) {
          const result = request<Generation>(
            '/api/threads/' +
              encodeURIComponent(data.threadId) +
              '/messages/' +
              encodeURIComponent(source.mid) +
              '/generation-messages',
            { signal },
          ).catch((error) => {
            if (reads.get(source.mid)?.result === result) reads.delete(source.mid);
            throw error;
          });
          entry = { version, result };
          reads.set(source.mid, entry);
        }
        // An effect invalidated by unrelated activity and its replacement share the same read.
        const result = await entry.result;
        if (active)
          records.current = {
            ...records.current,
            generations: { ...records.current.generations!, [source.mid]: result },
          };
        return;
      }
      if (source.kind === 'evidence') {
        const result = await request<MessageSearchAnswerView>(
          '/api/evidence/answer?' + new URLSearchParams(source.query),
          { signal },
        );
        if (active && result.status === 'available')
          records.current = {
            ...records.current,
            evidence: {
              ...records.current.evidence!,
              [source.mid]: {
                blockId: source.blockId,
                view: {
                  ...result,
                  response: messageSearchResponseSchema.parse(result.response),
                  publicationRef: messageSearchAnswerRefSchema.parse(result.publicationRef),
                },
              },
            },
          };
      } else {
        const reference = source.reference === undefined ? null : workReferenceSchema.parse(source.reference);
        const query = reference
          ? { ...source.query, contentRef: reference.contentRef, ownerRevision: String(reference.ownerRevision) }
          : source.query;
        const result = await request<{ artifact: ThreadArtifactDTO | null }>(
          '/api/works/resolve-file?' + new URLSearchParams(query),
          { signal },
        );
        if (active && result.artifact)
          records.current = {
            ...records.current,
            works: { ...records.current.works!, [source.mid + ':' + source.blockId]: result.artifact },
          };
      }
    };
    const pending = sources.values();
    const readSources = () => {
      void Promise.all(
        Array.from({ length: Math.min(4, sources.length) }, async () => {
          while (active && !signal.aborted) {
            const next = pending.next();
            if (next.done) return;
            await readSource(next.value);
          }
        }),
      ).then(
        () => {
          if (active) changed((n) => n + 1);
        },
        (error) => {
          if (active) {
            records.current = { ...records.current, evidence: {}, works: {} };
            failure.current = error;
            changed((n) => n + 1);
          }
        },
      );
    };
    const frame = sources.length > 4 ? requestAnimationFrame(readSources) : undefined;
    if (frame === undefined) readSources();
    return () => {
      active = false;
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [needed, identity, groupRevision, data.threadId, session.generation]);
  useEffect(() => {
    if (!needed) return;
    const ids = JSON.parse(holdIds) as string[];
    if (!ids.length) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      clearTimeout(timer);
      if (document.hidden) return;
      // Each hold is read on its own: a task the server no longer has (404) is only missing, the others still show.
      const values = (
        await Promise.allSettled(
          ids.map(
            async (id) =>
              [
                id,
                await request<HoldRead>(`/api/callbacks/hold-ball/${encodeURIComponent(id)}/status`, {
                  signal: abort.signal,
                }),
              ] as const,
          ),
        )
      ).flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
      if (abort.signal.aborted) return;
      records.current = { ...records.current, holds: Object.fromEntries(values) };
      changed((n) => n + 1);
      if (
        values.some(
          ([, value]) =>
            recoveryPending(value.recovery) ||
            recoveryPending(value.job?.recovery) ||
            (value.job && ['queued', 'running', 'cancelling'].includes(value.job.state)),
        )
      )
        timer = setTimeout(poll, 2000);
    };
    const poll = () => {
      void read().catch(() => {
        if (!abort.signal.aborted) {
          records.current = { ...records.current, holds: {} };
          changed((n) => n + 1);
        }
      });
    };
    poll();
    document.addEventListener('visibilitychange', poll);
    return () => {
      abort.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [needed, holdIds, holdRevision, records]);
  const rawData = useMemo<{
    records: typeof records.current;
    error: unknown;
    holdBusy?: Record<string, boolean>;
    inboxRecoveries?: Record<string, ProposalBinding['recovery']>;
  }>(
    () => ({
      records: records.current,
      error: failure.current,
      holdBusy,
      inboxRecoveries: Object.fromEntries(
        Object.entries(inboxProposals.current).map(([id, binding]) => [id, proposalRecoveryState(binding.target)]),
      ),
    }),
    [records.current, failure.current, holdBusy, revision],
  );
  return {
    data: rawData,
    action: async (name: string, args: Record<string, string>) => {
      if (name === 'memoryGroupRefresh') {
        refreshGroup((n) => n + 1);
        return true;
      }
      if (name === 'memoryGroupChange') {
        const original = records.current.memoryGroups?.[args.key]?.rows.find(
          (row) => row.row.itemId === args.itemId,
        )?.original;
        if (!original || data.readonly || data.contexts.length >= 12) throw new Error(args.blocked);
        const state = useChatStore.getState(),
          queued = state.pendingChatInsert;
        if (queued && queued.threadId !== original.coordinate.threadId) throw new Error(args.blocked);
        state.setPendingChatInsert({
          ...queued,
          threadId: original.coordinate.threadId,
          text: [queued?.text, args.prompt].filter(Boolean).join('\n'),
          contextAttachments: [
            ...(queued?.contextAttachments ?? []),
            createQuoteContextAttachment(original.block.title, {
              kind: 'message',
              threadId: original.coordinate.threadId,
              messageId: original.coordinate.messageId,
            }),
          ],
        });
        return original.coordinate;
      }
      if (name === 'holdRecoveryRecheck') {
        setHoldBusy((s) => ({ ...s, [args.taskId]: true }));
        try {
          await write(`/api/callbacks/hold-ball/${encodeURIComponent(args.taskId)}/recheck`, {});
          recheckHold((n) => n + 1);
          return true;
        } finally {
          setHoldBusy((s) => ({ ...s, [args.taskId]: false }));
        }
      }
      if (name === 'inboxReadback') {
        const binding = inboxProposals.current[args.id];
        if (!binding || binding.owner !== apiSessionIdentity.getSnapshot().ownerUserId)
          throw new Error('proposalRecovery.blocked');
        await recheckProposal(binding);
        return true;
      }
      const review = name === 'inboxReviewDecision';
      if (name !== 'inboxDecide' && !review) return false;
      await useApprovalHubStore.getState().ensurePending(args.owner);
      const store = useApprovalHubStore.getState(),
        owner = apiSessionIdentity.getSnapshot().ownerUserId;
      // A refused or backoff-gated pending read returns at once and keeps cached cards. They are not a
      // canonical basis for a write, and another owner's card is not ours to decide.
      if (
        !store.pendingReadAvailable ||
        store.isLoading ||
        store.pendingOwnerUserId !== args.owner ||
        (owner !== null && owner !== args.owner)
      )
        throw new Error('proposalRecovery.blocked');
      const item = store.items.find(
        (item) => item.proposalId === args.id && (!review || item.sourceFeatureId === 'F231'),
      );
      if (
        !item ||
        item.ownerUserId !== args.owner ||
        (args.res !== 'accept' && args.res !== 'reject') ||
        (review ? data.readonly || item.resolution !== 'open' : !isApprovalItemBatchDecidable(item))
      )
        throw new Error('请重新读取提议');
      if (item.sourceFeatureId === 'F128' || review) {
        if (item.navigation.state !== 'anchored' || item.ownerUserId !== apiSessionIdentity.getSnapshot().ownerUserId)
          throw new Error('proposalRecovery.blocked');
        const ref = item.navigation.approvalCardRef;
        const block: unknown = review ? JSON.parse(args.block) : null;
        const target = review
          ? isValidRichBlock(block) && block.kind === 'card' && proposalTarget(block, ref.threadId, ref.messageId)
          : { feature: 'F128' as const, id: item.proposalId, threadId: ref.threadId, mid: ref.messageId, blockId: '' };
        if (!target || target.feature !== item.sourceFeatureId || target.id !== item.proposalId)
          throw new Error('提议来源不可用');
        const binding: ProposalBinding = {
          target,
          owner: item.ownerUserId,
          current: true,
          record: await readProposal(target, undefined, true),
          refresh: async () => {
            binding.record = await readProposal(target, undefined, true);
            changed((n) => n + 1);
          },
          notify: () => changed((n) => n + 1),
        };
        inboxProposals.current[item.proposalId] = binding;
        await decideProposal(binding, args.res === 'accept' ? 'approve' : 'reject');
        return true;
      }
      if (args.res === 'accept')
        await store.approveProposal(
          args.id,
          typeof item.detail.decisionDigest === 'string' ? item.detail.decisionDigest : undefined,
        );
      else await store.rejectProposal(args.id);
      const attempt = useApprovalHubStore.getState().decisionAttempts[args.id]?.state;
      if (attempt?.phase !== 'response_received' || !attempt.ok)
        throw new Error(useApprovalHubStore.getState().error ?? '请重新读取提议');
      return true;
    },
  };
}
