import { type CloudBindingRefusal, catRegistry } from '@cat-cafe/shared';
import {
  type CloudConversationProvider,
  cloudConversationProviderOf,
  resolveCloudConversationCat,
} from '../domains/cats/services/cloud-bridge/cloud-conversation-identity.js';
import { pluginPrTitleReader } from './plugin/pr-artifact-title-reader.js';
/**
 * Thread API Routes
 * POST   /api/threads     - 创建对话
 * GET    /api/threads      - 列出用户的对话
 * GET    /api/threads/:id  - 获取对话详情
 * PATCH  /api/threads/:id  - 更新标题
 * DELETE /api/threads/:id  - 删除对话
 */

import type { CatId, GlobalArtifactDTO, GlobalArtifactsResponse, ThreadArtifactDTO } from '@cat-cafe/shared';
import { catIdSchema, projectThreadWorks } from '@cat-cafe/shared';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { InvocationQueue } from '../domains/cats/services/agents/invocation/InvocationQueue.js';
import type { InvocationTracker } from '../domains/cats/services/agents/invocation/InvocationTracker.js';
import type { QueueProcessor } from '../domains/cats/services/agents/invocation/QueueProcessor.js';
import type { TaskProgressStore } from '../domains/cats/services/agents/invocation/TaskProgressStore.js';
import { readGlobalWorksPage, WorksPageError } from '../domains/cats/services/agents/routing/global-works-page.js';
import {
  type PrTitleReader,
  readArtifactPrTitles,
} from '../domains/cats/services/agents/routing/thread-artifact-pr-titles.js';
import { observeThreadArtifactRead } from '../domains/cats/services/agents/routing/thread-artifact-read-diagnostics.js';
import {
  aggregateProjectedThreadArtifacts,
  collectThreadMessageArtifacts,
} from '../domains/cats/services/agents/routing/thread-artifacts-aggregator.js';
import { threadWorksPrs } from '../domains/cats/services/agents/routing/thread-works-prs.js';
import { resolveBootcampWorkspaceRoot } from '../domains/cats/services/bootcamp/workspace-root.js';
import { AuditEventTypes, getEventAuditLog } from '../domains/cats/services/orchestration/EventAuditLog.js';
import { isHomeSession } from '../domains/cats/services/session/session-scope.js';
import type { TranscriptWriter } from '../domains/cats/services/session/TranscriptWriter.js';
import { compareCursors, parseCursor } from '../domains/cats/services/stores/cursor.js';
import { gateForDurableSlot } from '../domains/cats/services/stores/cursor-activation.js';
import type { IBacklogStore } from '../domains/cats/services/stores/ports/BacklogStore.js';
import type { DeliveryCursorStore } from '../domains/cats/services/stores/ports/DeliveryCursorStore.js';
import type { IDraftStore } from '../domains/cats/services/stores/ports/DraftStore.js';
import type { IMessageStore } from '../domains/cats/services/stores/ports/MessageStore.js';
import type { ISessionChainStore } from '../domains/cats/services/stores/ports/SessionChainStore.js';
import type { ITaskStore } from '../domains/cats/services/stores/ports/TaskStore.js';
import type {
  IThreadReadStateStore,
  ThreadReadCoordinate,
  ThreadReadState,
} from '../domains/cats/services/stores/ports/ThreadReadStateStore.js';
import type {
  BootcampStateV1,
  ILabelStore,
  IThreadStore,
  Thread,
  ThreadRoutingPolicyV1,
} from '../domains/cats/services/stores/ports/ThreadStore.js';
import {
  isDurableOwnerReadEvidence,
  isThreadMessageVisibleToViewer,
  passesManagedHoldViewerBoundary,
  SYSTEM_USER_IDS,
} from '../domains/cats/services/stores/visibility.js';
import {
  type AcceptedWorkspaceArtifactReaderHolder,
  type AppliedWorkspaceReceiptMessage,
  projectAppliedWorkspaceReceipts,
} from '../domains/collaborative-content/modification/accepted-workspace-artifacts.js';
import {
  readIndependentThreadWorks,
  withIndependentWorksRead,
} from '../domains/collaborative-content/works/catalogue.js';
import type { GlobalArtifactWorkLineageResolverHolder } from '../domains/content-owner/global-artifact-work-lineage.js';
import { projectThreadRelations } from '../domains/thread-navigation/thread-relation-projection.js';
import { createWorkspaceLinkArtifactReader } from '../domains/workspace/workspace-link-artifacts.js';
import { createModuleLogger } from '../infrastructure/logger.js';
import { visibilityCursorUnresolvedRepair } from '../infrastructure/telemetry/instruments.js';
import type { SocketManager } from '../infrastructure/websocket/index.js';
import { CHATGPT_CHAT_URL_REGEX } from '../utils/chatgpt-chat-url.js';
import { migrateStoredProjectPath, validateNewProjectPath } from '../utils/persistent-project-path.js';
import {
  resolveDirectLocalAuthorizationUserId,
  resolveSessionUserId,
  resolveStrictUserId,
  resolveUserId,
} from '../utils/request-identity.js';
import { createRequestStageTracker, trackStage } from '../utils/request-stage-progress.js';
import { getMultiMentionOrchestrator } from './callback-multi-mention-routes.js';
import { invalidateRecentWorksViewCache, readRecentWorksView, recentWorkReadGeneration } from './recent-works-view.js';
import { SidebarSnapshotCoordinator, type SidebarSnapshotGenerationSource } from './sidebar/sidebar-snapshot-cache.js';
import {
  composeSidebarPresence,
  composeSidebarPresenceWithStatus,
  type SidebarPresence,
  type SidebarPresenceSource,
} from './sidebar-presence-projection.js';
import {
  createSidebarCompositionTimer,
  sendCanonicalSidebarSnapshot,
  sendPreparedSidebarSnapshot,
  serializeCanonicalSidebarSnapshot,
} from './sidebar-snapshot-http.js';
import { createThreadProjectPathResolver, mapThreadList } from './thread-list-project-migration.js';

import { workspaceDirectHuman } from './workspace-direct-human.js';

const log = createModuleLogger('routes/threads');
const WRITE_OPS = new Set(['edit', 'create', 'delete']);
const recentWorksQuerySchema = z
  .object({
    view: z.literal('recent-works'),
    projectId: z.string().min(1).max(4096).optional(),
    limit: z.coerce.number().int().min(1).max(12).default(3),
  })
  .strict();
const worksQuerySchema = z.object({ view: z.literal('works') }).strict();
const pagedWorksQuerySchema = z
  .object({
    view: z.literal('works'),
    read: z.literal('pages'),
    cursor: z.string().min(1).max(4096).optional(),
  })
  .strict();

type StoredReadCoordinateAssessment =
  | { kind: 'valid'; primary: NonNullable<ReturnType<typeof parseCursor>> }
  | { kind: 'unresolved_legacy'; primary: NonNullable<ReturnType<typeof parseCursor>> }
  | { kind: 'unresolved_canonical'; primary: NonNullable<ReturnType<typeof parseCursor>> }
  | { kind: 'invalid' }
  | { kind: 'blocked' };

type StoredReadPreparation = 'ready' | 'corrected' | 'retry' | 'blocked';
type ParsedReadPosition = {
  token: string;
  parsed: NonNullable<ReturnType<typeof parseCursor>>;
};
type ReadPositionAssessment =
  | 'resolved_legacy'
  | 'resolved_canonical'
  | 'unresolved_legacy'
  | 'unresolved_canonical'
  | 'invalid'
  | 'blocked';

function readCoordinateOf(state: ThreadReadState): ThreadReadCoordinate {
  return {
    lastReadMessageId: state.lastReadMessageId,
    ...(state.lastReadVisibilityCursor === undefined
      ? {}
      : { lastReadVisibilityCursor: state.lastReadVisibilityCursor }),
  };
}

function parseStoredReadPositions(stored: ThreadReadState): ParsedReadPosition[] | null {
  try {
    const primary = parseCursor(stored.lastReadMessageId);
    if (!primary) return null;
    const positions: ParsedReadPosition[] = [{ token: stored.lastReadMessageId, parsed: primary }];
    if (stored.lastReadVisibilityCursor === undefined) return positions;
    const anchor = parseCursor(stored.lastReadVisibilityCursor);
    if (!anchor || anchor.version !== 2) return null;
    positions.push({ token: stored.lastReadVisibilityCursor, parsed: anchor });
    return positions;
  } catch {
    return null;
  }
}

async function assessReadPosition(
  messageStore: IMessageStore,
  userId: string,
  threadId: string,
  position: ParsedReadPosition,
): Promise<ReadPositionAssessment> {
  let message: Awaited<ReturnType<IMessageStore['getById']>>;
  try {
    message = await messageStore.getById(position.parsed.id);
  } catch {
    return 'blocked';
  }
  if (!message) return position.parsed.version === 2 ? 'unresolved_canonical' : 'unresolved_legacy';
  if (
    message.threadId !== threadId ||
    !isDurableOwnerReadEvidence(message) ||
    !passesManagedHoldViewerBoundary(message, userId)
  ) {
    return 'invalid';
  }
  if (position.parsed.version !== 2 || !messageStore.canonicalizeCursor) return 'resolved_legacy';
  try {
    const canonical = await messageStore.canonicalizeCursor(position.parsed.id, threadId);
    return canonical === position.token ? 'resolved_canonical' : 'invalid';
  } catch {
    return 'blocked';
  }
}

async function assessStoredReadCoordinate(
  messageStore: IMessageStore,
  userId: string,
  threadId: string,
  stored: ThreadReadState,
): Promise<StoredReadCoordinateAssessment> {
  const positions = parseStoredReadPositions(stored);
  if (!positions?.[0]) return { kind: 'invalid' };
  const assessments = await Promise.all(
    positions.map((position) => assessReadPosition(messageStore, userId, threadId, position)),
  );
  if (assessments.includes('blocked')) return { kind: 'blocked' };
  if (assessments.includes('invalid')) return { kind: 'invalid' };
  if (assessments.includes('unresolved_canonical')) {
    return { kind: 'unresolved_canonical', primary: positions[0].parsed };
  }
  if (assessments.includes('unresolved_legacy') && !assessments.includes('resolved_canonical')) {
    return { kind: 'unresolved_legacy', primary: positions[0].parsed };
  }
  return { kind: 'valid', primary: positions[0].parsed };
}

async function correctInvalidReadCoordinate(
  readStateStore: IThreadReadStateStore,
  userId: string,
  threadId: string,
  stored: ThreadReadState,
  incomingSlotCursor: string,
  canonicalIncomingCursor: string,
): Promise<StoredReadPreparation> {
  const replaceCoordinate = readStateStore.replaceReadCoordinateIfEqual;
  if (!replaceCoordinate) return 'blocked';
  const corrected = await replaceCoordinate.call(readStateStore, userId, threadId, readCoordinateOf(stored), {
    lastReadMessageId: incomingSlotCursor,
    ...(canonicalIncomingCursor.startsWith('v2:') ? { lastReadVisibilityCursor: canonicalIncomingCursor } : {}),
  });
  return corrected ? 'corrected' : 'retry';
}

async function reconcileStoredReadPrimary(
  readStateStore: IThreadReadStateStore,
  messageStore: IMessageStore,
  userId: string,
  threadId: string,
  stored: ThreadReadState,
): Promise<StoredReadPreparation> {
  if (!messageStore.canonicalizeCursor) return 'blocked';
  let storedV2: string;
  try {
    storedV2 = await messageStore.canonicalizeCursor(stored.lastReadMessageId, threadId);
  } catch {
    return 'blocked';
  }
  if (storedV2 === stored.lastReadMessageId) return 'ready';

  const replaceCoordinate = readStateStore.replaceReadCoordinateIfEqual;
  if (replaceCoordinate) {
    const canonicalFrontier =
      stored.lastReadVisibilityCursor && compareCursors(stored.lastReadVisibilityCursor, storedV2) > 0
        ? stored.lastReadVisibilityCursor
        : storedV2;
    const reconciled = await replaceCoordinate.call(readStateStore, userId, threadId, readCoordinateOf(stored), {
      lastReadMessageId: storedV2,
      lastReadVisibilityCursor: canonicalFrontier,
    });
    return reconciled ? 'ready' : 'retry';
  }
  if (stored.lastReadVisibilityCursor !== undefined || !readStateStore.reconcileReadCursor) return 'blocked';
  const reconciled = await readStateStore.reconcileReadCursor(userId, threadId, stored.lastReadMessageId, storedV2);
  return reconciled ? 'ready' : 'retry';
}

