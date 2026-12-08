import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createCatId } from '@cat-cafe/shared';
import { memoryRecallLifecycleRequest, memoryRecallTrajectoryRequest } from '@clowder-ai/plugin-memory-contract/recall';
import { messageNavigationReadSchema, messagePassageCandidateSchema } from '@clowder-ai/plugin-memory-contract/search';
import { z } from 'zod';
import { getRichBlockBuffer } from '../../../cats/services/agents/invocation/RichBlockBuffer.js';
import {
  type ConversationSourceActor,
  type ConversationSourceReaders,
  canReadConversationSourceThread,
  readConversationSourceMessage,
} from '../../../cats/services/session/source/conversation-source-access.js';
import {
  admitInvocationThread,
  admitOwnedInvocation,
  type InvocationAdmission,
  type InvocationOwnership,
  type InvocationReaders,
} from '../../../cats/services/stores/invocation-ownership.js';
import { messageContentRevision } from '../../../cats/services/stores/message-content-projection.js';
import { messageFrom } from '../../../cats/services/stores/message-from.js';
import { DEFAULT_THREAD_ID } from '../../../cats/services/stores/ports/ThreadStore.js';
import { GitMessageDecisionIndex } from '../../../memory/message-decision-index.js';
import { decisionSourceKey } from '../../../memory/message-decision-ledger.js';
import { MessageSearchAccessError, MessageSearchAuthority } from '../../../memory/message-search-authority.js';
import { projectCanonicalSearchMessage } from '../../../memory/message-search-projection.js';
import { projectMessageSourceBody } from '../../../memory/message-source-context.js';
import { currentPluginCallContext, type PluginCallContext } from '../../carrier/plugin-call-context.js';
import {
  type SignalMessageStore,
  ThreadTrajectoryDecisionSignals,
} from './trajectories/thread-trajectory-decision-signals.js';

const sourceRef = z.string().min(1).max(200);
const cueAdmission = z.object({ threadId: sourceRef, invocationId: z.string().min(1).max(500) }).strict();
const searchAdmission = z.object({ threadId: sourceRef.optional() }).strict();
const trajectoryInvocation = z.object({ threadId: sourceRef, invocationId: z.string().min(1) }).strict();
const candidateProjection = z
  .object({
    query: z.string().min(1).max(2000),
    candidates: messagePassageCandidateSchema.array().max(8),
  })
  .strict();
const decisionLookup = z
  .object({
    coordinates: z.array(z.object({ threadId: sourceRef, messageId: sourceRef }).strict()).max(32),
  })
  .strict();

