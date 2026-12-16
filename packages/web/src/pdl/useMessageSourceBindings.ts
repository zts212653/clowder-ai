'use client';
import {
  type MessageSearchAnswerView,
  type MessageSearchResponse,
  messageSearchAnswerRefSchema,
  messageSearchResponseSchema,
  type ThreadArtifactDTO,
  workReferenceSchema,
} from '@cat-cafe/shared';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { workspaceFileSourceFromUrl } from '@/components/content-review/file-source';
import { recoveryPending } from '@/components/managed-job/recovery-projection';
import { isApprovalItemBatchDecidable } from '@/lib/approval-features';
import { useApprovalHubStore } from '@/stores/approvalHubStore';
import { apiSessionIdentity } from '@/utils/api-session-identity';
import type { ChatData } from './chat-models';
import { guessAndRenderCardType } from './message-cards';
import { request, write } from './owner-api';
import {
  decideProposal,
  type ProposalBinding,
  proposalRecoveryState,
  readProposal,
  recheckProposal,
} from './proposal-models';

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
  kind: 'evidence' | 'work' | 'generation';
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
  };
  const { records, inboxProposals, failure } = useMemo(
    () => ({
      records: { current: { evidence: {}, works: {}, generations: {}, holds: {} } as Records },
      inboxProposals: { current: {} as Record<string, ProposalBinding> },
      failure: { current: null as unknown },
    }),
    [session.generation, data.threadId],
  );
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
  }, [needed, identity, data.threadId, session.generation]);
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
      if (name !== 'inboxDecide') return false;
      await useApprovalHubStore.getState().ensurePending(args.owner);
      const store = useApprovalHubStore.getState(),
        item = store.items.find((item) => item.proposalId === args.id);
      if (!item || item.ownerUserId !== args.owner || !isApprovalItemBatchDecidable(item))
        throw new Error('请重新读取提议');
      if (item.sourceFeatureId === 'F128') {
        if (item.navigation.state !== 'anchored' || item.ownerUserId !== apiSessionIdentity.getSnapshot().ownerUserId)
          throw new Error('proposalRecovery.blocked');
        const ref = item.navigation.approvalCardRef;
        const target = {
          feature: 'F128' as const,
          id: item.proposalId,
          threadId: ref.threadId,
          mid: ref.messageId,
          blockId: '',
        };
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