/**
 * Validate the complete stored read coordinate before CAS ack.
 *
 * The rollout primary and canonical visibility anchor are one state object.
 * Any resolved ineligible position invalidates the whole
 * coordinate. Correction and v1 → v2 reconciliation CAS both fields so an
 * anchor-only concurrent change cannot be overwritten.
 */
async function prepareStoredReadCursorForAck(
  readStateStore: IThreadReadStateStore,
  messageStore: IMessageStore | null | undefined,
  userId: string,
  threadId: string,
  stored: ThreadReadState | null,
  incomingSlotCursor: string,
  canonicalIncomingCursor: string,
): Promise<StoredReadPreparation> {
  if (!stored) return 'ready';
  if (!messageStore) return 'blocked';

  const assessment = await assessStoredReadCoordinate(messageStore, userId, threadId, stored);
  if (assessment.kind === 'blocked') return 'blocked';
  if (assessment.kind === 'invalid') {
    return correctInvalidReadCoordinate(
      readStateStore,
      userId,
      threadId,
      stored,
      incomingSlotCursor,
      canonicalIncomingCursor,
    );
  }

  if (assessment.kind !== 'valid' || !incomingSlotCursor.startsWith('v2:') || assessment.primary.version === 2) {
    return 'ready';
  }
  return reconcileStoredReadPrimary(readStateStore, messageStore, userId, threadId, stored);
}

async function repairUnresolvedLegacyReadCoordinate(
  readStateStore: IThreadReadStateStore,
  messageStore: IMessageStore | null | undefined,
  userId: string,
  threadId: string,
  existing: ThreadReadState | null,
  gated: string,
  incomingCursor: string,
): Promise<boolean> {
  if (!existing || existing.lastReadVisibilityCursor || !messageStore?.canonicalizeCursor) return false;
  let parsedExisting: ReturnType<typeof parseCursor> = null;
  try {
    parsedExisting = parseCursor(existing.lastReadMessageId);
  } catch {
    // Malformed persisted tokens have no comparable visibility position.
  }
  if (parsedExisting?.version === 2) return false;
  if (parsedExisting?.version === 1) {
    try {
      const storedCanonical = await messageStore.canonicalizeCursor(existing.lastReadMessageId, threadId);
      if (storedCanonical !== existing.lastReadMessageId) return false;
    } catch {
      return false;
    }
  }

  const replaceCoordinate = readStateStore.replaceReadCoordinateIfEqual;
  if (!replaceCoordinate) return false;
  const repaired = await replaceCoordinate.call(readStateStore, userId, threadId, readCoordinateOf(existing), {
    lastReadMessageId: gated,
    lastReadVisibilityCursor: incomingCursor,
  });
  if (repaired) visibilityCursorUnresolvedRepair.add(1, { namespace: 'read' });
  return repaired;
}

/**
 * #1269: Gated read-state ack — applies durable-slot gate before CAS.
 * Reads existing read-state to decide format, then conditionally
 * pre-reconciles and acks with the gated cursor value.
 */
async function gatedReadStateAck(
  readStateStore: IThreadReadStateStore,
  messageStore: IMessageStore | null | undefined,
  userId: string,
  threadId: string,
  incomingCursor: string,
  options: { repairUnresolvableLegacy?: boolean } = {},
): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = await readStateStore.get(userId, threadId);
    const existingCursor = existing?.lastReadMessageId ?? null;
    const gated = gateForDurableSlot(incomingCursor, existingCursor);

    const preparation = await prepareStoredReadCursorForAck(
      readStateStore,
      messageStore,
      userId,
      threadId,
      existing,
      gated,
      incomingCursor,
    );
    if (preparation === 'corrected') return true;
    if (preparation === 'retry') continue;
    if (preparation === 'blocked') return false;

    const advanced = await readStateStore.ack(userId, threadId, gated, incomingCursor);
    if (advanced || !existingCursor || !incomingCursor.startsWith('v2:')) return advanced;
    if (!options.repairUnresolvableLegacy) return false;
    return repairUnresolvedLegacyReadCoordinate(
      readStateStore,
      messageStore,
      userId,
      threadId,
      existing,
      gated,
      incomingCursor,
    );
  }
  return false;
}

async function isReadStateCaughtUp(
  state: Awaited<ReturnType<IThreadReadStateStore['get']>>,
  targetCursor: string,
  targetMessageId: string,
  messageStore: IMessageStore | null | undefined,
  userId: string,
  threadId: string,
): Promise<boolean> {
  if (!state || !messageStore) return false;
  const assessment = await assessStoredReadCoordinate(messageStore, userId, threadId, state);
  if (assessment.kind !== 'valid' && assessment.kind !== 'unresolved_canonical') return false;
  if (state.lastReadMessageId === targetCursor || state.lastReadMessageId === targetMessageId) return true;
  const anchor = state.lastReadVisibilityCursor;
  if (!anchor) return false;
  try {
    const parsedAnchor = parseCursor(anchor);
    const parsedTarget = parseCursor(targetCursor);
    return (
      parsedAnchor?.version === 2 &&
      parsedTarget?.version === 2 &&
      (parsedAnchor.seq > parsedTarget.seq ||
        (parsedAnchor.seq === parsedTarget.seq && parsedAnchor.id >= parsedTarget.id))
    );
  } catch {
    return false;
  }
}

async function resolveMentionAtReadBoundary(
  messageStore: IMessageStore,
  userId: string,
  threadId: string,
  targetMessageId: string,
  caughtUp: boolean,
): Promise<boolean> {
  if (!caughtUp) return false;
  return messageStore.resolveUserMentionRequestFromRead(userId, threadId, targetMessageId, Date.now());
}

type LatestThreadReadResult =
  | { kind: 'empty' }
  | {
      kind: 'acknowledged';
      advanced: boolean;
      caughtUp: boolean;
      handledMention: boolean;
      messageId: string;
      cursor: string;
    };

async function acknowledgeLatestThreadRead(
  readStateStore: IThreadReadStateStore,
  messageStore: IMessageStore,
  userId: string,
  threadId: string,
): Promise<LatestThreadReadResult> {
  const latest = await messageStore.getLatestVisibleCursor(threadId, {
    evidence: 'durable_owner_read',
    viewerUserId: userId,
  });
  if (!latest) return { kind: 'empty' };
  const advanced = await gatedReadStateAck(readStateStore, messageStore, userId, threadId, latest.cursor, {
    repairUnresolvableLegacy: true,
  });
  const caughtUp = advanced
    ? true
    : await isReadStateCaughtUp(
        await readStateStore.get(userId, threadId),
        latest.cursor,
        latest.messageId,
        messageStore,
        userId,
        threadId,
      );
  const handledMention = await resolveMentionAtReadBoundary(messageStore, userId, threadId, latest.messageId, caughtUp);
  return {
    kind: 'acknowledged',
    advanced,
    caughtUp,
    handledMention,
    messageId: latest.messageId,
    cursor: latest.cursor,
  };
}

async function acknowledgeAllThreadReads(
  threadStore: IThreadStore,
  readStateStore: IThreadReadStateStore,
  messageStore: IMessageStore,
  userId: string,
) {
  const threads = await threadStore.list(userId);
  let advancedCount = 0;
  let handledMentionCount = 0;
  for (const thread of threads) {
    const result = await acknowledgeLatestThreadRead(readStateStore, messageStore, userId, thread.id);
    if (result.kind !== 'acknowledged') continue;
    if (result.advanced) advancedCount++;
    if (result.handledMention) handledMentionCount++;
  }
  return { advancedCount, handledMentionCount, totalThreads: threads.length };
}

export interface ThreadsRoutesOptions {
  /** Presentation metadata for already owner-scoped, formally attached PR works. */
  prTitleReader?: PrTitleReader;
  threadStore: IThreadStore;
  archiveAvailable?: (userId: string) => Promise<boolean>;
  threadStorageLifecycle?: import('../domains/cats/services/stores/thread-storage-lifecycle.js').ThreadStorageLifecycle;
  threadStorageLifecycleOwner?: string;
  /**
   * F297 Phase B: batched active-execution presence for the Sidebar snapshot (C10).
   *
   * **必填**：生产上不接线就等于 Sidebar 永远报不出 working（PR #3748 P1-1）。
   * 类型上强制，让 TS 生产调用点无法漏接；JS 测试不涉及运行态时可省略，运行时按无 active 处理。
   */
  presenceSource: SidebarPresenceSource;
  /** Optional: cascade delete messages when thread is deleted */
  messageStore?: IMessageStore;
  /** Optional: cascade delete tasks when thread is deleted */
  taskStore?: ITaskStore;
  /** Optional: cascade delete memory when thread is deleted */
  /** Optional: cascade delete delivery cursors when thread is deleted */
  deliveryCursorStore?: DeliveryCursorStore;
  /** F254 Phase E: cascade persistent catch responsibility with thread deletion. */
  /** F254 Phase E: explicit blocked-closure retry uses the unified queue. */
  invocationQueue?: InvocationQueue;
  queueProcessor?: QueueProcessor;
  socketManager?: SocketManager;
  /** Optional: protect active invocations from thread deletion (#35) */
  invocationTracker?: InvocationTracker;
  /** #80: cascade delete streaming drafts */
  draftStore?: IDraftStore;
  /** F045: per-cat task progress snapshot store (Redis-backed when available) */
  taskProgressStore?: TaskProgressStore;
  /** F069: per-user/per-thread read state for unread badge persistence */
  readStateStore?: IThreadReadStateStore;
  /** F095 Phase C: validate backlogItemId on thread creation */
  backlogStore?: IBacklogStore;
  /** B-4: Cascade delete guide session when thread is deleted */
  guideSessionStore?: import('../domains/guides/GuideSessionRepository.js').IGuideSessionStore;
  /** F187: Label store for validating label IDs on thread update */
  labelStore?: ILabelStore;
  /** F102: keep thread evidence search in sync after title-only updates */
  observeThreadIndex?: import('../domains/plugin/host-surface/memory/thread-index-observer.js').ThreadIndexObserver;
  /** F232: active session lookup for pre-seal file artifact visibility. */
  sessionChainStore?: ISessionChainStore;
  /** F232: in-memory transcript buffer reader for pre-seal file artifact visibility. */
  transcriptWriter?: TranscriptWriter;
  /** F309: late-bound owner-backed batch projection for global and thread artifact reads. */
  artifactWorkLineage?: GlobalArtifactWorkLineageResolverHolder;
  /** F309: pure projection of already-accepted original file results. */
  acceptedWorkspaceArtifacts?: AcceptedWorkspaceArtifactReaderHolder;
  /**
   * F229: Reserved — no longer used by GET /api/threads.
   * createdBy=userId (P1 fix) means threadStore.list(userId) already returns concierge threads;
   * threadKind='concierge' filter keeps only the owner's canonical carrier in the default list.
   */
  conciergeThreadService?: import('../domains/concierge/ConciergeThreadService.js').ConciergeThreadService;
  /**
   * Optional authoritative source-generation validator for canonical sidebar
   * snapshots. When provided, matching owner/scope reads at the same generation
   * coalesce in-flight builds and reuse pre-serialized bytes/ETag before 304.
   */
  sidebarSnapshotGeneration?: SidebarSnapshotGenerationSource;
}

async function projectGlobalArtifactWorkLineage(
  holder: GlobalArtifactWorkLineageResolverHolder | undefined,
  ownerUserId: string,
  artifacts: GlobalArtifactDTO[],
): Promise<{
  artifacts: GlobalArtifactDTO[];
  total: number;
  workLineage: 'resolved' | 'unavailable';
}> {
  const resolver = holder?.current;
  if (!resolver)
    return { artifacts: withoutWorkLineage(artifacts), total: artifacts.length, workLineage: 'unavailable' };
  try {
    const works = await resolver.resolve({ ownerUserId, artifacts });
    if (works.length !== artifacts.length) throw new Error('Artifact work lineage result length mismatch');
    const projected = artifacts.map((artifact, index) => {
      const work = works[index];
      return work ? { ...artifact, work } : artifact;
    });
    return { artifacts: projected, total: projected.length, workLineage: 'resolved' };
  } catch (error) {
    log.warn({ err: error }, 'F309 artifact work lineage unavailable');
    return { artifacts: withoutWorkLineage(artifacts), total: artifacts.length, workLineage: 'unavailable' };
  }
}

function withoutWorkLineage(artifacts: readonly GlobalArtifactDTO[]) {
  return artifacts.map(({ work: _unavailableWork, ...artifact }) => artifact);
}

// Accepted-file availability is independent of the F138 work-lineage contract.
function workspaceLinkReader(request: FastifyRequest, userId: string) {
  const workspaceUser = workspaceDirectHuman(
    request,
    (current) => resolveSessionUserId(current) ?? resolveDirectLocalAuthorizationUserId(current),
  );
  return workspaceUser === userId ? createWorkspaceLinkArtifactReader(userId) : undefined;
}

