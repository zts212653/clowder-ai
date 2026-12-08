import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { type MessageSearchInput, messageSearchResponseSchema, RECALL_DISPLAY_DOC_KINDS } from '@cat-cafe/shared';
import type { DispatchInput, SearchInput } from '@clowder-ai/plugin-memory-contract';
import {
  explainDescriptor,
  isCompatibleDescriptor,
  MEMORY_REQUIRED_OPERATIONS,
} from '@clowder-ai/plugin-memory-contract';
import type {
  cueBatchReadDispatchSchema,
  cueInvocationDispatchSchema,
  cueMatterReadDispatchSchema,
  cueRecallPageDispatchSchema,
  cueRecallPageStatsDispatchSchema,
  cueRecallThreadEventsDispatchSchema,
  cueSourceSummaryDispatchSchema,
  cueToolDispatchSchema,
  memoryThreadOverviewDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/cue';
import type { curationDispatchSchema } from '@clowder-ai/plugin-memory-contract/curation';
import { type EntityDispatchInput, entityOutputSchemas } from '@clowder-ai/plugin-memory-contract/entity';
import { type EventDispatchInput, eventOutputSchemas } from '@clowder-ai/plugin-memory-contract/event';
import {
  type DistillationDispatchInput,
  type GovernanceDispatchInput,
  type perspectiveRunSchema,
  type queryReplayDispatchSchema,
  type reflectDispatchSchema,
  reflectResultSchema,
  type tasteObservatoryDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/governance';
import type {
  DiaryProjection,
  knowledgeDispatchSchema,
  LibraryPageDocumentDispatch,
  LibraryReadDispatch,
  publishedEvidenceSourceDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/library';
import {
  INDEX_PROJECT_DOCUMENTS,
  INDEX_SUMMARY_COMMIT,
  INDEX_SUMMARY_MAINTAIN,
  INDEX_THREADS_RECALL,
  INDEX_THREADS_WRITE,
  INDEX_VECTORS_COMMIT,
  INDEX_VECTORS_FINISH,
  INDEX_VECTORS_MAINTAIN,
  INDEX_VECTORS_PREPARE,
  type MemoryIndexStatusRequest,
  type MemoryIndexSummaryCommit,
  type MemoryIndexSummaryMaintain,
  type MemoryIndexThreadRecall,
  type MemoryIndexVectorsCommit,
  type MemoryIndexVectorsFinish,
  type MemoryIndexVectorsMaintain,
  type MemoryIndexVectorsPrepare,
  type MemoryProjectDocuments,
  type MemoryProjectIndexRequest,
  type MemoryThreadIndexWrite,
  memoryIndexStatusResult,
  memoryIndexSummaryCommitResult,
} from '@clowder-ai/plugin-memory-contract/maintenance';
import { type MatterDispatchInput, matterOutputSchemas } from '@clowder-ai/plugin-memory-contract/matter';
import type {
  PeopleDispatchInput,
  peoplePersonForgetDispatchSchema,
  peopleProposalForgetDispatchSchema,
  peopleProposalForgetInspectSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import {
  CAPSULE_APPROVAL_OPERATION,
  type CapsuleApprovalRequest,
  CORPUS_APPROVAL_OPERATION,
  type CorpusApprovalRequest,
  PRIMER_APPROVAL_OPERATION,
  type PrimerApprovalRequest,
  type ProfileDispatchInput,
  profileOutputSchemas,
} from '@clowder-ai/plugin-memory-contract/profile';
import type {
  entityProposalCaptureDispatchSchema,
  entityProposalDecisionDispatchSchema,
  eventCorrectionCaptureDispatchSchema,
  eventCorrectionDispatchSchema,
  eventOwnerActionDispatchSchema,
  eventPageDispatchSchema,
  memoryApprovalDispatchSchema,
  profileProposalCaptureDispatchSchema,
  profileProposalDispatchSchema,
  tasteProposalCaptureDispatchSchema,
  tasteProposalDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import {
  type MemoryCueInvocationRequest,
  type MemoryRecallAnchorRequest,
  type MemoryRecallCandidateRequest,
  type MemoryRecallEventRequest,
  type MemoryRecallLifecycleRequest,
  type MemoryRecallMetricsRequest,
  type MemoryRecallPersistRequest,
  type MemoryRecallStatsRequest,
  type MemoryRecallTimelineRequest,
  type MemoryRecallTrajectoryRequest,
  memoryCueInvocationResult,
  memoryRecallAnchorResult,
  memoryRecallCandidateResult,
  memoryRecallEventResult,
  memoryRecallStatsResult,
  memoryRecallTimelineResult,
} from '@clowder-ai/plugin-memory-contract/recall';
import type {
  memorySearchAnswerReadDispatchSchema,
  messageNavigationSourceDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/search';
import {
  type CallbackEvidenceDispatch,
  callbackEvidenceResultSchema,
  type SearchAnswerPublicationDispatch,
} from '@clowder-ai/plugin-memory-contract/search';
import { SEARCH_ANSWER_WRITE, type SearchAnswerWrite } from '@clowder-ai/plugin-memory-contract/search-answer';
import {
  type TasteBrowseDispatchInput,
  type TasteViewDispatch,
  type TasteWriteDispatchInput,
  tasteBrowseOutputSchemas,
  tasteViewOutputSchemas,
  tasteWriteOutputSchemas,
} from '@clowder-ai/plugin-memory-contract/taste';
import { z } from 'zod';
import type { PersistRecallEvents } from '../../../memory/recall-correlation-hook.js';
import {
  invocationNotStarted,
  type PluginInvocationEffect,
  type PluginInvocationOutcome,
} from '../../carrier/host-invocation.js';
import {
  type PluginCallContext,
  withoutPluginCallContext,
  withPluginCallContext,
} from '../../carrier/plugin-call-context.js';
import type { PluginRuntimeAdmission } from '../../carrier/runtime-carrier.js';
import type { DeclaredActionSurface } from '../../declared/declared-cloud-conversation-hosts.js';
import { ExternalPluginRuntimeError } from '../../external-runtime/types.js';
import type { PluginPackageRecord } from '../../host-inventory/types.js';
import { compareOfficialPluginVersions } from '../../manager/official-catalog-provider.js';
import { OfficialPluginInstallError } from '../../official-package-errors.js';

export const MEMORY_PLUGIN_ID = 'official.memory';
export const MEMORY_PACKAGE_NAME = '@clowder-ai/memory-plugin';
const FIRST_ANONYMOUS_MATTER_PROJECTION = '0.1.0-candidate.43';
export const MEMORY_HOST_REQUIRED_OPERATIONS = [
  ...MEMORY_REQUIRED_OPERATIONS,
  ...Object.keys(matterOutputSchemas),
  ...Object.keys(eventOutputSchemas),
  ...Object.keys(profileOutputSchemas),
  ...Object.keys(entityOutputSchemas),
  ...Object.keys(tasteBrowseOutputSchemas),
  ...Object.keys(tasteViewOutputSchemas),
];

const documentSearchResult = z.object({
  hits: z
    .array(
      z.object({
        anchor: z.string().min(1),
        kind: z.string().min(1),
        sourcePath: z.string().optional(),
        sourceHash: z.string().optional(),
      }),
    )
    .max(20),
  degraded: z.boolean(),
});

export class MemoryProviderCallError extends Error {
  constructor(readonly effect: PluginInvocationEffect) {
    super('memory_unavailable');
  }
}

type MemoryDispatch =
  | DispatchInput
  | EntityDispatchInput
  | EventDispatchInput
  | MemoryIndexStatusRequest
  | MemoryIndexSummaryCommit
  | MemoryIndexSummaryMaintain
  | MemoryIndexThreadRecall
  | MemoryProjectIndexRequest
  | MemoryProjectDocuments
  | MemoryThreadIndexWrite
  | MemoryIndexVectorsCommit
  | MemoryIndexVectorsFinish
  | MemoryIndexVectorsMaintain
  | MemoryIndexVectorsPrepare
  | MatterDispatchInput
  | ProfileDispatchInput
  | CapsuleApprovalRequest
  | CorpusApprovalRequest
  | PrimerApprovalRequest
  | MemoryCueInvocationRequest
  | MemoryRecallAnchorRequest
  | MemoryRecallCandidateRequest
  | MemoryRecallEventRequest
  | MemoryRecallMetricsRequest
  | MemoryRecallLifecycleRequest
  | MemoryRecallTrajectoryRequest
  | MemoryRecallPersistRequest
  | MemoryRecallStatsRequest
  | MemoryRecallTimelineRequest
  | SearchAnswerWrite
  | TasteBrowseDispatchInput
  | TasteViewDispatch
  | TasteWriteDispatchInput
  | DiaryProjection
  | LibraryReadDispatch
  | z.infer<typeof publishedEvidenceSourceDispatchSchema>
  | z.infer<typeof messageNavigationSourceDispatchSchema>
  | z.infer<typeof memorySearchAnswerReadDispatchSchema>
  | z.infer<typeof knowledgeDispatchSchema>
  | z.infer<typeof perspectiveRunSchema>
  | PeopleDispatchInput
  | z.infer<typeof peoplePersonForgetDispatchSchema>
  | z.infer<typeof peopleProposalForgetDispatchSchema>
  | z.infer<typeof peopleProposalForgetInspectSchema>
  | z.infer<typeof entityProposalCaptureDispatchSchema>
  | z.infer<typeof entityProposalDecisionDispatchSchema>
  | z.infer<typeof eventCorrectionDispatchSchema>
  | z.infer<typeof eventOwnerActionDispatchSchema>
  | z.infer<typeof eventPageDispatchSchema>
  | z.infer<typeof eventCorrectionCaptureDispatchSchema>
  | z.infer<typeof profileProposalCaptureDispatchSchema>
  | z.infer<typeof profileProposalDispatchSchema>
  | z.infer<typeof memoryApprovalDispatchSchema>
  | z.infer<typeof tasteProposalDispatchSchema>
  | z.infer<typeof tasteProposalCaptureDispatchSchema>
  | GovernanceDispatchInput
  | z.infer<typeof queryReplayDispatchSchema>
  | DistillationDispatchInput
  | z.infer<typeof curationDispatchSchema>
  | z.infer<typeof cueBatchReadDispatchSchema>
  | z.infer<typeof cueInvocationDispatchSchema>
  | z.infer<typeof cueSourceSummaryDispatchSchema>
  | z.infer<typeof cueToolDispatchSchema>
  | z.infer<typeof cueMatterReadDispatchSchema>
  | z.infer<typeof cueRecallPageDispatchSchema>
  | z.infer<typeof cueRecallPageStatsDispatchSchema>
  | z.infer<typeof cueRecallThreadEventsDispatchSchema>
  | LibraryPageDocumentDispatch
  | SearchAnswerPublicationDispatch
  | CallbackEvidenceDispatch
  | z.infer<typeof memoryThreadOverviewDispatchSchema>
  | z.infer<typeof reflectDispatchSchema>
  | z.infer<typeof tasteObservatoryDispatchSchema>
  | { operation: 'search.messages'; input: MessageSearchInput };

export async function callMemoryOwner<T>(
  provider: Pick<MemoryPluginHost, 'attempt'>,
  request: MemoryDispatch,
  schema: z.ZodType<T>,
  userId: string,
  scope: {
    threadId?: string;
    invocationId?: string;
    privateOwnerAccess?: boolean;
    publicReply?: boolean;
    originTriggerMessageId?: string;
    signal?: AbortSignal;
    assertCurrent?: () => void;
  } = {},
): Promise<T> {
  const outcome = await provider.attempt(
    request,
    {
      catId: 'user',
      userId,
      threadId: scope.threadId ?? 'default',
      memoryPrivateOwnerAccess: scope.privateOwnerAccess,
      publicReply: scope.publicReply,
      originTriggerMessageId: scope.originTriggerMessageId,
      invocationId: scope.invocationId ?? randomUUID(),
      assertCurrent: async () => {
        scope.signal?.throwIfAborted();
        scope.assertCurrent?.();
      },
    },
    scope.signal,
  );
  if (outcome.status === 'failed') throw new MemoryProviderCallError(outcome.effect);
  const response = schema.safeParse(outcome.value);
  if (!response.success) throw new MemoryProviderCallError('unknown');
  return response.data;
}

export function isAdmittedMemoryPackage(record: PluginPackageRecord): boolean {
  const origin = record.provenance;
  return (
    record.pluginId === MEMORY_PLUGIN_ID &&
    origin?.kind === 'catalog' &&
    origin.catalogId === MEMORY_PLUGIN_ID &&
    origin.packageName === MEMORY_PACKAGE_NAME
  );
}

/** One live binding to the approved provider, revoked by the existing F202 lifecycle. */
export class MemoryPluginHost {
  #nextActivation = 0;
  #pendingCalls = new Set<Promise<PluginInvocationOutcome>>();
  #hostCalls = new Set<Promise<unknown>>();
  #startingMemory?: string;
  #activeMemory?: string;
  #requiresMatterDescriptionRoles = false;
  #rollbackDraining = false;
  #recallStopPending?: string;
  #projectIndexReady?: () => void;
  #hostMemoryReady?: () => void;
  #searchAnswerPublicationReady?: () => void;
  #pluginReady?: () => void;
  #binding?: {
    identity: { pluginInstanceId: string; pluginVersion: string; packageDigest: string; memoryActivation: number };
    actions: DeclaredActionSurface;
    capsuleApproval: boolean;
    corpusApproval: boolean;
    primerApproval: boolean;
    tasteWrite: boolean;
    searchAnswerWrite: boolean;
    searchAnswerPublication: boolean;
    projectIndex: boolean;
    threadIndex: boolean;
    threadRecall: boolean;
    summaryCommit: boolean;
    vectorIndex: boolean;
    vectorMaintenance: boolean;
    ready: boolean;
  };

  constructor(private readonly logger?: Pick<import('fastify').FastifyBaseLogger, 'debug' | 'info'>) {}

  requireMatterDescriptionRoles(required: boolean): void {
    this.#requiresMatterDescriptionRoles = required;
  }

  async admit({ instance, packageRecord }: PluginRuntimeAdmission, actions?: DeclaredActionSurface) {
    if (packageRecord.pluginId !== MEMORY_PLUGIN_ID) return;
    if (!isAdmittedMemoryPackage(packageRecord)) {
      throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', 'Memory requires a verified official package');
    }
    const instanceId = instance.pluginInstanceId;
    if (!actions || !(await actions.exposes(instanceId, 'memory.dispatch'))) {
      throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', 'Memory package does not expose memory.dispatch');
    }
    const descriptor = await withoutPluginCallContext(() => actions.attempt(instanceId, 'memory.describe', {}));
    if (descriptor.status === 'failed') {
      throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', 'Memory package could not describe its capabilities');
    }
    const offered = descriptor.value;
    if (!isCompatibleDescriptor(offered)) {
      throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', explainDescriptor(offered));
    }
    if (
      this.#requiresMatterDescriptionRoles &&
      (!('matterDescriptionRoles' in offered && offered.matterDescriptionRoles === true) ||
        (compareOfficialPluginVersions(packageRecord.version, FIRST_ANONYMOUS_MATTER_PROJECTION) ?? -1) < 0)
    ) {
      throw new ExternalPluginRuntimeError(
        'PROTOCOL_VIOLATION',
        'Memory package cannot preserve the existing evidence database author roles',
      );
    }
    const missing = MEMORY_HOST_REQUIRED_OPERATIONS.filter((operation) => !offered.operations.includes(operation));
    if (missing.length) {
      throw new ExternalPluginRuntimeError(
        'PROTOCOL_VIOLATION',
        `Memory package is missing operations: ${missing.join(', ')}`,
      );
    }
    this.#binding = {
      identity: {
        pluginInstanceId: instanceId,
        pluginVersion: packageRecord.version,
        packageDigest: packageRecord.packageDigest,
        memoryActivation: ++this.#nextActivation,
      },
      actions,
      capsuleApproval: offered.operations.includes(CAPSULE_APPROVAL_OPERATION),
      corpusApproval: offered.operations.includes(CORPUS_APPROVAL_OPERATION),
      primerApproval: offered.operations.includes(PRIMER_APPROVAL_OPERATION),
      tasteWrite: Object.keys(tasteWriteOutputSchemas).every((operation) => offered.operations.includes(operation)),
      projectIndex: offered.operations.includes(INDEX_PROJECT_DOCUMENTS),
      searchAnswerWrite: offered.operations.includes(SEARCH_ANSWER_WRITE),
      searchAnswerPublication: offered.operations.includes('search.answer.publication'),
      threadIndex: offered.operations.includes(INDEX_THREADS_WRITE),
      threadRecall: offered.operations.includes(INDEX_THREADS_RECALL),
      summaryCommit: [INDEX_SUMMARY_COMMIT, INDEX_SUMMARY_MAINTAIN].every((op) => offered.operations.includes(op)),
      vectorMaintenance: offered.operations.includes(INDEX_VECTORS_MAINTAIN),
      vectorIndex: [INDEX_VECTORS_COMMIT, INDEX_VECTORS_PREPARE, INDEX_VECTORS_FINISH].every((op) =>
        offered.operations.includes(op),
      ),
      ready: false,
    };
  }

  markReady(instanceId: string) {
    const binding = this.#binding;
    if (binding?.identity.pluginInstanceId !== instanceId || binding.ready) return;
    binding.ready = true;
    this.#activeMemory = instanceId;
    this.logger?.info(binding.identity, 'Memory plugin activated');
    if (binding.projectIndex && !this.#rollbackDraining) this.#projectIndexReady?.();
    if (binding.searchAnswerPublication && !this.#rollbackDraining) this.#searchAnswerPublicationReady?.();
    this.#pluginReady?.();
  }

  deactivate(instanceId: string) {
    const binding = this.#binding;
    if (binding?.identity.pluginInstanceId !== instanceId) return;
    this.#binding = undefined;
  }

  beginStop(instanceId: string) {
    if (this.#binding?.identity.pluginInstanceId !== instanceId && this.#activeMemory !== instanceId) return;
    this.#recallStopPending = instanceId;
    this.deactivate(instanceId);
  }

  async finishStop(instanceId: string, resumeHost = true): Promise<void> {
    if (this.#recallStopPending !== instanceId) return;
    await Promise.allSettled(this.#pendingCalls);
    if (this.#recallStopPending !== instanceId) return;
    this.#recallStopPending = undefined;
    if (this.#activeMemory === instanceId) this.#activeMemory = undefined;
    if (resumeHost && this.canUseHostMemory()) this.#hostMemoryReady?.();
  }

  onPluginReady(listener: () => void): void {
    this.#pluginReady = listener;
  }

  onHostMemoryReady(listener: () => void): void {
    this.#hostMemoryReady = listener;
  }

  onProjectIndexReady(listener: () => void): void {
    this.#projectIndexReady = listener;
  }

  onSearchAnswerPublicationReady(listener: () => void): void {
    this.#searchAnswerPublicationReady = listener;
  }

  canWriteSearchAnswers() {
    return this.#binding?.ready === true && this.#binding.searchAnswerWrite && !this.#rollbackDraining;
  }

  isReady() {
    return this.#binding?.ready === true;
  }

  hasProjectIndexWriter() {
    return this.#binding?.ready === true && this.#binding.projectIndex && !this.#rollbackDraining;
  }

  canUseHostMemory() {
    return (
      !this.#activeMemory &&
      !this.#binding &&
      !this.#startingMemory &&
      !this.#recallStopPending &&
      !this.#rollbackDraining
    );
  }

  beginMemoryStart(admission: PluginRuntimeAdmission) {
    if (!isAdmittedMemoryPackage(admission.packageRecord)) return undefined;
    this.#startingMemory = admission.instance.pluginInstanceId;
    return Promise.allSettled([...this.#hostCalls]);
  }

  finishMemoryStart(instanceId: string): void {
    if (this.#startingMemory === instanceId) this.#startingMemory = undefined;
  }

  runHostMemory<T>(work: () => T | Promise<T>): Promise<T> {
    if (!this.canUseHostMemory()) return Promise.reject(new MemoryProviderCallError('not_started'));
    const call = Promise.resolve().then(work);
    this.#hostCalls.add(call);
    return call.finally(() => this.#hostCalls.delete(call));
  }

  canMaintainVectors() {
    return this.#binding?.ready === true && this.#binding.vectorMaintenance && !this.#rollbackDraining;
  }

  canCommitSummary() {
    return this.#binding?.ready === true && this.#binding.summaryCommit && !this.#rollbackDraining;
  }

  usesLegacyRecallProtection() {
    return (
      !this.#rollbackDraining &&
      this.#startingMemory === undefined &&
      this.#recallStopPending === undefined &&
      (this.#binding ? this.#binding.ready && !this.#binding.threadRecall : this.#activeMemory === undefined)
    );
  }

  async searchCallbackEvidence(input: CallbackEvidenceDispatch['input'], caller: PluginCallContext) {
    const result = await this.attempt({ operation: 'search.callback_evidence', input }, caller);
    if (result.status === 'failed') throw new MemoryProviderCallError(result.effect);
    return callbackEvidenceResultSchema.parse(result.value);
  }

  searchDocuments(input: SearchInput, userId: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    return callMemoryOwner(this, { operation: 'search.query', input }, documentSearchResult, userId, { signal });
  }

  readIndexStatus(generationId: MemoryIndexStatusRequest['input']['generationId'], userId: string) {
    return callMemoryOwner(
      this,
      { operation: 'index.status', input: { generationId } },
      memoryIndexStatusResult,
      userId,
    );
  }

  readInvocationCues(userId: string, threadId: string, invocationId: string) {
    return callMemoryOwner(
      this,
      { operation: 'cue.invocation', input: { threadId, invocationId } },
      memoryCueInvocationResult,
      userId,
      { threadId },
    );
  }

  async readRecallCandidate(anchor: string, userId: string) {
    const candidate = await callMemoryOwner(
      this,
      { operation: 'recall.candidate', input: { anchor, kinds: [...RECALL_DISPLAY_DOC_KINDS] } },
      memoryRecallCandidateResult,
      userId,
    );
    if (candidate && !RECALL_DISPLAY_DOC_KINDS.some((kind) => kind === candidate.kind)) {
      throw new MemoryProviderCallError('unknown');
    }
    return candidate;
  }

  readRecallStats(input: MemoryRecallStatsRequest['input'], userId: string) {
    return callMemoryOwner(this, { operation: 'recall.stats', input }, memoryRecallStatsResult, userId);
  }

  async readRecallTimeline(input: MemoryRecallTimelineRequest['input'], userId: string) {
    const rows = await callMemoryOwner(
      this,
      { operation: 'recall.timeline', input },
      memoryRecallTimelineResult,
      userId,
    );
    const visible = new Set(input.threadIds);
    if (rows.some((row) => !visible.has(row.thread_id))) throw new MemoryProviderCallError('unknown');
    return rows;
  }

  readRecallAnchors(
    input: Extract<MemoryRecallAnchorRequest, { operation: 'recall.anchors' }>['input'],
    userId: string,
  ) {
    return callMemoryOwner(this, { operation: 'recall.anchors', input }, memoryRecallAnchorResult, userId);
  }

  async refreshRecallAnchors(userId: string) {
    await callMemoryOwner(this, { operation: 'recall.anchors.refresh', input: {} }, z.null(), userId);
  }

  async persistRecallEvents(
    scope: Parameters<PersistRecallEvents>[0],
    events: Parameters<PersistRecallEvents>[1],
    projections?: Parameters<PersistRecallEvents>[2],
  ) {
    await callMemoryOwner(
      this,
      {
        operation: 'recall.persist',
        input: {
          ...projections,
          events: events.map((event) => ({
            ...event,
            threadId: scope.threadId,
            candidates: event.candidates.map((candidate) => ({ ...candidate })),
            consumed: event.consumed.map((consumption) => ({ ...consumption })),
          })),
        },
      },
      z.null(),
      scope.userId,
      scope,
    );
  }

  readRecallEvent(input: MemoryRecallEventRequest['input'], userId: string) {
    return callMemoryOwner(this, { operation: 'recall.event', input }, memoryRecallEventResult, userId);
  }

  /** Keep the old activation live until its admitted calls have returned. */
  async drainForRollback<T>(restore: () => Promise<T>): Promise<T> {
    if (this.#rollbackDraining) {
      throw new OfficialPluginInstallError('MEMORY_ROLLBACK_BUSY', 'A memory rollback is already in progress');
    }
    const previousBinding = this.#binding;
    this.#rollbackDraining = true;
    const timeout = new AbortController();
    try {
      if (this.#pendingCalls.size > 0) {
        await Promise.race([
          Promise.allSettled(this.#pendingCalls),
          wait(15_000, undefined, { signal: timeout.signal }).then(() => {
            throw new OfficialPluginInstallError(
              'MEMORY_ROLLBACK_BUSY',
              'Memory operations did not finish before rollback',
            );
          }),
        ]);
      }
      return await restore();
    } finally {
      timeout.abort();
      this.#rollbackDraining = false;
      if (this.#binding !== previousBinding && this.#binding?.ready && this.#binding.projectIndex)
        this.#projectIndexReady?.();
      if (this.#binding !== previousBinding && this.#binding?.ready && this.#binding.searchAnswerPublication)
        this.#searchAnswerPublicationReady?.();
      if (previousBinding && this.canUseHostMemory()) this.#hostMemoryReady?.();
    }
  }

  async dispatchGovernance(request: GovernanceDispatchInput | DistillationDispatchInput, caller: PluginCallContext) {
    const result = await this.attempt(request, caller);
    if (result.status === 'failed') return { status: 503, error: 'Governance unavailable' };
    return z.record(z.unknown()).parse(result.value);
  }

  async reflect(query: string, caller: { userId: string; catId?: string; threadId?: string; invocationId?: string }) {
    const result = await this.attempt(
      { operation: 'memory.reflect', input: { query } },
      {
        userId: caller.userId,
        catId: caller.catId ?? 'user',
        threadId: caller.threadId ?? 'default',
        invocationId: caller.invocationId ?? randomUUID(),
        assertCurrent: async () => {},
      },
    );
    if (result.status === 'failed') {
      return {
        reflection: '',
        degraded: true,
        degradeReason: 'reflection_service_error',
        dispositionMode: 'off' as const,
      };
    }
    return reflectResultSchema.parse(result.value);
  }

  async searchMessages(
    input: MessageSearchInput,
    caller: Omit<PluginCallContext, 'assertCurrent'>,
    signal?: AbortSignal,
  ) {
    const outcome = await this.attempt(
      { operation: 'search.messages', input },
      { ...caller, assertCurrent: async () => signal?.throwIfAborted() },
      signal,
    );
    if (outcome.status === 'failed') throw new MemoryProviderCallError(outcome.effect);
    signal?.throwIfAborted();
    return messageSearchResponseSchema.parse(outcome.value);
  }

  attempt(
    request: MemoryDispatch,
    caller: PluginCallContext,
    searchSignal?: AbortSignal,
  ): Promise<PluginInvocationOutcome> {
    const binding = this.#binding;
    if (
      !binding?.ready ||
      this.#rollbackDraining ||
      (request.operation === CAPSULE_APPROVAL_OPERATION && !binding.capsuleApproval) ||
      (request.operation === CORPUS_APPROVAL_OPERATION && !binding.corpusApproval) ||
      (request.operation === PRIMER_APPROVAL_OPERATION && !binding.primerApproval) ||
      (Object.hasOwn(tasteWriteOutputSchemas, request.operation) && !binding.tasteWrite) ||
      (request.operation === INDEX_PROJECT_DOCUMENTS && !binding.projectIndex) ||
      (request.operation === INDEX_THREADS_WRITE && !binding.threadIndex) ||
      (request.operation === INDEX_THREADS_RECALL && !binding.threadRecall) ||
      (request.operation === SEARCH_ANSWER_WRITE && !binding.searchAnswerWrite) ||
      (request.operation === 'search.answer.publication' && !binding.searchAnswerPublication) ||
      ((request.operation === INDEX_SUMMARY_COMMIT || request.operation === INDEX_SUMMARY_MAINTAIN) &&
        !binding.summaryCommit) ||
      (request.operation === INDEX_VECTORS_MAINTAIN && !binding.vectorMaintenance) ||
      (!binding.vectorIndex &&
        (request.operation === INDEX_VECTORS_COMMIT ||
          request.operation === INDEX_VECTORS_PREPARE ||
          request.operation === INDEX_VECTORS_FINISH))
    ) {
      return Promise.resolve(invocationNotStarted(new Error('memory_unavailable')));
    }
    const { pluginInstanceId } = binding.identity;
    const assertActivation = () => {
      if (this.#binding !== binding) throw new Error('memory_activation_changed');
    };
    const pageSearch =
      request.operation === 'library.page_search_documents' &&
      caller.memoryPageDocuments?.kind === 'search' &&
      request.input.q === caller.memoryPageDocuments.query
        ? { query: request.input.q, signal: searchSignal }
        : undefined;
    const preparationSearch =
      request.operation === 'cue.prepare' &&
      caller.memoryCueTools?.operation === 'cue.prepare' &&
      request.input.activity === caller.memoryCueTools.input.activity &&
      request.input.query === caller.memoryCueTools.input.query
        ? { query: [request.input.activity, request.input.query].join(' '), signal: searchSignal }
        : undefined;
    const scopedCaller: PluginCallContext = {
      ...caller,
      memorySearch:
        request.operation === 'search.query' || request.operation === 'search.messages'
          ? { query: request.input.query.trim(), signal: searchSignal }
          : (pageSearch ?? preparationSearch),
      assertCurrent: async () => {
        assertActivation();
        await caller.assertCurrent();
        assertActivation();
      },
    };
    const invocation = withPluginCallContext(pluginInstanceId, scopedCaller, async () => {
      const readSignal =
        request.operation === 'recall.metrics' ||
        request.operation === 'recall.metrics.cross_cat' ||
        request.operation === 'taste.search'
          ? searchSignal
          : undefined;
      const outcome = await binding.actions.attempt(pluginInstanceId, 'memory.dispatch', request, readSignal);
      this.logger?.debug(
        {
          ...binding.identity,
          invocationId: caller.invocationId,
          operation: request.operation,
          status: outcome.status,
          ...(outcome.status === 'failed' ? { effect: outcome.effect } : {}),
        },
        'Memory plugin operation',
      );
      return outcome;
    });
    this.#pendingCalls.add(invocation);
    return invocation.finally(() => this.#pendingCalls.delete(invocation));
  }
}