/** Canonical source access for the admitted memory worker, bound to the active request. */
export function createMemorySourceHost(
  options: ConversationSourceReaders & {
    pluginInstanceId: string;
    assertActivation(): void;
    onMatterChanged?(ownerUserId: string): void;
    messageStore: ConversationSourceReaders['messageStore'] & Partial<SignalMessageStore>;
    invocationReaders?: InvocationReaders;
    readWorkPreparationScope?(caller: PluginCallContext): Promise<{
      sourceMessageId: string;
      contextEpoch: number;
      projectPath?: string;
    } | null>;
    resolveInvocationOwner?(ownerUserId: string, invocationId: string): Promise<InvocationOwnership>;
  },
) {
  const { resolveInvocationOwner } = options;
  const authority = new MessageSearchAuthority(options);
  const decisionIndex = new GitMessageDecisionIndex();
  const readDecisionMessages = options.messageStore.getByThread?.bind(options.messageStore);
  async function withinCall<T>(work: (actor: ConversationSourceActor, caller: PluginCallContext) => Promise<T>) {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    if (!caller) throw new Error('memory_source_access_denied');
    await caller.assertCurrent();
    const value = await work(
      {
        userId: caller.userId,
        viewer: caller.catId === 'user' ? { type: 'user' } : { type: 'cat', catId: createCatId(caller.catId) },
        publicReply: caller.publicReply,
        signal: caller.memorySearch?.signal ?? caller.memoryCueTools?.signal ?? caller.memoryCueInvocation?.signal,
      },
      caller,
    );
    await caller.assertCurrent();
    options.assertActivation();
    return value;
  }

  async function ownsSharedDefaultTrajectory(userId: string, threadId: string, invocationId: string) {
    if (threadId !== DEFAULT_THREAD_ID) return false;
    const owner = await resolveInvocationOwner?.(userId, invocationId);
    return owner?.kind === 'owned' && owner.threadId === threadId;
  }

  async function workPreparationScope(viewer: ConversationSourceActor['viewer'], caller: PluginCallContext) {
    if (
      viewer.type !== 'cat' ||
      (!caller.nativeAction && !caller.memoryCueTools) ||
      caller.ownerAuthProvenance !== 'strict'
    )
      return null;
    return (await options.readWorkPreparationScope?.(caller)) ?? null;
  }

  return {
    async caller() {
      return withinCall(async ({ userId, viewer, publicReply }, caller) => ({
        userId,
        viewer,
        publicReply,
        privateOwnerAccess: caller.memoryPrivateOwnerAccess === true,
        threadId: caller.threadId,
        invocationId: caller.invocationId,
        triggerMessageId:
          caller.originTriggerMessageId ?? (caller.memoryCueTools ? caller.a2aTriggerMessageId : undefined),
      }));
    },
    async assertCurrent() {
      await withinCall(async () => undefined);
    },
    async admitRecallLifecycle(value: unknown) {
      const request = memoryRecallLifecycleRequest.parse(value);
      return withinCall(async ({ userId, viewer }, caller) => {
        if (viewer.type !== 'user' || !isDeepStrictEqual(caller.memoryRecallLifecycle, request)) {
          throw new Error('Recall lifecycle source access denied');
        }
        const threads = await options.threadStore.list(userId);
        return { threadIds: threads.map((thread) => thread.id) };
      });
    },
    async admitRecallTrajectory(value: unknown) {
      const request = memoryRecallTrajectoryRequest.parse(value);
      return withinCall(async ({ userId, viewer }, caller) => {
        if (viewer.type !== 'user' || !isDeepStrictEqual(caller.memoryRecallTrajectory, request)) {
          throw new Error('Recall trajectory source access denied');
        }
        const threads = (await options.threadStore.list(userId)).filter((thread) => !thread.deletedAt);
        return {
          threadIds: threads.map((thread) => thread.id).filter((id) => id !== DEFAULT_THREAD_ID),
          ...(resolveInvocationOwner && threads.some((thread) => thread.id === DEFAULT_THREAD_ID)
            ? { allowSharedDefault: true }
            : {}),
        };
      });
    },
    async isOwnedRecallTrajectoryInvocation(value: unknown) {
      const { threadId, invocationId } = trajectoryInvocation.parse(value);
      return withinCall(async (actor, caller) => {
        if (actor.viewer.type !== 'user' || !caller.memoryRecallTrajectory) {
          throw new Error('Recall trajectory source access denied');
        }
        return (
          (await canReadConversationSourceThread(options, actor, threadId)) &&
          (await ownsSharedDefaultTrajectory(actor.userId, threadId, invocationId))
        );
      });
    },
    async readRecallTrajectoryDecisionFacts(value: unknown) {
      const { threadId, invocationId } = trajectoryInvocation.parse(value);
      return withinCall(async (actor, caller) => {
        if (
          actor.viewer.type !== 'user' ||
          caller.memoryRecallTrajectory?.operation !== 'recall.trajectories.verify_pending'
        ) {
          throw new Error('Recall trajectory source access denied');
        }
        if (!readDecisionMessages || !(await canReadConversationSourceThread(options, actor, threadId))) return null;
        const sharedDefault = threadId === DEFAULT_THREAD_ID;
        if (sharedDefault && !(await ownsSharedDefaultTrajectory(actor.userId, threadId, invocationId))) return null;
        const signals = new ThreadTrajectoryDecisionSignals(
          { getByThread: readDecisionMessages },
          sharedDefault ? actor.userId : undefined,
        );
        const [cvoAccepted, reviewerApproved] = await Promise.all([
          signals.isCvoAcceptedForThread(threadId),
          signals.isReviewerApprovedForThread(threadId),
        ]);
        return { cvoAccepted, reviewerApproved };
      });
    },
    async publishMatterChange() {
      await withinCall(async ({ userId }) => options.onMatterChanged?.(userId));
    },
    ...(resolveInvocationOwner
      ? {
          async resolveRecallInvocation(input: unknown) {
            const { invocationId } = z.object({ invocationId: sourceRef }).strict().parse(input);
            return withinCall((actor) => resolveInvocationOwner(actor.userId, invocationId));
          },
          async isRecallThreadOwned(input: unknown) {
            const { threadId } = z.object({ threadId: sourceRef }).strict().parse(input);
            return withinCall(async (actor) => (await options.threadStore.get(threadId))?.createdBy === actor.userId);
          },
        }
      : {}),
    async currentWorkPreparationScope() {
      return withinCall(({ viewer }, caller) => workPreparationScope(viewer, caller));
    },
    async hasAuthoredHtmlWidget() {
      return withinCall(async ({ viewer }, caller) => {
        if (viewer.type !== 'cat' || !caller.nativeAction || caller.ownerAuthProvenance !== 'strict') return false;
        return getRichBlockBuffer().hasKind(caller.threadId, viewer.catId, caller.invocationId, 'html_widget');
      });
    },
    async readMessageNavigationSource(input: unknown) {
      const { contentRevision, ...coordinate } = messageNavigationReadSchema.parse(input);
      return withinCall(async (actor, caller) => {
        const scope = await workPreparationScope(actor.viewer, caller);
        if (!scope) return null;
        const source = { threadId: caller.threadId, messageId: scope.sourceMessageId };
        if (coordinate.threadId === source.threadId && coordinate.messageId === source.messageId) return null;
        const principal = { ...actor, source, publicReply: true };
        const query = { query: 'navigation', threadId: coordinate.threadId };
        const current = await workPreparationScope(actor.viewer, caller);
        if (
          !current ||
          current.sourceMessageId !== scope.sourceMessageId ||
          current.contextEpoch !== scope.contextEpoch ||
          current.projectPath !== scope.projectPath
        )
          return null;
        try {
          await authority.requireSource(query, principal);
          await authority.readableThreads(query, principal);
        } catch (error) {
          if (error instanceof MessageSearchAccessError) return null;
          throw error;
        }
        const canonical = await authority.readableMessage(coordinate, principal);
        if (!canonical || !Number.isFinite(canonical.timestamp)) return null;
        const message = projectMessageSourceBody(canonical);
        return {
          status: 'available' as const,
          target: { ...coordinate, contentRevision: message.contentRevision },
          updated: contentRevision !== message.contentRevision,
          message,
          following: [],
        };
      });
    },
    async admitCueInvocation(input: unknown) {
      const { threadId, invocationId } = cueAdmission.parse(input);
      return withinCall<InvocationAdmission>(async ({ userId }) => {
        const denied = await admitInvocationThread(options.threadStore, userId, threadId);
        return denied ?? admitOwnedInvocation(options.invocationReaders ?? {}, userId, threadId, invocationId);
      });
    },
    async canReadThread(threadId: string) {
      const ref = sourceRef.parse(threadId);
      return withinCall((actor) => canReadConversationSourceThread(options, actor, ref));
    },
    async readMessage(threadId: string, messageId: string) {
      const coordinate = { threadId: sourceRef.parse(threadId), messageId: sourceRef.parse(messageId) };
      return withinCall(async (actor) => {
        const message = await readConversationSourceMessage(options, actor, coordinate);
        if (!message) return null;
        const { content, contentBlocks, timestamp } = message;
        const richBlocks = message.extra?.rich?.blocks;
        const author = messageFrom(message);
        const rawRevision = createHash('sha256')
          .update(JSON.stringify([content, contentBlocks, richBlocks, author]))
          .digest('hex');
        return {
          ...coordinate,
          author,
          timestamp,
          content,
          contentBlocks: contentBlocks?.map((block) =>
            block.type === 'text' || (block.type === 'context_attachment' && block.attachment.kind === 'quote')
              ? block
              : { type: 'other' as const },
          ),
          sourceRevision: `sha256:${rawRevision}`,
          contentRevision: messageContentRevision({ content, contentBlocks, richBlocks }),
        };
      });
    },
    async admitMessageSearch(input: unknown) {
      const { threadId } = searchAdmission.parse(input);
      return withinCall(async (actor, caller) => {
        const source = caller.originTriggerMessageId
          ? { threadId: caller.threadId, messageId: caller.originTriggerMessageId }
          : undefined;
        const principal = { ...actor, source };
        const query = { query: 'message discovery', threadId };
        await authority.requireSource(query, principal, { signal: actor.signal });
        const threads = await authority.readableThreads(query, principal, { signal: actor.signal });
        return { threadIds: [...threads.keys()], ...(source ? { excludedSource: source } : {}) };
      });
    },
    async projectMessageSearchCandidates(input: unknown) {
      const { query, candidates } = candidateProjection.parse(input);
      return withinCall(async (actor, caller) => {
        const source = caller.originTriggerMessageId
          ? { threadId: caller.threadId, messageId: caller.originTriggerMessageId }
          : undefined;
        const principal = { ...actor, source };
        await authority.requireSource({ query }, principal, { signal: actor.signal });
        const threads = await authority.readableThreads({ query }, principal, { signal: actor.signal });
        return Promise.all(
          candidates.map(async ({ suppressThreadTitle, ...candidate }) => {
            if (candidate.messageId === source?.messageId && candidate.threadId === source.threadId) return null;
            const thread = threads.get(candidate.threadId);
            if (!thread) return null;
            const message = await authority.readableMessage(candidate, principal);
            if (!message || !Number.isFinite(message.timestamp)) return null;
            return projectCanonicalSearchMessage(
              message,
              thread,
              { current: true, suppressThreadTitle: suppressThreadTitle === true },
              candidate,
              query,
            );
          }),
        );
      });
    },
    async lookupMessageSearchDecisions(input: unknown) {
      const { coordinates } = decisionLookup.parse(input);
      return withinCall(async (actor, caller) => {
        const source = caller.originTriggerMessageId
          ? { threadId: caller.threadId, messageId: caller.originTriggerMessageId }
          : undefined;
        const principal = { ...actor, source };
        const query = { query: 'decision sources' };
        await authority.requireSource(query, principal, { signal: actor.signal });
        const threads = await authority.readableThreads(query, principal, { signal: actor.signal });
        const allowed = await Promise.all(
          coordinates.map(async (coordinate) =>
            threads.has(coordinate.threadId) && (await authority.readableMessage(coordinate, principal))
              ? coordinate
              : null,
          ),
        );
        const read = await decisionIndex.lookup(
          allowed.filter((coordinate) => coordinate !== null),
          { signal: actor.signal },
        );
        return {
          status: read.status,
          ...(read.revision ? { revision: read.revision } : {}),
          facts: allowed.map((coordinate) =>
            coordinate ? (read.facts.get(decisionSourceKey(coordinate)) ?? null) : null,
          ),
        };
      });
    },
    async currentTrigger() {
      return withinCall(async (actor, caller) => {
        if (!caller.originTriggerMessageId) return { status: 'ordinary' as const };
        const source = await options.messageStore.getById(caller.originTriggerMessageId);
        if (source?.visibility !== 'whisper') return { status: 'ordinary' as const };
        const coordinate = { threadId: source.threadId, messageId: source.id };
        if (!(await readConversationSourceMessage(options, actor, coordinate)))
          return { status: 'unavailable' as const };
        return { status: 'scoped' as const, ...coordinate };
      });
    },
  };
}