async function readAcceptedWorkspaceArtifacts(
  holder: AcceptedWorkspaceArtifactReaderHolder | undefined,
  ownerUserId: string,
  threadId: string,
  receipts: readonly AppliedWorkspaceReceiptMessage[],
): Promise<{ artifacts: ThreadArtifactDTO[]; complete: boolean }> {
  if (receipts.length === 0) return { artifacts: [], complete: true };
  if (!holder?.current) return { artifacts: [], complete: false };
  try {
    return { artifacts: await holder.current.read({ ownerUserId, threadId, receipts }), complete: true };
  } catch {
    log.warn({ threadId }, 'Accepted workspace artifact owner unavailable');
    return { artifacts: [], complete: false };
  }
}

function filterGlobalArtifacts(
  artifacts: readonly GlobalArtifactDTO[],
  query: { type?: string; cat?: string; q?: string | string[] },
): GlobalArtifactDTO[] {
  let filtered = [...artifacts];
  if (query.type) filtered = filtered.filter((artifact) => artifact.type === query.type);
  if (query.cat) filtered = filtered.filter((artifact) => (artifact.catId ?? '—') === query.cat);
  const search = Array.isArray(query.q) ? query.q[0] : query.q;
  if (typeof search === 'string') {
    const lower = search.toLowerCase();
    filtered = filtered.filter(
      (artifact) => typeof artifact.name === 'string' && artifact.name.toLowerCase().includes(lower),
    );
  }
  return filtered;
}

async function collectLiveFileLedger(
  sessionChainStore: ISessionChainStore | undefined,
  transcriptWriter: TranscriptWriter | undefined,
  threadId: string,
  userId: string,
): Promise<Array<{ ref: string; label: string; updatedAt: number; updatedBy: string }>> {
  if (!sessionChainStore || !transcriptWriter) return [];

  try {
    const sessions = await Promise.resolve(sessionChainStore.getChainByThread(threadId));
    const activeSessions = sessions.filter(
      (session) => isHomeSession(session) && session.status === 'active' && session.userId === userId,
    );
    const fileArrays = await Promise.all(
      activeSessions.map(async (session) => {
        const files = await transcriptWriter.getFilesTouched(session.id, {
          threadId,
          catId: session.catId,
        });
        return files
          .filter((file) => file.ops.some((op) => WRITE_OPS.has(op)))
          .map((file) => ({
            ref: file.path,
            label: file.path.split('/').pop() ?? file.path,
            updatedAt: session.updatedAt,
            updatedBy: session.catId,
          }));
      }),
    );
    return fileArrays.flat();
  } catch {
    return [];
  }
}

/** F087: Bootcamp state Zod schema (F171 v2 flow) */
const bootcampPhaseSchema = z.enum([
  'phase-1-intro',
  'phase-2-env-check',
  'phase-3-config-help',
  'phase-4-task-select',
  'phase-5-kickoff',
  'phase-6-design',
  'phase-7-dev',
  'phase-7.5-add-teammate',
  'phase-8-collab',
  'phase-9-complete',
  'phase-10-retro',
  'phase-11-farewell',
]);
const bootcampStateSchema = z
  .object({
    v: z.literal(1),
    phase: bootcampPhaseSchema,
    leadCat: catIdSchema().optional(),
    selectedTaskId: z.string().max(50).optional(),
    /** F171: sub-step for add-teammate / farewell console guide overlay.
     *  Free-form string — guide flows evolve and rigid enums cause silent PATCH failures. */
    guideStep: z.string().max(50).nullable().optional(),
    envCheck: z
      .record(z.object({ ok: z.boolean(), version: z.string().optional(), note: z.string().optional() }))
      .optional(),
    advancedFeatures: z.record(z.enum(['available', 'unavailable', 'skipped'])).optional(),
    startedAt: z.number(),
    journeyId: z.string().min(8).max(200).optional(),
    completedAt: z.number().optional(),
  })
  .strict();

const createThreadSchema = z
  .object({
    /** Legacy fallback only; preferred identity source is X-Cat-Cafe-User header. */
    userId: z.string().min(1).max(100).optional(),
    /** Owner-scoped first-send replay key. Same owner + key resolves the same thread. */
    idempotencyKey: z.string().uuid().optional(),
    temporaryTitle: z.string().min(1).max(200).optional(),
    title: z.string().min(1).max(200).optional(),
    projectPath: z.string().min(1).max(500).optional(),
    /** F32-b Phase 2: Thread-level cat preference (validated against catRegistry) */
    preferredCats: z.array(catIdSchema()).max(10).optional(),
    /** F095 Phase C: Pin thread on creation */
    pinned: z.boolean().optional(),
    /** F095 Phase C: Associate thread with a backlog item at creation */
    backlogItemId: z.string().min(1).max(100).optional(),
    /** F087: Initial bootcamp state */
    bootcampState: bootcampStateSchema.optional(),
  })
  .strict();

const listThreadsSchema = z.object({
  /** Lightweight list projection used by the Sidebar. */
  view: z.enum(['sidebar']).optional(),
  scope: z.literal('startup').optional(),
  details: z.literal('deferred').optional(),
  activeThreadId: z.string().min(1).max(200).optional(),
  projectPath: z.string().min(1).max(500).optional(),
  q: z.string().trim().min(1).max(200).optional(),
  backlogItemIds: z.string().trim().min(1).max(4000).optional(),
  hasBacklogItemId: z.union([z.boolean(), z.string().trim().min(1).max(8)]).optional(),
  /** F058 Phase G: comma-separated feature IDs to match against thread titles (e.g. "f058,f042") */
  featureIds: z.string().trim().min(1).max(2000).optional(),
  /** F095 Phase D: When true, list soft-deleted threads (trash bin) instead of active threads. */
  deleted: z.union([z.boolean(), z.string().trim().min(1).max(8)]).optional(),
  /**
   * F229/F317: When true, include the owner's extra concierge threads; the canonical one is visible by default.
   * Used by the concierge surface to load the per-user concierge thread.
   */
  includeConcierge: z.union([z.boolean(), z.string().trim().min(1).max(8)]).optional(),
});

async function resolveCreateThreadProjectPath(
  projectPath: string | undefined,
  bootcampState: BootcampStateV1 | undefined,
): Promise<{ ok: true; projectPath: string | undefined } | { ok: false; statusCode: number; error: string }> {
  if (bootcampState && (!projectPath || projectPath === 'default')) {
    const bootcampWorkspace = await resolveBootcampWorkspaceRoot();
    if (!bootcampWorkspace.ok) {
      return {
        ok: false,
        statusCode: 500,
        error: bootcampWorkspace.error,
      };
    }

    return { ok: true, projectPath: bootcampWorkspace.projectPath };
  }

  if (projectPath && projectPath !== 'default') {
    const resolved = await validateNewProjectPath(projectPath);
    if (!resolved.ok) {
      return {
        ok: false,
        statusCode: resolved.restriction
          ? { configuration_unknown: 500, runtime_read_only: 403 }[resolved.restriction]
          : 400,
        error: resolved.error,
      };
    }
    return { ok: true, projectPath: resolved.path };
  }

  return { ok: true, projectPath };
}

function parseOptionalBooleanQuery(value: string | boolean | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  const normalized = value.toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return undefined;
}

export function sanitizeThreadForResponse(thread: Thread, _userId: string): Thread {
  // Cloud Codex P2: strip internal-only fields that should not appear in API responses.
  // pendingContinuation is per-cat/user session state — not client-visible.
  // F247 AC-B1c-1: cloudCatBindings is owner-only operational sidecar — not visible via
  //   default thread GET. Owner-only access goes through `/api/threads/:id/cloud-bindings`.
  //   Defense-in-depth: Redis-backed threads already exclude this field via separate
  //   hash storage (not hydrated by `.get()`); this strip protects the in-memory path.
  const hasPendingContinuation = !!thread.pendingContinuation;
  const hasCloudCatBindings = !!thread.cloudCatBindings;
  // #872: threadMetadata is accessed via dedicated MCP tools only — strip from general APIs
  // to avoid bloating thread list responses with worktree paths and notes.
  const hasThreadMetadata = !!thread.threadMetadata;
  if (!hasPendingContinuation && !hasCloudCatBindings && !hasThreadMetadata) return thread;
  const { pendingContinuation: _pc, cloudCatBindings: _ccb, threadMetadata: _tm, ...sanitized } = thread;
  return sanitized as Thread;
}

function projectThreadForListView(
  thread: Thread,
  view: 'sidebar' | undefined,
  presence?: SidebarPresence,
): Thread | (Omit<Thread, 'threadMemory'> & { presence: SidebarPresence }) {
  if (view !== 'sidebar') return thread;
  const { threadMemory: _threadMemory, ...summary } = thread;
  return { ...summary, presence: presence ?? { status: 'idle' } };
}

async function migrateRuntimeProjectPath(
  thread: Thread,
  threadStore: IThreadStore,
  resolvePath = migrateStoredProjectPath,
): Promise<Thread> {
  if (!thread.projectPath || thread.projectPath === 'default' || thread.projectPath.startsWith('games/')) {
    return thread;
  }
  const previousProjectPath = thread.projectPath;
  const migratedProjectPath = await resolvePath(previousProjectPath);
  if (migratedProjectPath === previousProjectPath) return thread;
  const projectPath = migratedProjectPath ?? 'default';

  try {
    await threadStore.updateProjectPath(thread.id, projectPath);
  } catch (err) {
    log.warn(
      { err, threadId: thread.id, previousProjectPath, projectPath },
      'failed to persist runtime projectPath migration during thread read',
    );
  }
  return { ...thread, projectPath };
}

function isConciergeThread(thread: Thread): boolean {
  return thread.threadKind === 'concierge';
}

const threadRoutingRuleSchema = z
  .object({
    avoidCats: z.array(catIdSchema()).max(10).optional(),
    preferCats: z.array(catIdSchema()).max(10).optional(),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[^\r\n]+$/, 'reason must be single-line')
      .optional(),
    expiresAt: z.number().int().positive().optional(),
  })
  .strict();

const threadRoutingPolicySchema = z
  .object({
    v: z.literal(1),
    scopes: z
      .object({
        review: threadRoutingRuleSchema.optional(),
        architecture: threadRoutingRuleSchema.optional(),
      })
      .partial()
      .optional(),
  })
  .strict();

const updateThreadSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    pinned: z.boolean().optional(),
    favorited: z.boolean().optional(),
    /** F322: post-create Feature association. null clears. */
    backlogItemId: z.string().trim().min(1).max(100).nullable().optional(),
    thinkingMode: z.enum(['debug', 'play']).optional(),
    /** F32-b Phase 2: Update thread-level cat preference. Empty array clears. */
    preferredCats: z.array(catIdSchema()).max(10).optional(),
    /** F042: Thread-level routing policy by intent/scope. null clears. */
    routingPolicy: threadRoutingPolicySchema.nullable().optional(),
    /** F092: Voice companion mode toggle. */
    voiceMode: z.boolean().optional(),
    /** F087: Update bootcamp state. null clears. */
    bootcampState: bootcampStateSchema.nullable().optional(),
    /** Bubble display overrides: thinking block expand/collapse. */
    bubbleThinking: z.enum(['global', 'expanded', 'collapsed']).optional(),
    /** Bubble display overrides: CLI output block expand/collapse. */
    bubbleCli: z.enum(['global', 'expanded', 'collapsed']).optional(),
    /** F168: Preferred workspace mode for auto-switch on thread open. null clears. */
    preferredWorkspaceMode: z
      .enum([
        'dev',
        'recall',
        'product-schedule',
        'schedule',
        'tasks',
        'community',
        'artifacts',
        'approval',
        'trajectory',
        'eval',
      ])
      .nullable()
      .optional(),
    /** F187: Thread label IDs. */
    labels: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.title !== undefined ||
      data.pinned !== undefined ||
      data.favorited !== undefined ||
      data.backlogItemId !== undefined ||
      data.thinkingMode !== undefined ||
      data.preferredCats !== undefined ||
      data.routingPolicy !== undefined ||
      data.voiceMode !== undefined ||
      data.bootcampState !== undefined ||
      data.bubbleThinking !== undefined ||
      data.bubbleCli !== undefined ||
      data.preferredWorkspaceMode !== undefined ||
      data.labels !== undefined,
    {
      message: 'At least one field must be provided',
    },
  );

export function recordThreadSoftDelete(
  opts: Pick<ThreadsRoutesOptions, 'socketManager' | 'guideSessionStore'>,
  id: string,
  thread: Pick<Thread, 'createdBy' | 'title' | 'projectPath'> | null,
  userId: string | null,
  operationId?: string,
) {
  const ownerUserId = thread && !SYSTEM_USER_IDS.has(thread.createdBy) ? thread.createdBy : userId;
  invalidateRecentWorksViewCache(ownerUserId ?? undefined);
  if (ownerUserId) {
    opts.socketManager?.emitToUser(ownerUserId, 'entrusted_work_projection_invalidated', {
      ownerUserId,
      threadId: id,
      reason: 'access_revoked',
    });
  }
  void opts.guideSessionStore?.delete(id).catch(() => {});
  void getEventAuditLog()
    .append({
      threadId: id,
      type: AuditEventTypes.THREAD_DELETED,
      data: {
        deletedBy: userId ?? 'unknown',
        threadTitle: thread?.title ?? null,
        projectPath: thread?.projectPath ?? null,
        softDelete: true,
        ...(operationId ? { operationId } : {}),
      },
    })
    .catch((err) => log.warn({ err, threadId: id }, 'Audit log warning'));
}

export const threadsRoutes: FastifyPluginAsync<ThreadsRoutesOptions> = async (app, opts) => {
  const { threadStore, messageStore, taskProgressStore, taskStore } = opts;
  const sidebarSnapshotCoordinator = new SidebarSnapshotCoordinator();

  // POST /api/threads - 创建对话
  app.post('/api/threads', async (request, reply) => {
    const parseResult = createThreadSchema.safeParse(request.body);
    if (!parseResult.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parseResult.error.issues };
    }

    const {
      userId: legacyUserId,
      idempotencyKey,
      temporaryTitle,
      title,
      projectPath,
      preferredCats,
      pinned,
      backlogItemId,
      bootcampState,
    } = parseResult.data;
    const userId = resolveUserId(request, { fallbackUserId: legacyUserId });
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required (session cookie or X-Cat-Cafe-User header)' };
    }

    const onboardingJourneyId = request.headers['x-cat-cafe-onboarding-journey'];
    const onboardingIdempotencyKey = request.headers['idempotency-key'];
    const headerJourneyId = typeof onboardingJourneyId === 'string' ? onboardingJourneyId : undefined;
    const keyJourneyId =
      typeof onboardingIdempotencyKey === 'string' && onboardingIdempotencyKey.startsWith('onboarding:')
        ? onboardingIdempotencyKey.slice('onboarding:'.length)
        : undefined;
    const journeyId = headerJourneyId ?? bootcampState?.journeyId ?? keyJourneyId;
    if (journeyId !== undefined && (journeyId.length < 8 || journeyId.length > 200)) {
      reply.status(400);
      return { error: 'Invalid onboarding journey id' };
    }
    if (journeyId) {
      const existing = (await threadStore.list(userId)).find(
        (candidate) => candidate.bootcampState?.journeyId === journeyId,
      );
      if (existing) return sanitizeThreadForResponse(existing, userId);
    }

    const resolvedProjectPath = await resolveCreateThreadProjectPath(projectPath, bootcampState as BootcampStateV1);
    if (!resolvedProjectPath.ok) {
      reply.status(resolvedProjectPath.statusCode);
      return { error: resolvedProjectPath.error };
    }

    let thread: Thread;
    if (journeyId && threadStore.ensureOnboardingThread) {
      const ensured = await threadStore.ensureOnboardingThread(
        userId,
        journeyId,
        title ?? '首启协作旅程',
        resolvedProjectPath.projectPath ?? 'default',
        bootcampState as BootcampStateV1,
      );
      if (ensured.thread.createdBy !== userId) {
        reply.status(409);
        return { error: 'Onboarding journey belongs to another user' };
      }
      reply.status(ensured.created ? 201 : 200);
      return sanitizeThreadForResponse(ensured.thread, userId);
    }
    if (idempotencyKey) {
      try {
        thread = await threadStore.ensureOwnedThread({
          userId,
          idempotencyKey,
          title: title ?? temporaryTitle ?? null,
          titleSource: title ? 'user' : 'temporary',
          participants: [],
          projectPath: resolvedProjectPath.projectPath,
        });
      } catch (error) {
        if ((error as { code?: unknown }).code === 'OWNER_ADMISSION_UNAVAILABLE') {
          reply.status(409);
          return { error: 'Conversation replay is unavailable', code: 'THREAD_REPLAY_UNAVAILABLE' };
        }
        throw error;
      }
    } else {
      thread = await threadStore.create(userId, title, resolvedProjectPath.projectPath);
      if (!title && temporaryTitle) await threadStore.setAutomaticTitle(thread.id, temporaryTitle, 'temporary');
    }

    // F32-b Phase 2: Set preferred cats if provided at creation time
    if (preferredCats && preferredCats.length > 0) {
      await threadStore.updatePreferredCats(thread.id, preferredCats as CatId[]);
    }

    // F095 Phase C: Pin thread on creation
    if (pinned) {
      await threadStore.updatePin(thread.id, true);
    }

    // F095 Phase C: Link backlog item on creation (validate existence first)
    if (backlogItemId) {
      if (opts.backlogStore) {
        const item = await opts.backlogStore.get(backlogItemId, userId);
        if (!item) {
          reply.status(400);
          return { error: 'Invalid backlogItemId: backlog item not found or not owned by user' };
        }
      }
      await threadStore.linkBacklogItem(thread.id, backlogItemId);
    }

    // Re-fetch if any post-create mutations applied
    if ((preferredCats && preferredCats.length > 0) || pinned || backlogItemId) {
      thread = (await threadStore.get(thread.id)) ?? thread;
    }

    // F087: Set bootcamp state if provided at creation time
    if (bootcampState) {
      await threadStore.updateBootcampState(thread.id, bootcampState as BootcampStateV1);
      thread = (await threadStore.get(thread.id)) ?? thread;
    }

    reply.status(201);
    return sanitizeThreadForResponse(thread, userId);
  });

  // GET /api/threads - 列出用户的对话
  app.get('/api/threads', async (request, reply) => {
    const parseResult = listThreadsSchema.safeParse(request.query);
    if (!parseResult.success) {
      return { threads: [] };
    }

    const {
      view,
      scope,
      details,
      activeThreadId,
      projectPath,
      q,
      backlogItemIds,
      hasBacklogItemId: hasBacklogItemIdRaw,
      featureIds,
      deleted: deletedRaw,
      includeConcierge: includeConciergeRaw,
    } = parseResult.data;
    const hasBacklogItemId = parseOptionalBooleanQuery(hasBacklogItemIdRaw);
    const showDeleted = parseOptionalBooleanQuery(deletedRaw);
    const includeConcierge = parseOptionalBooleanQuery(includeConciergeRaw);
    const isCanonicalSidebarSnapshot =
      view === 'sidebar' &&
      projectPath === undefined &&
      q === undefined &&
      backlogItemIds === undefined &&
      hasBacklogItemIdRaw === undefined &&
      featureIds === undefined &&
      deletedRaw === undefined &&
      includeConciergeRaw === undefined;
    const sidebarCompositionStartedAt = isCanonicalSidebarSnapshot ? performance.now() : null;
    const sidebarTiming = isCanonicalSidebarSnapshot ? createSidebarCompositionTimer() : undefined;
    const sidebarStages = isCanonicalSidebarSnapshot ? createRequestStageTracker(request) : undefined;
    const startup = isCanonicalSidebarSnapshot && scope === 'startup';
    const userId = resolveUserId(request, { defaultUserId: 'default-user' });
    if (!userId) return { threads: [] };
    const sidebarRead = isCanonicalSidebarSnapshot ? new AbortController() : undefined;
    const sidebarSignal = sidebarRead?.signal;
    if (sidebarRead) {
      if (reply.raw.destroyed) return reply.hijack();
      reply.raw.once('close', () => {
        if (!reply.raw.writableEnded) sidebarRead.abort();
      });
    }
    const readUntilAbort = async <T>(
      stage: string,
      read: () => T | Promise<T>,
      signal: AbortSignal | undefined,
      stages = sidebarStages,
    ) => {
      try {
        return await trackStage(stages, stage, read);
      } catch (error) {
        if (signal?.aborted && error === signal.reason) return undefined;
        throw error;
      }
    };
    const buildCanonicalSidebarPayload = async (
      buildSignal: AbortSignal | undefined,
      buildTiming: ReturnType<typeof createSidebarCompositionTimer> | undefined,
      buildStages: ReturnType<typeof createRequestStageTracker> | undefined,
    ) => {
      const buildReadOptions = buildSignal ? { signal: buildSignal } : undefined;
      const resolveBuildProjectPath = createThreadProjectPathResolver();
      buildTiming?.mark('setupMs');
      const canonicalConciergeId = await readUntilAbort(
        'sidebar_concierge',
        () => opts.conciergeThreadService?.findThreadId(userId, buildReadOptions),
        buildSignal,
        buildStages,
      );
      buildTiming?.mark('conciergeMs');
      if (buildSignal?.aborted) return undefined;
      let threads = await readUntilAbort(
        'sidebar_thread_list',
        () => threadStore.list(userId, buildReadOptions),
        buildSignal,
        buildStages,
      );
      buildTiming?.mark('listMs');
      if (!threads || buildSignal?.aborted) return undefined;
      if (canonicalConciergeId && !threads.some((thread) => thread.id === canonicalConciergeId)) {
        const canonical = await readUntilAbort(
          'sidebar_concierge_attach',
          () => threadStore.get(canonicalConciergeId, buildReadOptions),
          buildSignal,
          buildStages,
        );
        if (buildSignal?.aborted) return undefined;
        if (canonical && !canonical.deletedAt) threads.push(canonical);
      }
      buildTiming?.mark('conciergeAttachMs');
      if (
        threads.some((thread) => thread.threadMetadata?.storageArchive?.at) &&
        (await opts.archiveAvailable?.(userId))
      ) {
        threads = threads.filter((thread) => !thread.threadMetadata?.storageArchive?.at);
      }
      const isVisible = (thread: Thread) => !isConciergeThread(thread) || thread.id === canonicalConciergeId;
      let startupCounts: { hasOlderThreads: boolean; olderThreadCount: number; totalThreadCount: number } | undefined;
      if (startup) {
        // Keep every persisted pin and the linked conversation. Only the selected rows need migration and unread reads.
        const visible = threads.filter(isVisible);
        let recent = 32;
        threads = visible.filter(
          (thread) =>
            thread.pinned ||
            thread.favorited ||
            thread.systemKind != null ||
            thread.id === 'default' ||
            thread.id === activeThreadId ||
            thread.id === canonicalConciergeId ||
            recent-- > 0,
        );
        const olderThreadCount = Math.max(0, visible.length - threads.length);
        startupCounts = { hasOlderThreads: olderThreadCount > 0, olderThreadCount, totalThreadCount: visible.length };
      }
      const threadsToMigrate = threads;
      threads = await trackStage(buildStages, 'sidebar_path_migration', () =>
        mapThreadList(threadsToMigrate, async (thread) => {
          if (buildSignal?.aborted) return thread;
          return sanitizeThreadForResponse(
            await migrateRuntimeProjectPath(thread, threadStore, resolveBuildProjectPath),
            userId,
          );
        }),
      );
      buildTiming?.mark('pathMigrationMs');
      if (buildSignal?.aborted) return undefined;
      if (!startup) threads = threads.filter(isVisible);
      buildTiming?.mark('filterMs');
      if (startup && details === 'deferred') {
        const directory = threads.map(({ threadMemory: _memory, ...summary }) => summary);
        return { payload: { threads: directory, ...startupCounts, detailsDeferred: true }, degraded: false };
      }
      const readStateStore = opts.readStateStore;
      if (readStateStore && messageStore && threads.length > 0) {
        const threadIds = threads.map((t) => t.id);
        const summaries = await readUntilAbort(
          'sidebar_unread_read',
          () =>
            readStateStore.getUnreadSummaries(
              userId,
              threadIds,
              messageStore,
              buildTiming?.measureUnread,
              buildReadOptions,
            ),
          buildSignal,
          buildStages,
        );
        if (!summaries || buildSignal?.aborted) return undefined;
        buildTiming?.mark('unreadReadMs');
        const summaryMap = new Map(summaries.map((s) => [s.threadId, s]));
        threads = threads.map((t) => {
          const s = summaryMap.get(t.id);
          return { ...t, unreadCount: s?.unreadCount ?? 0, hasUserMention: s?.hasUserMention ?? false };
        });
        buildTiming?.mark('unreadProjectMs');
      }
      const presenceResult =
        threads.length > 0
          ? await trackStage(buildStages, 'sidebar_presence', () =>
              composeSidebarPresenceWithStatus(threads, userId, opts.presenceSource),
            )
          : undefined;
      buildTiming?.mark('presenceMs');
      if (buildSignal?.aborted) return undefined;
      const response = {
        threads: threads.map((thread) =>
          projectThreadForListView(thread, 'sidebar', presenceResult?.presence.get(thread.id)),
        ),
        ...startupCounts,
      };
      buildTiming?.mark('dtoProjectMs');
      return { payload: response, degraded: presenceResult?.degraded === true };
    };

    if (isCanonicalSidebarSnapshot && sidebarCompositionStartedAt !== null && sidebarSignal) {
      const detailsDeferred = startup && details === 'deferred';
      const generationContext = {
        scope: startup ? ('startup' as const) : ('full' as const),
        details: detailsDeferred ? ('deferred' as const) : ('full' as const),
      };
      const generation = opts.sidebarSnapshotGeneration
        ? await readUntilAbort(
            'sidebar_generation',
            () =>
              opts.sidebarSnapshotGeneration!.readGeneration(userId, { ...generationContext, signal: sidebarSignal }),
            sidebarSignal,
          )
        : null;
      if (sidebarSignal.aborted) return reply.hijack();
      if (generation != null) {
        const cacheKey = SidebarSnapshotCoordinator.keyOf({
          userId,
          startup,
          detailsDeferred,
          activeThreadId,
        });
        const resolved = await sidebarSnapshotCoordinator.resolve({
          key: cacheKey,
          generation,
          signal: sidebarSignal,
          readGenerationAfter: (buildSignal) =>
            opts.sidebarSnapshotGeneration!.readGeneration(userId, { ...generationContext, signal: buildSignal }),
          build: async (buildSignal) => {
            const buildStartedAt = performance.now();
            const buildTiming = createSidebarCompositionTimer();
            const built = await buildCanonicalSidebarPayload(buildSignal, buildTiming, sidebarStages);
            if (!built || buildSignal.aborted) return undefined;
            return serializeCanonicalSidebarSnapshot(built.payload, buildStartedAt, buildTiming, {
              degraded: built.degraded,
            });
          },
        });
        if (!resolved || sidebarSignal.aborted) return reply.hijack();
        return sendPreparedSidebarSnapshot(request, reply, resolved.snapshot, sidebarCompositionStartedAt, {
          reused: resolved.reused,
        });
      }
      const built = await buildCanonicalSidebarPayload(sidebarSignal, sidebarTiming, sidebarStages);
      if (!built || sidebarSignal.aborted) return reply.hijack();
      return sendCanonicalSidebarSnapshot(request, reply, built.payload, sidebarCompositionStartedAt, sidebarTiming, {
        degraded: built.degraded,
      });
    }

    const sidebarReadOptions = sidebarSignal ? { signal: sidebarSignal } : undefined;
    const readUntilDisconnect = async <T>(stage: string, read: () => T | Promise<T>) =>
      readUntilAbort(stage, read, sidebarSignal);
    const resolveListProjectPath = createThreadProjectPathResolver();

    // F095 Phase D: Return soft-deleted threads when deleted=true
    if (showDeleted) {
      let deletedThreads = await mapThreadList(await threadStore.listDeleted(userId), async (thread) =>
        sanitizeThreadForResponse(await migrateRuntimeProjectPath(thread, threadStore, resolveListProjectPath), userId),
      );
      // F229: Apply the same concierge exclusion to the trash view.
      // Without this, a soft-deleted concierge thread appears in the default trash list;
      // after /api/concierge/thread creates a replacement and the old thread is restored,
      // two live concierge threads can exist for the same user.
      if (!includeConcierge) {
        deletedThreads = deletedThreads.filter((t) => !isConciergeThread(t));
      }
      return { threads: deletedThreads.map((thread) => projectThreadForListView(thread, view)) };
    }

    // Resolve the owner's one canonical concierge carrier before reading the
    // list. This also repairs a generated blank title without creating a thread.
    sidebarTiming?.mark('setupMs');
    const canonicalConciergeId = await readUntilDisconnect('sidebar_concierge', () =>
      opts.conciergeThreadService?.findThreadId(userId, sidebarReadOptions),
    );
    sidebarTiming?.mark('conciergeMs');
    if (sidebarSignal?.aborted) return reply.hijack();
    const migratedProjectPath = projectPath ? await resolveListProjectPath(projectPath) : undefined;
    if (projectPath && migratedProjectPath === null) return { threads: [] };
    const projectPathMatches =
      projectPath && migratedProjectPath
        ? await Promise.all(
            [...new Set([projectPath, migratedProjectPath])].map((path) => threadStore.listByProject(userId, path)),
          )
        : null;
    let threads = projectPathMatches
      ? [...new Map(projectPathMatches.flat().map((thread) => [thread.id, thread] as const)).values()]
      : await readUntilDisconnect('sidebar_thread_list', () => threadStore.list(userId, sidebarReadOptions));
    sidebarTiming?.mark('listMs');
    if (!threads || sidebarSignal?.aborted) return reply.hijack();
    if (canonicalConciergeId && !threads.some((thread) => thread.id === canonicalConciergeId)) {
      const canonical = await readUntilDisconnect('sidebar_concierge_attach', () =>
        threadStore.get(canonicalConciergeId, sidebarReadOptions),
      );
      if (sidebarSignal?.aborted) return reply.hijack();
      if (
        canonical &&
        !canonical.deletedAt &&
        (!projectPath || canonical.projectPath === migratedProjectPath || canonical.projectPath === projectPath)
      )
        threads.push(canonical);
    }
    sidebarTiming?.mark('conciergeAttachMs');
    if (
      view === 'sidebar' &&
      threads.some((thread) => thread.threadMetadata?.storageArchive?.at) &&
      (await opts.archiveAvailable?.(userId))
    ) {
      threads = threads.filter((thread) => !thread.threadMetadata?.storageArchive?.at);
    }
    const isVisible = (thread: Thread) =>
      !isConciergeThread(thread) ||
      thread.id === canonicalConciergeId ||
      (includeConcierge && thread.createdBy === userId);
    let startupCounts: { hasOlderThreads: boolean; olderThreadCount: number; totalThreadCount: number } | undefined;
    if (startup) {
      // Keep every persisted pin and the linked conversation. Only the selected rows need migration and unread reads.
      const visible = threads.filter(isVisible);
      let recent = 32;
      threads = visible.filter(
        (thread) =>
          thread.pinned ||
          thread.favorited ||
          thread.systemKind != null ||
          thread.id === 'default' ||
          thread.id === activeThreadId ||
          thread.id === canonicalConciergeId ||
          recent-- > 0,
      );
      const olderThreadCount = Math.max(0, visible.length - threads.length);
      startupCounts = { hasOlderThreads: olderThreadCount > 0, olderThreadCount, totalThreadCount: visible.length };
    }
    const threadsToMigrate = threads;
    threads = await trackStage(sidebarStages, 'sidebar_path_migration', () =>
      mapThreadList(threadsToMigrate, async (thread) => {
        if (sidebarSignal?.aborted) return thread;
        return sanitizeThreadForResponse(
          await migrateRuntimeProjectPath(thread, threadStore, resolveListProjectPath),
          userId,
        );
      }),
    );
    sidebarTiming?.mark('pathMigrationMs');
    if (sidebarSignal?.aborted) return reply.hijack();

    // Keep only this owner's canonical concierge carrier discoverable. Stale
    // same-kind orphans cannot become duplicate history entries.
    if (!startup) threads = threads.filter(isVisible);

    // F058 Phase G: Match threads by feature IDs in titles
    if (featureIds) {
      const ids = featureIds
        .split(',')
        .map((id) => id.trim().toLowerCase())
        .filter((id) => /^f\d{2,4}$/i.test(id));
      if (ids.length > 50) {
        reply.status(400);
        return { error: 'Too many featureIds (max 50)' };
      }
      if (ids.length > 0) {
        // Build fuzzy regex per feature ID:
        // f066 matches: f066, f66, F 066, feat66, feat 066, feature66, feature 066, etc.
        const patternsByCanonical = new Map<string, RegExp>();
        for (const fid of ids) {
          const num = Number.parseInt(fid.slice(1), 10);
          // (?:f(?:eat(?:ure)?)?) matches: f, feat, feature
          // \s* allows optional space between prefix and number
          // 0* allows optional leading zeros
          // (?!\d) prevents matching f661 when looking for f66
          patternsByCanonical.set(fid.toUpperCase(), new RegExp(`(?:f(?:eat(?:ure)?)?)\\s*0*${num}(?!\\d)`, 'i'));
        }
        const threadsByFeature: Record<
          string,
          Array<{ id: string; title: string | null; lastActiveAt: number; participants: CatId[] }>
        > = {};
        for (const thread of threads) {
          const title = thread.title ?? '';
          for (const [canonical, pattern] of patternsByCanonical) {
            if (pattern.test(title)) {
              const arr = threadsByFeature[canonical] ?? [];
              arr.push({
                id: thread.id,
                title: thread.title,
                lastActiveAt: thread.lastActiveAt,
                participants: thread.participants,
              });
              threadsByFeature[canonical] = arr;
            }
          }
        }
        return { threadsByFeature };
      }
    }

    const requestedBacklogIds = backlogItemIds
      ? new Set(
          backlogItemIds
            .split(',')
            .map((id) => id.trim())
            .filter((id) => id.length > 0),
        )
      : null;

    if (requestedBacklogIds && requestedBacklogIds.size > 50) {
      reply.status(400);
      return { error: 'Too many backlogItemIds (max 50)' };
    }

    if (requestedBacklogIds && requestedBacklogIds.size > 0) {
      threads = threads.filter((thread) => {
        const linkedBacklogId = thread.backlogItemId;
        return !!linkedBacklogId && requestedBacklogIds.has(linkedBacklogId);
      });
    } else if (hasBacklogItemId === true) {
      threads = threads.filter((thread) => !!thread.backlogItemId);
    }

    if (q) {
      const needle = q.toLowerCase();
      threads = threads.filter((thread) => {
        const title = (thread.title ?? '').toLowerCase();
        const fallback = (thread.id === 'default' ? '大厅' : '未命名对话').toLowerCase();
        const project = (thread.projectPath ?? '').toLowerCase();
        return title.includes(needle) || fallback.includes(needle) || project.includes(needle) || thread.id === q;
      });
    }

    // F069: Hydrate unread summaries from read state store
    sidebarTiming?.mark('filterMs');
    if (startup && details === 'deferred' && sidebarCompositionStartedAt !== null) {
      const directory = threads.map(({ threadMemory: _memory, ...summary }) => summary);
      return sendCanonicalSidebarSnapshot(
        request,
        reply,
        { threads: directory, ...startupCounts, detailsDeferred: true },
        sidebarCompositionStartedAt,
        sidebarTiming,
      );
    }
    const readStateStore = opts.readStateStore;
    if (readStateStore && messageStore && threads.length > 0) {
      const threadIds = threads.map((t) => t.id);
      const summaries = await readUntilDisconnect('sidebar_unread_read', () =>
        readStateStore.getUnreadSummaries(
          userId,
          threadIds,
          messageStore,
          sidebarTiming?.measureUnread,
          sidebarReadOptions,
        ),
      );
      if (!summaries || sidebarSignal?.aborted) return reply.hijack();
      sidebarTiming?.mark('unreadReadMs');
      const summaryMap = new Map(summaries.map((s) => [s.threadId, s]));
      threads = threads.map((t) => {
        const s = summaryMap.get(t.id);
        return { ...t, unreadCount: s?.unreadCount ?? 0, hasUserMention: s?.hasUserMention ?? false };
      });
      sidebarTiming?.mark('unreadProjectMs');
    }

    // F297 Phase B (AC-B4): Sidebar snapshot 必须自带 C10 presence，
    // 否则浏览器只能自己 fold runtime 事件——那正是 F5 才恢复真相的根因。
    const presenceByThread =
      view === 'sidebar' && threads.length > 0
        ? await trackStage(sidebarStages, 'sidebar_presence', () =>
            composeSidebarPresence(threads, userId, opts.presenceSource),
          )
        : undefined;
    sidebarTiming?.mark('presenceMs');
    if (sidebarSignal?.aborted) return reply.hijack();

    const response = {
      threads: threads.map((thread) => projectThreadForListView(thread, view, presenceByThread?.get(thread.id))),
      ...startupCounts,
    };
    sidebarTiming?.mark('dtoProjectMs');
    if (sidebarCompositionStartedAt !== null) {
      return sendCanonicalSidebarSnapshot(request, reply, response, sidebarCompositionStartedAt, sidebarTiming);
    }
    return response;
  });

  // GET /api/threads/:id - 获取对话详情
  // F277: relation membership is a separate read model from F297 Sidebar rows.
  // Keep this route before `/:id` so "relations" cannot be captured as a thread id.
  app.get('/api/threads/relations', async (request, reply) => {
    const userId = resolveUserId(request, { defaultUserId: 'default-user' });
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required (session cookie or X-Cat-Cafe-User header)' };
    }
    const threads = await threadStore.list(userId);
    return projectThreadRelations(threads);
  });

  app.get('/api/threads/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const thread = await threadStore.get(id);
    if (!thread) {
      reply.status(404);
      return { error: 'Thread not found' };
    }
    const userId = resolveUserId(request, { defaultUserId: 'default-user' }) ?? 'default-user';
    if (isConciergeThread(thread)) {
      const canonicalId = await opts.conciergeThreadService?.findThreadId(userId);
      if (thread.createdBy !== userId && canonicalId !== id) {
        reply.status(404);
        return { error: 'Thread not found' };
      }
    }
    return sanitizeThreadForResponse(
      await migrateRuntimeProjectPath((await threadStore.get(id)) ?? thread, threadStore),
      userId,
    );
  });

  // F254 Phase E: rebuildable Hub projection for F5/reconnect recovery.
  // PATCH /api/threads/:id - 更新标题/置顶/收藏
  app.patch('/api/threads/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parseResult = updateThreadSchema.safeParse(request.body);
    if (!parseResult.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parseResult.error.issues };
    }

    const thread = await threadStore.get(id);
    if (!thread || thread.deletedAt) {
      reply.status(404);
      return { error: 'Thread not found' };
    }
    const patchUserId = resolveUserId(request, { defaultUserId: 'default-user' }) ?? 'default-user';
    if (isConciergeThread(thread) && thread.createdBy !== patchUserId) {
      const canonicalId = await opts.conciergeThreadService?.findThreadId(patchUserId);
      if (canonicalId !== id) {
        reply.status(404);
        return { error: 'Thread not found' };
      }
    }

    const {
      title,
      pinned,
      favorited,
      backlogItemId,
      thinkingMode,
      preferredCats,
      routingPolicy,
      voiceMode,
      bootcampState,
      bubbleThinking,
      bubbleCli,
      preferredWorkspaceMode,
      labels,
    } = parseResult.data;
    // Feature association is owner-only and validated before ANY mutation so a
    // combined PATCH cannot partially apply title/pin when the Feature is invalid.
    if (backlogItemId !== undefined) {
      if (thread.createdBy !== patchUserId) {
        reply.status(404);
        return { error: 'Thread not found' };
      }
      if (backlogItemId !== null) {
        if (!opts.backlogStore) {
          reply.status(503);
          return { error: 'Backlog store unavailable' };
        }
        const item = await opts.backlogStore.get(backlogItemId, patchUserId);
        if (!item) {
          reply.status(400);
          return { error: 'Invalid backlogItemId: backlog item not found or not owned by user' };
        }
      }
    }
    if (title !== undefined) {
      await threadStore.updateTitle(id, title);
      try {
        const owner = resolveStrictUserId(request);
        if (owner) await opts.observeThreadIndex?.({ threadId: id, userId: owner });
      } catch (err) {
        log.warn({ err, threadId: id }, 'failed to mark thread evidence dirty after title update');
      }
    }
    if (pinned !== undefined) await threadStore.updatePin(id, pinned);
    if (favorited !== undefined) await threadStore.updateFavorite(id, favorited);
    if (backlogItemId !== undefined) {
      await threadStore.updateBacklogItem(id, backlogItemId);
      try {
        const owner = resolveStrictUserId(request);
        if (owner) await opts.observeThreadIndex?.({ threadId: id, userId: owner, immediate: true });
      } catch (err) {
        log.warn({ err, threadId: id }, 'failed to refresh thread evidence index after Feature update');
      }
    }
    if (thinkingMode !== undefined) await threadStore.updateThinkingMode(id, thinkingMode);
    if (preferredCats !== undefined) await threadStore.updatePreferredCats(id, preferredCats as CatId[]);
    if (routingPolicy !== undefined) {
      await threadStore.updateRoutingPolicy(id, routingPolicy as ThreadRoutingPolicyV1 | null);
    }
    if (voiceMode !== undefined) await threadStore.updateVoiceMode(id, voiceMode);
    if (bootcampState !== undefined) {
      await threadStore.updateBootcampState(id, bootcampState as BootcampStateV1 | null);
    }
    if (bubbleThinking !== undefined) await threadStore.updateBubbleDisplay(id, 'bubbleThinking', bubbleThinking);
    if (bubbleCli !== undefined) await threadStore.updateBubbleDisplay(id, 'bubbleCli', bubbleCli);
    if (preferredWorkspaceMode !== undefined) {
      await threadStore.updatePreferredWorkspaceMode(id, preferredWorkspaceMode);
    }
    if (labels !== undefined) {
      if (labels.length > 0 && opts.labelStore) {
        const userId = resolveUserId(request) ?? 'default-user';
        const userLabels = await opts.labelStore.list(userId);
        const validIds = new Set(userLabels.map((l) => l.id));
        const invalid = labels.filter((lid) => !validIds.has(lid));
        if (invalid.length > 0) {
          reply.status(400);
          return { error: 'Invalid label IDs', invalidIds: invalid };
        }
      }
      await threadStore.updateLabels(id, labels);
    }

    const updated = await threadStore.get(id);
    if (!updated) {
      reply.status(404);
      return { error: 'Thread not found' };
    }
    return sanitizeThreadForResponse(updated, patchUserId);
  });

  // ─── F247 AC-B1c-1: cloudCatBindings owner-only endpoints ───
  //
  // Per KD-20 / KD-21, these are owner-only operational sidecar endpoints. The same
  // data MUST NOT leak through the default `GET /api/threads/:id` (stripped by
  // `sanitizeThreadForResponse`) nor through `get_thread_context` / thread export /
  // cross-post / memory index paths (see AC-B1c-8 privacy fixtures).

  const cloudBindingPatchSchema = z
    .object({
      catId: catIdSchema(),
      /** ChatGPT chat URL — must match CHATGPT_CHAT_URL_REGEX. `null` clears the binding. */
      chatUrl: z
        .union([
          z.string().regex(CHATGPT_CHAT_URL_REGEX, 'chatUrl must be canonical https://chatgpt.com/c/<id>'),
          z.null(),
        ])
        .nullable(),
    })
    .strict();

  // GET /api/threads/:id/cloud-bindings — STRICT user-owned only.
  // Returns `{ bindings: Record<catId, chatUrl> }`. Empty object when no bindings.
  //
  // Auth model (R3-hardened defense-in-depth):
  //   1. resolveStrictUserId: session cookie / non-browser header only. null → 401.
  //   2. Reserved-identity reject: `system` / `scheduler` literals MUST NOT acquire
  //      ownership via `x-cat-cafe-user` header. These are internal-only emitters
  //      (orchestrator messages, scheduled tasks); accepting them as user-supplied
  //      identity would let any non-browser caller spoof system owners.
  //   3. System-thread reject: cloud bindings are user-owned operational sidecar;
  //      system threads (default lobby / connector hub / eval domain / etc.) have
  //      no user-owner semantics for this feature → 403 (NOT 404, so the caller
  //      knows the thread exists but the endpoint is N/A).
  //   4. Strict literal owner match: `thread.createdBy === userId`.
  //
  // History:
  //   - R0: `resolveUserId(... defaultUserId: 'default-user')` + `createdBy === 'system'`
  //         exemption (copied from reveal endpoint) → ANYONE could read system thread
  //         bindings, even un-authed (gpt52 R2 P0).
  //   - R1: strict resolver only, but `x-cat-cafe-user: system` header still spoofed
  //         system owner on system threads (gpt52 R3 P0). Codified by a wishful test.
  //   - R2 (here): reject reserved identities at auth layer + reject system-owned
  //         threads at thread layer → no spoof path remains. Echoes F077 R9 fix
  //         pattern + F24 P1-3 reserved-identity discipline.
  app.get<{ Params: { id: string } }>('/api/threads/:id/cloud-bindings', async (request, reply) => {
    const { id } = request.params;
    const userId = resolveStrictUserId(request);
    if (!userId) {
      reply.status(401);
      return { error: 'Authentication required' };
    }
    if (SYSTEM_USER_IDS.has(userId)) {
      // Reserved internal identity cannot be acquired through user-facing endpoints.
      reply.status(401);
      return { error: 'Reserved internal identity cannot be used' };
    }
    const thread = await threadStore.get(id);
    if (!thread || thread.deletedAt) {
      reply.status(404);
      return { error: 'Thread not found' };
    }
    if (SYSTEM_USER_IDS.has(thread.createdBy)) {
      // System threads have no user-owner semantics for cloud bindings.
      reply.status(403);
      return { error: 'Cloud cat bindings are not supported on system-owned threads' };
    }
    if (thread.createdBy !== userId) {
      reply.status(403);
      return { error: 'Only the thread owner can read cloud cat bindings' };
    }
    const bindings = await threadStore.getCloudCatBindings(id);
    // F202 h3c-2: which cat's binding is the thread's ChatGPT conversation is the Host's answer, not
    // a fixed id — the panel lists the binding of the configured cloud cat, and none when the
    // provider has no cat or several.
    // The contract provider each cloud cat converses through: a client draws a cat's conversation
    // choice by provider, without knowing the Host's cat → provider table.
    const providers: Record<string, CloudConversationProvider> = {};
    for (const catId of Object.keys(catRegistry.getAllConfigs())) {
      const provider = cloudConversationProviderOf(catRegistry, catId);
      if (provider) providers[catId] = provider;
    }
    return { bindings, cloudCat: resolveCloudConversationCat(catRegistry, 'chatgpt'), providers };
  });

  // PATCH /api/threads/:id/cloud-bindings — STRICT user-owned only.
  // Body: `{ catId: string, chatUrl: string | null }`. `chatUrl=null` clears the catId binding.
  // URL must match CHATGPT_CHAT_URL_REGEX (AC-B1c-11). Returns `{ bindings: ... }` post-update.
  //
  // Auth model: same 4 layers as GET (strict resolver / reserved-identity reject /
  // system-thread reject / literal owner match). See GET doc above for history.
  //
  // F202 h3c-1: every refusal carries a `CloudBindingRefusal` code, and only these checks — all made
  // before the write — send one. A client reads such a refusal as "nothing was written"; any other
  // failure leaves the outcome unknown, and the client reads the binding back.
  app.patch<{ Params: { id: string } }>('/api/threads/:id/cloud-bindings', async (request, reply) => {
    const { id } = request.params;
    const userId = resolveStrictUserId(request);
    if (!userId) {
      reply.status(401);
      return { error: 'Authentication required', code: 'CLOUD_BINDING_AUTH_REQUIRED' satisfies CloudBindingRefusal };
    }
    if (SYSTEM_USER_IDS.has(userId)) {
      reply.status(401);
      return {
        error: 'Reserved internal identity cannot be used',
        code: 'CLOUD_BINDING_RESERVED_IDENTITY' satisfies CloudBindingRefusal,
      };
    }
    const parseResult = cloudBindingPatchSchema.safeParse(request.body);
    if (!parseResult.success) {
      reply.status(400);
      return {
        error: 'Invalid request body',
        code: 'CLOUD_BINDING_INVALID_BODY' satisfies CloudBindingRefusal,
        details: parseResult.error.issues,
      };
    }
    const thread = await threadStore.get(id);
    if (!thread || thread.deletedAt) {
      reply.status(404);
      return { error: 'Thread not found', code: 'CLOUD_BINDING_THREAD_NOT_FOUND' satisfies CloudBindingRefusal };
    }
    if (SYSTEM_USER_IDS.has(thread.createdBy)) {
      reply.status(403);
      return {
        error: 'Cloud cat bindings are not supported on system-owned threads',
        code: 'CLOUD_BINDING_SYSTEM_THREAD' satisfies CloudBindingRefusal,
      };
    }
    if (thread.createdBy !== userId) {
      reply.status(403);
      return {
        error: 'Only the thread owner can update cloud cat bindings',
        code: 'CLOUD_BINDING_NOT_OWNER' satisfies CloudBindingRefusal,
      };
    }
    const { catId, chatUrl } = parseResult.data;
    await threadStore.updateCloudCatBinding(id, catId as CatId, chatUrl);
    const bindings = await threadStore.getCloudCatBindings(id);
    return { bindings };
  });

  app.post('/api/threads/storage-lifecycle', async (request, reply) => {
    const { sessionUserId: owner, sessionBindingId, assertSessionCurrent } = request;
    if (!owner || !sessionBindingId || !assertSessionCurrent || SYSTEM_USER_IDS.has(owner))
      return reply.code(401).send({ error: 'Authenticated browser session required' });
    if (!opts.threadStorageLifecycle || owner !== opts.threadStorageLifecycleOwner || !request.sessionIsLocalOwner) {
      return reply.code(404).send({ error: 'Conversation storage lifecycle unavailable' });
    }
    const result = await opts.threadStorageLifecycle(request.body, {
      owner,
      instanceId: `host-thread-route:${sessionBindingId}`,
      assertCurrent: async () => assertSessionCurrent(),
    });
    if ('reason' in result && result.reason) {
      return reply.code(result.reason === 'invalid-request' ? 400 : 409).send({
        error: 'Cannot complete conversation storage operation',
        code: result.reason,
      });
    }
    return result;
  });

  // DELETE /api/threads/:id - 删除对话 (with cascade delete)
  app.delete('/api/threads/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const userId = resolveStrictUserId(request);
    if (!userId || SYSTEM_USER_IDS.has(userId)) return reply.code(401).send({ error: 'Authentication required' });

    // Protect active invocations from deletion (#35)
    // Atomic: guardDelete checks has() + marks "deleting" in one synchronous tick.
    // While guard is held, start() returns pre-aborted controller for this thread.
    const guard = opts.invocationTracker?.guardDelete(id);
    // Also check multi-mention dispatches (P1-2: they run outside InvocationTracker)
    const hasMMDispatches = getMultiMentionOrchestrator().hasActiveDispatches(id);
    if ((guard && !guard.acquired) || hasMMDispatches) {
      if (guard?.acquired) guard.release(); // Release tracker guard if we're blocking on MM
      reply.status(409);
      return {
        error: '猫猫正在工作中',
        detail: '请等待猫猫完成当前任务后再删除对话',
        code: 'ACTIVE_INVOCATION',
      };
    }

    try {
      const thread = await threadStore.get(id);
      if (thread && thread.createdBy !== userId && !SYSTEM_USER_IDS.has(thread.createdBy))
        return reply.code(403).send({ error: 'Only the thread owner can delete it' });

      // F095 Phase G + F192 livefix: Protect system threads from casual deletion.
      // Requires explicit ?force=true query param to proceed.
      if (thread?.systemKind) {
        const { force } = request.query as { force?: string };
        if (force !== 'true') {
          reply.status(403);
          return {
            error: 'System thread protected',
            detail: '系统级 thread 需要确认才能删除',
            code: 'SYSTEM_THREAD_PROTECTED',
          };
        }
      }

      // F095 Phase D: Soft-delete instead of hard delete — data preserved for trash bin
      request.assertSessionCurrent?.();
      const deleted = await threadStore.softDelete(id);
      if (!deleted) {
        reply.status(400);
        return { error: 'Cannot delete this thread' };
      }

      recordThreadSoftDelete(opts, id, thread, userId);

      reply.status(204);
      return;
    } finally {
      guard?.release();
    }
  });

  // F095 Phase D: POST /api/threads/:id/restore — restore a soft-deleted thread
  app.post<{ Params: { id: string } }>('/api/threads/:id/restore', async (request, reply) => {
    const { id } = request.params;
    const restoreUserId = resolveStrictUserId(request);
    if (!restoreUserId || SYSTEM_USER_IDS.has(restoreUserId)) {
      return reply.code(401).send({ error: 'Authentication required' });
    }
    const thread = await threadStore.get(id);
    if (!thread) {
      reply.status(404);
      return { error: 'Thread not found' };
    }
    if (thread.createdBy !== restoreUserId) {
      return reply.code(403).send({ error: 'Only the thread owner can restore it' });
    }

    if (isConciergeThread(thread)) {
      reply.status(400);
      return {
        error: 'Concierge threads cannot be restored through the generic trash endpoint; use /api/concierge/thread',
      };
    }

    const linked = await opts.threadStorageLifecycle?.restoreLinked(id, thread.createdBy, restoreUserId);
    if (linked?.reason) {
      reply.status(linked.reason === 'thread-unavailable' ? 403 : 409);
      return { error: 'Cannot restore linked conversation storage', code: linked.reason };
    }
    const restored = linked || (await threadStore.restore(id));
    if (!restored) {
      reply.status(400);
      return { error: 'Thread is not deleted' };
    }

    const updated = await threadStore.get(id);
    if (!updated) return { error: 'Thread not found after restore' };
    return sanitizeThreadForResponse(updated, restoreUserId);
  });

  // F045: GET /api/threads/:threadId/task-progress — task progress snapshot for page refresh persistence
  app.get<{ Params: { threadId: string } }>('/api/threads/:threadId/task-progress', async (request, reply) => {
    const userId = resolveUserId(request, {});
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }

    const { threadId } = request.params;
    const thread = await threadStore.get(threadId);
    if (!thread) {
      reply.status(404);
      return { error: 'Thread not found' };
    }

    if (thread.createdBy !== userId && thread.createdBy !== 'system') {
      reply.status(403);
      return { error: 'Access denied' };
    }

    const snapshot = taskProgressStore ? await taskProgressStore.getThreadSnapshots(threadId) : {};
    return { threadId, taskProgress: snapshot };
  });

  const worksMessageScans = new Map<
    string,
    {
      expiresAt: number;
      read: Promise<{ artifacts: ThreadArtifactDTO[]; receipts: AppliedWorkspaceReceiptMessage[] }>;
    }
  >();

  // F232: GET /api/threads/:threadId/artifacts — aggregate thread products (rich blocks + PR tasks + file ledger)
  app.get<{ Params: { threadId: string } }>('/api/threads/:threadId/artifacts', async (request, reply) => {
    const userId = resolveUserId(request, {});
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }
    const rawQuery = request.query as Record<string, unknown>;
    const worksView = Object.hasOwn(rawQuery, 'view');
    if (worksView && !worksQuerySchema.safeParse(rawQuery).success)
      return reply.code(400).send({ error: 'Invalid works view query' });

    const { threadId } = request.params;
    const thread = await threadStore.get(threadId);
    if (!thread) {
      reply.status(404);
      return { error: 'Thread not found' };
    }

    if (thread.createdBy !== userId && thread.createdBy !== 'system') {
      reply.status(403);
      return { error: 'Access denied' };
    }

    return observeThreadArtifactRead(request.log, async (measure, recordWorkRead) => {
      // Scan complete publication history, retiring raw message pages after both projections.
      const readLinked = worksView ? workspaceLinkReader(request, userId) : undefined;
      const readMessages = async () => {
        const receipts: AppliedWorkspaceReceiptMessage[] = [];
        const artifacts = messageStore
          ? await collectThreadMessageArtifacts(
              messageStore,
              threadId,
              userId,
              (page) => receipts.push(...projectAppliedWorkspaceReceipts(page)),
              worksView,
              readLinked,
            )
          : [];
        return { artifacts, receipts };
      };
      const { artifacts: messageArtifacts, receipts } = await measure('messages', () => {
        if (!worksView) return readMessages();
        const key = JSON.stringify([
          userId,
          threadId,
          Boolean(readLinked),
          thread.lastActiveAt,
          recentWorkReadGeneration(),
        ]);
        const cached = worksMessageScans.get(key);
        if (cached && cached.expiresAt > Date.now()) return cached.read;
        const pending = { expiresAt: Infinity, read: readMessages() };
        worksMessageScans.delete(key);
        if (worksMessageScans.size >= 64) {
          const oldest = worksMessageScans.keys().next();
          if (!oldest.done) worksMessageScans.delete(oldest.value);
        }
        worksMessageScans.set(key, pending);
        void pending.read.then(
          () => {
            // The key already carries thread.lastActiveAt and recentWorkReadGeneration(), so a
            // longer retention cannot serve a stale projection. Three seconds expired part-way
            // through ordinary workbench switching and re-ran the whole message scan each time.
            pending.expiresAt = Date.now() + 30_000;
          },
          () => {
            if (worksMessageScans.get(key) === pending) worksMessageScans.delete(key);
          },
        );
        return pending.read;
      });
      const allTasks = taskStore ? await measure('tasks', () => taskStore.listByThread(threadId)) : [];
      // F232 P1 (cloud review): system thread（createdBy='system'，shared default thread）任何认证用户
      // 都通过上面的 access guard，但 PR tracking task 带注册者 userId（user-specific）。必须按 userId 过滤，
      // 否则 shared system thread 上 Alice 会看到 Bob 的 PR titles/refs。消息分页已按 userId scoped；ledger 是 thread 级产物记录（updatedBy=cat/'user'，非
      // user 私有数据），无需过滤。
      const prTasks = worksView
        ? threadWorksPrs(allTasks, userId, thread.createdBy)
        : allTasks.filter((t) => t.kind === 'pr_tracking' && t.userId === userId);
      const mem = worksView ? null : await measure('memory', () => threadStore.getThreadMemory(threadId));
      // P1 fix (砚砚 review): ledger 含 file/plan/feature-doc 文档产物（F148 类型），不止 file；都映射为面板 file 类，不静默丢
      const persistedFileLedger = (mem?.recentArtifacts ?? []).filter(
        (a) => a.type === 'file' || a.type === 'plan' || a.type === 'feature-doc',
      );
      const liveFileLedger = worksView
        ? []
        : await measure('liveFiles', () =>
            collectLiveFileLedger(opts.sessionChainStore, opts.transcriptWriter, threadId, userId),
          );
      const fileLedger = [...persistedFileLedger, ...liveFileLedger];
      const acceptedFiles = await measure('acceptedFiles', () =>
        readAcceptedWorkspaceArtifacts(opts.acceptedWorkspaceArtifacts, userId, threadId, receipts),
      );
      // Keep the owner scope open across both reads: its final manifest and
      // authorization fence must follow title completion, as in the serial path.
      const artifacts = await withIndependentWorksRead(
        worksView ? opts.artifactWorkLineage?.independent : undefined,
        userId,
        async (independentWorks) => {
          const reads = await Promise.allSettled([
            measure('prTitles', () =>
              readArtifactPrTitles(
                aggregateProjectedThreadArtifacts({
                  messageArtifacts: [...messageArtifacts, ...acceptedFiles.artifacts],
                  prTasks,
                  fileLedger: worksView ? [] : fileLedger,
                }),
                worksView ? (opts.prTitleReader ?? pluginPrTitleReader(app, request)) : undefined,
              ),
            ),
            worksView
              ? measure('independentWorks', () => readIndependentThreadWorks(independentWorks, userId, threadId))
              : Promise.resolve([]),
          ]);
          const combined: ThreadArtifactDTO[] = [];
          for (const read of reads) {
            if (read.status === 'rejected') throw read.reason;
            combined.push(...read.value);
          }
          return combined;
        },
        recordWorkRead,
      );
      const projected = await measure('lineage', () =>
        projectGlobalArtifactWorkLineage(
          opts.artifactWorkLineage,
          userId,
          artifacts.map((artifact) => ({ ...artifact, threadId, threadTitle: thread.title ?? '' })),
        ),
      );
      return {
        threadId,
        artifacts: projected.artifacts.map(
          ({ threadId: _threadId, threadTitle: _threadTitle, ...artifact }) => artifact,
        ),
        workLineage: projected.workLineage,
        ...(worksView
          ? {
              view: 'works',
              total: projectThreadWorks(projected.artifacts, projected.workLineage === 'resolved').length,
              complete: !!messageStore && !!taskStore && acceptedFiles.complete,
            }
          : {}),
      };
    });
  });

  // F232 PR-A: GET /api/threads/:threadId/artifacts/:messageId/blocks/:blockId — read one html_widget.
  // Same identity, thread admission and message visibility as the catalogue route directly above;
  // a block the catalogue lists must be readable, and a block it cannot list must not be.
  app.get<{ Params: { threadId: string; messageId: string; blockId: string } }>(
    '/api/threads/:threadId/artifacts/:messageId/blocks/:blockId',
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const userId = resolveUserId(request, {});
      if (!userId) {
        reply.status(401);
        return { error: 'Identity required' };
      }
      const { threadId, messageId, blockId } = request.params;
      const thread = await threadStore.get(threadId);
      if (!thread) {
        reply.status(404);
        return { error: 'Thread not found' };
      }
      if (thread.createdBy !== userId && thread.createdBy !== 'system') {
        reply.status(403);
        return { error: 'Access denied' };
      }
      const message = messageStore ? await messageStore.getById(messageId) : null;
      // One response for "not this thread", "not visible to you" and "no such block":
      // never leak whether the message exists outside the catalogue.
      if (!message || message.threadId !== threadId || !isThreadMessageVisibleToViewer(message, userId)) {
        reply.status(404);
        return { error: 'widget_block_unavailable' };
      }
      const block = (message.extra?.rich?.blocks ?? []).find((candidate) => candidate.id === blockId);
      if (!block || block.kind !== 'html_widget') {
        reply.status(404);
        return { error: 'widget_block_unavailable' };
      }
      return {
        threadId,
        messageId,
        block: {
          id: block.id,
          kind: block.kind,
          v: block.v,
          html: block.html,
          ...(block.title === undefined ? {} : { title: block.title }),
          ...(block.height === undefined ? {} : { height: block.height }),
        },
      };
    },
  );

  // F232 Phase B: GET /api/artifacts — global artifact aggregation across all user threads (AC-B1, AC-B2).
  // Projects each historical page, reusing the full Phase A artifact aggregation contract.
  app.get('/api/artifacts', async (request, reply) => {
    const userId = resolveUserId(request, {});
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }

    const rawQuery = request.query as Record<string, unknown>;
    if (Object.hasOwn(rawQuery, 'view') && rawQuery.view !== 'works') {
      const parsed = recentWorksQuerySchema.safeParse(rawQuery);
      if (!parsed.success) {
        reply.status(400);
        return { error: 'Invalid recent works query' };
      }
      return readRecentWorksView({
        userId,
        limit: parsed.data.limit,
        projectId: parsed.data.projectId,
        cacheView: true,
        threadStore,
        messageStore,
        independent: opts.artifactWorkLineage?.independent,
        readLinked: workspaceLinkReader(request, userId),
        onHistoryReady: () =>
          opts.socketManager?.emitToUser(userId, 'entrusted_work_projection_invalidated', {
            ownerUserId: userId,
            reason: 'works_changed',
          }),
        resolveLineage: (artifacts) => projectGlobalArtifactWorkLineage(opts.artifactWorkLineage, userId, artifacts),
        readAccepted: (threadId, messages) =>
          readAcceptedWorkspaceArtifacts(
            opts.acceptedWorkspaceArtifacts,
            userId,
            threadId,
            projectAppliedWorkspaceReceipts(messages),
          ),
      });
    }

    return withIndependentWorksRead(opts.artifactWorkLineage?.independent, userId, async (independentWorks) => {
      if (rawQuery.view === 'works' && rawQuery.read === 'pages') {
        const query = pagedWorksQuerySchema.safeParse(rawQuery);
        if (!query.success) return reply.code(400).send({ error: 'Invalid paged works query' });
        const started = performance.now();
        try {
          const page = await readGlobalWorksPage({
            userId,
            cursor: query.data.cursor,
            threads: await threadStore.list(userId),
            messages: messageStore,
            tasks: taskStore,
            readLinked: workspaceLinkReader(request, userId),
            accepted: async (threadId, messages) => {
              const result = await readAcceptedWorkspaceArtifacts(
                opts.acceptedWorkspaceArtifacts,
                userId,
                threadId,
                projectAppliedWorkspaceReceipts(messages),
              );
              if (!result.complete) throw new WorksPageError('Accepted work source unavailable', 503);
              return result.artifacts;
            },
            ...(independentWorks
              ? {
                  ownedWorks: (threadId: string, after?: string, snapshot?: string) =>
                    independentWorks.readThread({ ownerUserId: userId, threadId, after, snapshot }),
                }
              : {}),
          });
          const artifacts = await readArtifactPrTitles(page.artifacts, opts.prTitleReader);
          const projected = await projectGlobalArtifactWorkLineage(opts.artifactWorkLineage, userId, artifacts);
          request.log.info(
            { worksPage: { ...page.cost, durationMs: performance.now() - started, complete: page.complete } },
            'Bounded global works page',
          );
          return {
            artifacts: projected.artifacts,
            workLineage: projected.workLineage,
            pageTotal: projected.artifacts.length,
            view: 'works',
            complete: page.complete,
            ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
          };
        } catch (error) {
          if (error instanceof WorksPageError) return reply.code(error.statusCode).send({ error: error.message });
          throw error;
        }
      }
      const worksView = rawQuery.view === 'works';
      if (worksView && !worksQuerySchema.safeParse(rawQuery).success)
        return reply.code(400).send({ error: 'Invalid works view query' });

      const userThreads = await threadStore.list(userId);
      const readLinked = worksView ? workspaceLinkReader(request, userId) : undefined;

      // Bound raw-message reads while retaining the original thread order for equal-time ties.
      const perThread = new Array<GlobalArtifactDTO[]>(userThreads.length);
      const threadEntries = userThreads.entries();
      let scanFailed = false;
      let worksComplete = !!messageStore && !!taskStore;
      const workers = Array.from({ length: Math.min(4, userThreads.length) }, async () => {
        for (const [index, thread] of threadEntries) {
          if (scanFailed) break;
          try {
            const receipts: AppliedWorkspaceReceiptMessage[] = [];
            const messageArtifacts = messageStore
              ? await collectThreadMessageArtifacts(
                  messageStore,
                  thread.id,
                  userId,
                  (page) => receipts.push(...projectAppliedWorkspaceReceipts(page)),
                  worksView,
                  readLinked,
                )
              : [];
            const acceptedFiles = await readAcceptedWorkspaceArtifacts(
              opts.acceptedWorkspaceArtifacts,
              userId,
              thread.id,
              receipts,
            );
            if (!acceptedFiles.complete) worksComplete = false;
            const allTasks = taskStore ? await taskStore.listByThread(thread.id) : [];
            const prTasks = worksView
              ? threadWorksPrs(allTasks, userId, thread.createdBy)
              : allTasks.filter((t) => t.kind === 'pr_tracking' && t.userId === userId);
            const mem = worksView ? null : await threadStore.getThreadMemory(thread.id);
            const fileLedger = (mem?.recentArtifacts ?? []).filter(
              (a) => a.type === 'file' || a.type === 'plan' || a.type === 'feature-doc',
            );
            const artifacts = aggregateProjectedThreadArtifacts({
              messageArtifacts: [...messageArtifacts, ...acceptedFiles.artifacts],
              prTasks,
              fileLedger: worksView ? [] : fileLedger,
            });
            if (worksView) artifacts.push(...(await readIndependentThreadWorks(independentWorks, userId, thread.id)));
            perThread[index] = artifacts.map((a) => ({
              ...a,
              threadId: thread.id,
              threadTitle: thread.title ?? thread.id,
            }));
          } catch (error) {
            scanFailed = true;
            throw error;
          }
        }
      });
      // A failed request admits no new work; already-started reads settle before returning.
      const settled = await Promise.allSettled(workers);
      const failed = settled.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;

      // Flatten + sort descending by createdAt
      const all = filterGlobalArtifacts(
        perThread.flat().sort((a, b) => b.createdAt - a.createdAt),
        rawQuery as { type?: string; cat?: string; q?: string | string[] },
      );

      const titled = await readArtifactPrTitles(
        all,
        worksView ? (opts.prTitleReader ?? pluginPrTitleReader(app, request)) : undefined,
      );
      const projected = await projectGlobalArtifactWorkLineage(opts.artifactWorkLineage, userId, titled);
      return worksView
        ? {
            ...projected,
            view: 'works',
            total: projectThreadWorks(projected.artifacts, projected.workLineage === 'resolved').length,
            complete: worksComplete,
          }
        : projected;
    });
  });

  // F35: PATCH /api/threads/:id/reveal — reveal all whispers in a thread
  app.patch<{ Params: { id: string } }>('/api/threads/:id/reveal', async (request, reply) => {
    const userId = resolveUserId(request, {});
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }

    const { id } = request.params;
    const thread = await threadStore.get(id);
    if (!thread) {
      reply.status(404);
      return { error: 'Thread not found' };
    }

    // Default thread is system-owned; allow any authenticated user to reveal.
    if (thread.createdBy !== userId && thread.createdBy !== 'system') {
      reply.status(403);
      return { error: 'Only the thread owner can reveal whispers' };
    }

    if (!messageStore) {
      reply.status(501);
      return { error: 'Message store not available' };
    }

    const revealed = await messageStore.revealWhispers(id, userId);
    return { revealed };
  });

  // F072: POST /api/threads/read/mark-all — mark all threads as read
  app.post('/api/threads/read/mark-all', async (request, reply) => {
    const userId = resolveUserId(request, {});
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }

    if (!opts.readStateStore || !messageStore) {
      reply.status(501);
      return { error: 'Read state store or message store not available' };
    }

    return acknowledgeAllThreadReads(threadStore, opts.readStateStore, messageStore, userId);
  });

  // F069: PATCH /api/threads/:id/read — mark thread as read up to messageId
  const readAckSchema = z.object({
    upToMessageId: z.string().min(1).max(100),
  });

  app.patch<{ Params: { id: string } }>('/api/threads/:id/read', async (request, reply) => {
    const userId = resolveUserId(request, {});
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }

    if (!opts.readStateStore) {
      reply.status(501);
      return { error: 'Read state store not available' };
    }

    const { id } = request.params;
    const thread = await threadStore.get(id);
    if (!thread) {
      reply.status(404);
      return { error: 'Thread not found' };
    }

    const parseResult = readAckSchema.safeParse(request.body);
    if (!parseResult.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parseResult.error.issues };
    }

    // P1-3: Validate upToMessageId belongs to this thread
    // #1200: Also canonicalize raw v1 ID → v2 cursor for correct CAS lex comparison.
    // Without canonicalization, a raw v1 ID permanently loses to any v2 cursor
    // in SET_IF_GREATER because 'v' (0x76) > any digit — the ack silently no-ops.
    let cursorToken = parseResult.data.upToMessageId;
    let targetMessageId = parseResult.data.upToMessageId;
    if (messageStore) {
      const msg = await messageStore.getById(parseResult.data.upToMessageId);
      if (!msg || msg.threadId !== id) {
        reply.status(400);
        return { error: 'upToMessageId does not belong to this thread' };
      }
      // INV-PR5-3: a direct message-id ACK is a viewer-bound read. Apply the
      // same managed-hold owner/hidden boundary as timeline and latest-cursor
      // reads before canonicalization or legacy cursor repair can advance it.
      if (!passesManagedHoldViewerBoundary(msg, userId)) {
        return { advanced: false, caughtUp: false, handledMention: false };
      }
      // F297 AC-D4: direct message-id ACK is still owner-read evidence.
      // Mutable stream speech may paint while queued, but cannot advance the
      // durable cursor until the same message reaches final delivery.
      if (!isDurableOwnerReadEvidence(msg)) {
        return { advanced: false, caughtUp: false, handledMention: false };
      }
      targetMessageId = msg.id;
      if (messageStore.canonicalizeCursor) {
        cursorToken = await messageStore.canonicalizeCursor(parseResult.data.upToMessageId, id);
      }
    }

    // #1269: Gated ack — applies durable-slot gate + conditional pre-reconcile
    const advanced = await gatedReadStateAck(opts.readStateStore, messageStore, userId, id, cursorToken, {
      // #3476: a validated same-thread message is explicit read evidence.
      repairUnresolvableLegacy: true,
    });
    // #1304: caughtUp distinguishes "cursor at/beyond target" from "stale/can't compare"
    // Check against both cursor (v2) and raw messageId (v1 fallback when V2 OFF)
    const afterState = await opts.readStateStore.get(userId, id);
    const caughtUp =
      advanced || (await isReadStateCaughtUp(afterState, cursorToken, targetMessageId, messageStore, userId, id));
    const handledMention = messageStore
      ? await resolveMentionAtReadBoundary(messageStore, userId, id, targetMessageId, caughtUp)
      : false;
    return { advanced, caughtUp, handledMention };
  });

  // F069-R5: POST /api/threads/:id/read/latest — ack to latest real message server-side.
  // Eliminates frontend timing races: the server finds the latest message and acks it
  // in one atomic operation, so the client never needs to guess which ID to send.
  app.post<{ Params: { id: string } }>('/api/threads/:id/read/latest', async (request, reply) => {
    const userId = resolveUserId(request, {});
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }

    if (!opts.readStateStore) {
      reply.status(501);
      return { error: 'Read state store not available' };
    }

    if (!messageStore) {
      reply.status(501);
      return { error: 'Message store not available' };
    }

    const { id } = request.params;
    const thread = await threadStore.get(id);
    if (!thread) {
      reply.status(404);
      return { error: 'Thread not found' };
    }

    const result = await acknowledgeLatestThreadRead(opts.readStateStore, messageStore, userId, id);
    if (result.kind === 'empty') {
      return { advanced: false, caughtUp: true, handledMention: false, reason: 'no messages' };
    }
    // #1200 RED #23b: return both raw messageId and canonical v2 cursor
    return {
      advanced: result.advanced,
      caughtUp: result.caughtUp,
      handledMention: result.handledMention,
      messageId: result.messageId,
      cursor: result.cursor,
    };
  });
};

/** Re-export：presence 投影已抽到 `sidebar-presence-projection.ts`（cloud R9 P1）。 */
export type { SidebarPresence, SidebarPresenceSource };
