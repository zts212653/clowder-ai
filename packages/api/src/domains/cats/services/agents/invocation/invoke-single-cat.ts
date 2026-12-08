import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { TurnExecutionRecord } from '@cat-cafe/shared';
import type { TurnInitPayload } from '@clowder-ai/plugin-contract';
import { nativeClaudeQuotaSourceKnown } from '../../../../../config/claude-quota-source.js';
import { observeClaudeQuotaMessage } from '../../../../../config/claude-quota-store.js';
import { redactClaudeLaunchToken } from '../../../../../config/claude-token-account.js';
import type {
  ContextSourceAdmission,
  ContextSourceDecision,
  ContextSourceIngress,
} from '../../../../memory/cue/ContextSourceAdmission.js';
import { ContextSourceWorkBudget } from '../../../../memory/cue/ContextSourceWorkBudget.js';
import {
  agyAdapterRef,
  kimiAdapterRef,
  matchesRuntimeOfficialAgentProvider,
} from '../../../../plugin/declared/agent-adapter-official-clients.js';
import type {
  ProviderPresentationObservation,
  ProviderPresentationScope,
} from '../../../../plugin/declared/lifecycle/lifecycle-provider-presentation.js';
import { sessionCacheRuntimeKey } from '../../session/cache/session-cache-runtime.js';
import { observeSessionCache } from '../../session/cache/session-cache-warmth.js';
import { compareCursors, cursorFor } from '../../stores/cursor.js';
import { messageFrom } from '../../stores/message-from.js';
import { resolveAgyAcpLegacyDataRoot } from '../providers/acp/agy/agy-acp-session-recovery.js';
import { captureInvocationL0Input, type OpeningCapsuleReader } from '../providers/l0-input-capture.js';
import { agentServiceGeneration } from '../registry/AgentRegistry.js';
import { ExecutionAdmissionConflict, StaleServiceSourceConflict } from '../registry/AgentServiceUnavailableError.js';
import { deepFreeze, type FrozenExecutionBinding, freezeExecutionAccountBinding } from './execution-account-binding.js';
import { defaultWorkspaceNotice, freezeExecutionWorkspace, requiresAgyThreadWorkspace } from './execution-workspace.js';
import {
  captureHostExecutionBoundary,
  changedHostExecutionBoundary,
  resolveCodexImportedHistory,
} from './host-execution-boundary.js';
import { findSleepInterruption } from './host-sleep/HostSleepEvidence.js';
import { InvocationServiceScope } from './invocation-service-scope.js';
import {
  type DeliveredLifecyclePresentation,
  type HostTurnLifecycleHooks,
  LIFECYCLE_HOOK_DEADLINES,
  type PreparedLifecyclePresentation,
  type PresentedLifecycleHookFragment,
  type ProviderPreparation,
} from './lifecycle/turn-lifecycle-hooks.js';
import { LIFECYCLE_TRIGGER_CHAR_LIMIT } from './lifecycle/turn-lifecycle-source-authorization.js';
import {
  isConfirmedNativeAuthFailure,
  NATIVE_AUTH_CONTINUATION_PROMPT,
  type NativeAuthContinuation,
} from './native-auth-continuation.js';
import { pendingProviderStops } from './pending-provider-stops.js';
import { isContinuationMessage } from './restart-continuation/RestartContinuation.js';
import { protectNativeProviderResult } from './secret-provider-result.js';
import { HOST_CUT, HOST_SLEEP_TERMINAL_REASON, type HostCutKind } from './stop-reason-wording.js';
/**
 * Single Cat Invocation
 * 单猫调用的核心逻辑，从 AgentRouter 提取。
 *
 * 处理: credentials 创建、session 获取、workingDirectory 解析、
 *       CLI 调用、消息 yield、错误处理、审计日志。
 *
 * 不处理: system prompt 构建（由调用方负责 prepend）、
 *         消息存储（由调用方在 yield 后累积并存储）。
 */

import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { cloudDispatchSourceMatches } from '../../cloud-bridge/cloud-dispatch-source.js';
import { isHomeSession } from '../../session/session-scope.js';

const execFileAsync = promisify(execFile);

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  type CatId,
  type ContextHealth,
  catRegistry,
  type MessageContent,
  memoryCueDrillFamilyForResolver,
  type RequestGenerationEnvelopeV1,
  type RequestGenerationPresentationV1,
  type RequestGenerationRetryReason,
  type RequestGenerationSourceRef,
  type RoutingPreflightDecisionV1,
  resolveCodexSpeed,
  type SealReason,
  type SessionPolicySnapshot,
  type SessionRecord,
} from '@cat-cafe/shared';
import { context, SpanStatusCode, trace } from '@opentelemetry/api';
import {
  bindInvocationPluginMcpView,
  withInvocationPluginMcpView,
} from '../../../../../config/capabilities/invocation-plugin-mcp-view.js';
import { captureInvocationMcpSources } from '../../../../../config/capabilities/invoke-mcp-config.js';
import { pluginMcpExposureProject } from '../../../../../config/capabilities/plugin-mcp-exposure.js';
import { usesNativeToolConfiguration } from '../../../../../config/cat-account-binding.js';
import { buildCatGitIdentityEnv } from '../../../../../config/cat-git-identity.js';
import { isPublishedCatalogSnapshotCurrent } from '../../../../../config/cat-registry-reconciliation.js';
import { codexGatewayCredentialVersion } from '../../../../../config/codex-execution-account.js';
import { parseOpenCodeModel, resolveEffectiveOpenCodeModel } from '../../../../../config/opencode-model.js';
import { shouldTakeAction } from '../../../../../config/session-strategy.js';
import { assertSafeTestConfigRoot } from '../../../../../config/test-config-write-guard.js';
import { createModuleLogger } from '../../../../../infrastructure/logger.js';
import {
  AGENT_ID,
  GENAI_MODEL,
  GENAI_SYSTEM,
  OPERATION_NAME,
  STATUS,
  TRIGGER,
} from '../../../../../infrastructure/telemetry/genai-semconv.js';
import {
  activeInvocations,
  catInvocationCount,
  catResponseDuration,
  geminiContextFallback,
  invocationCompleted,
  invocationDuration,
  llmCallDuration,
  sessionRounds,
  threadDuration,
  tokenUsage,
} from '../../../../../infrastructure/telemetry/instruments.js';
import { normalizeModel } from '../../../../../infrastructure/telemetry/model-normalizer.js';
import { emitOtelLog } from '../../../../../infrastructure/telemetry/otel-logger.js';
import {
  recordAgentLoop,
  recordLlmCallSpan,
  recordToolUseSpan,
} from '../../../../../infrastructure/telemetry/span-helpers.js';
import { ToolSpanTracker } from '../../../../../infrastructure/telemetry/tool-span-tracker.js';
import { resolveDefaultMcpServerPath } from '../../../../../mcp/mcp-server-path.js';
import { resolveActiveProjectRoot } from '../../../../../utils/active-project-root.js';
import { resolveCliCommand } from '../../../../../utils/cli-resolve.js';
import { resolveCliTimeoutMs } from '../../../../../utils/cli-timeout.js';
import { withEnvironmentReferenceOverrides } from '../../../../../utils/env-references.js';
import { findMonorepoRoot, isSameProject } from '../../../../../utils/monorepo-root.js';
import { readProcessActivity } from '../../../../../utils/process-activity-registry.js';
import { pathsEqual } from '../../../../../utils/project-path.js';
import { tcpProbe } from '../../../../../utils/tcp-probe.js';
import { estimateTokens } from '../../../../../utils/token-counter.js';
import {
  bindWindowsProviderHostScope,
  createWindowsProviderHostScope,
  type WindowsProviderHostScope,
  waitForWindowsProviderFinalization,
} from '../../../../../utils/windows-provider-host.js';
import { resolveEntrustedWorkTaskRefFromSource } from '../../../../growing/EntrustedWorkRuntimeInteractionBinding.js';
import type { MemoryCueInvocationPromptResolver } from '../../../../memory/cue/MemoryCueInvocationPromptService.js';
import type { MemoryCuePresentationEnvelope } from '../../../../memory/cue/MemoryCuePlaneService.js';
import type { NudgePayload } from '../../../../memory/EntityNudgeBuilder.js';
import type {
  EntityNudgeCandidateBatch,
  EntityNudgePromptPresentation,
  EntityNudgeService,
} from '../../../../memory/EntityNudgeService.js';
import { createUnixProviderHostScope } from '../../../../plugin/declared/agent-adapter-native/agent-adapter-platform-process.js';
import { codexV2OAuthRoleRef } from '../../../../plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-oauth.js';
import { openCodeV2CanaryRoleRef } from '../../../../plugin/declared/agent-adapter-native/opencode-run-json-role.js';
import {
  classifyRoutingDispatchFailure,
  type RoutingDispatchFailureClass,
} from '../../../../routing-context/RoutingDispatchSignalContract.js';
import type { AgentPaneRegistry } from '../../../../terminal/agent-pane-registry.js';
import type { TmuxGateway } from '../../../../terminal/tmux-gateway.js';
import {
  buildCloudBridgeStatusContent,
  type CloudBridgeAuditContext,
} from '../../cloud-bridge/cloud-bridge-fallback.js';
import {
  cloudConversationProviderOf,
  resolveCloudConversationCat,
} from '../../cloud-bridge/cloud-conversation-identity.js';
import type { BridgeDispatchOutcome, CloudDispatchProvenance } from '../../cloud-bridge/types.js';
import { createPromptDigest } from '../../context/prompt-digest.js';
// L0-budget-defense PR-B-impl (ADR-038): staging layer prepend, wired here
// (next to F225 contextHintPrefix) so it lands every turn including resumes.
import { buildStagingPrepend } from '../../context/StagingContent.js';
import { AuditEventTypes, getEventAuditLog } from '../../orchestration/EventAuditLog.js';
import {
  authenticatedCompactionSequenceForInvocation,
  authoritativeCompactionEventFromSession,
  resolveAuthoritativeCompactionSupport,
} from '../../session/context/authoritative-compaction.js';
import {
  ledgerOutcomeFromCommits,
  recordContextProjectionDeliveryLatency,
  recordContextProjectionFinalGeneration,
  recordContextProjectionLedgerOutcome,
} from '../../session/context/context-continuity-telemetry.js';
import {
  type MemoryCueOpportunitySeed,
  memoryCueOpportunityId,
} from '../../session/context/recall-opportunity-seed.js';
import {
  CAT_CAFE_SYSTEM_PROMPT_SOURCE_REF,
  encodeMemoryCueSourceRef,
} from '../../session/transcript-index/request-generation-source-policy.js';
import { buildClaudeCompactionLaunchPlan } from '../providers/claude-compaction-launch-plan.js';
import { isCodexCompactionContinuation } from '../providers/codex-active-work-context.js';
import { servedFactsPayload } from '../providers/codex-served-model.js';
import { extractUserEnvTemplates, resolveEnvMap } from '../providers/env-map.js';
import { compileL0ViaSubprocess } from '../providers/l0-compiler.js';
import {
  deriveOpenCodeApiType,
  OC_API_KEY_ENV,
  OC_BASE_URL_ENV,
  OC_INSTRUCTIONS_ONLY_ENV,
  safeProviderName,
  summarizeOpenCodeRuntimeConfigForDebug,
} from '../providers/opencode-config-template.js';
import {
  captureOpenCodeMcpConfig,
  writeOpenCodeInstructionsOnlyConfig,
  writeOpenCodeRuntimeConfig,
} from '../providers/opencode-config-writer.js';
import { prepareSessionCredentialFile, releaseInvocationCredentialFile } from '../providers/session-credential-file.js';
import { appendTranscriptPathHints } from '../providers/transcript-path-hints.js';
import { applyVerifiedNativeModelToInvocationSnapshot } from './capacity/observed-context-capacity.js';
import {
  continuityDispositionFromProviderEvidence,
  resolveContextContinuity,
  supportsPreProviderContinuityHandshake,
  supportsProviderContinuityPreflight,
} from './context-continuity.js';
import { buildContextManagementHint, queueContextHint, takeContextHintPrefix } from './context-management-hint.js';
import {
  applyActiveSessionCapacityPin,
  applyContextBindingToInvocationSnapshot,
  applyUsageEvidenceToInvocationSnapshot,
  type InvocationCapacitySnapshot,
  resolveAuthoritativeContextUsage,
  sealBeforeInvocationIfNeeded,
} from './invocation-capacity-snapshot.js';
import { resolveManagedWorkInvocationBinding } from './managed-work-invocation-binding.js';
import { memoryCuePresentationKey } from './memory-cue-presentation-capacity.js';
import { projectNativeGoalMessage } from './native-goal-observation.js';
import {
  type ProviderPresentationAttempt,
  type ProviderPromptPresentationEnvelope,
  prepareProviderPresentationAttempt,
  promptGenerationId,
} from './provider-presentation-delivery.js';
import { createRequestGenerationRecorder } from './request-generation-recorder.js';
import { captureScopedMemberLaunch, scopedMemberInvocationDeps } from './scoped-member-launch.js';
import { resolveManagedSessionPolicySnapshot } from './session-policy-snapshot.js';
import { prepareSharedMcpLaunch } from './shared-mcp-launch.js';
import { isProviderEvidenceMessage, toToolSurfaceUsage } from './tool-surface-telemetry.js';

const log = createModuleLogger('invoke');
const tracer = trace.getTracer('cat-cafe-api', '0.1.0');
const TRANSCRIPT_DIR =
  process.env.TRANSCRIPT_DIR ?? resolve(findMonorepoRoot(), 'scripts', 'meeting-copilot', 'transcripts');
const CAT_INVOCATION_STALL_WARNING_MS = 30 * 60_000;
const ANTIGRAVITY_AUTOMATIC_RETRY_FRAGMENT_REASONS = new Set([
  'model_capacity',
  'empty_response',
  'stream_error',
  'tool_conflict',
  'runtime_disconnected',
]);
let _openCodeKnownModels: Set<string> | null = null;
let openCodeModelProbe: Promise<Set<string>> | null = null;
let openCodeModelGeneration = 0;

interface MemoryCueLegacyFallbackProjection {
  readonly opportunityId: string;
}

type InvocationPresentationReceipt =
  | { readonly domain: 'memory_cue'; readonly receipt: MemoryCuePresentationEnvelope['receipt'] }
  | {
      readonly domain: 'lifecycle_presentation';
      readonly receipt: DeliveredLifecyclePresentation;
      readonly audit?: Pick<RequestGenerationPresentationV1, 'kind' | 'sourceRefs'>;
    };

interface InvocationPresentationHold {
  settle(confirmed: boolean): void;
  release(): void;
}

interface InvocationLifecyclePresentation {
  validateOffer?(receipt: DeliveredLifecyclePresentation): boolean;
  sourceFacts(scope: ProviderPresentationScope, continuity: ContextContinuityHandshake): unknown;
  describeOffer?(
    receipt: DeliveredLifecyclePresentation,
  ): Pick<RequestGenerationPresentationV1, 'kind' | 'sourceRefs'> | undefined;
  holdDelivery?(
    receipts: readonly DeliveredLifecyclePresentation[],
    signal: AbortSignal,
  ): InvocationPresentationHold | undefined;
  onSettled?(input: {
    readonly delivered: readonly DeliveredLifecyclePresentation[];
    readonly omitted: readonly DeliveredLifecyclePresentation[];
    readonly observation: ProviderPresentationObservation;
  }): Promise<AgentMessage[]>;
}
type InvocationPresentationEnvelope = ProviderPromptPresentationEnvelope<InvocationPresentationReceipt>;

export function requestGenerationPresentations(
  attempt: ProviderPresentationAttempt<InvocationPresentationReceipt> | undefined,
): RequestGenerationPresentationV1[] {
  if (!attempt) return [];
  const project = (
    envelope: InvocationPresentationEnvelope,
    decision: 'admitted' | 'omitted',
  ): RequestGenerationPresentationV1 => {
    if (envelope.receipt.domain === 'lifecycle_presentation') {
      const { audit, receipt } = envelope.receipt;
      const owner = envelope.admission.producerOwner;
      return {
        owner,
        kind: audit?.kind ?? 'runtime_context',
        sourceRefs: audit?.sourceRefs ?? [{ owner: 'runtime_context', ref: receipt.opaqueRef }],
        decision,
        ...(decision === 'omitted' ? { reason: 'presentation_not_admitted' } : {}),
      };
    }
    const { event } = envelope.receipt.receipt;
    const drillFamily = memoryCueDrillFamilyForResolver(event.resolverFamily);
    const sourceRefs: RequestGenerationSourceRef[] = drillFamily
      ? [
          {
            owner: 'memory',
            ref: encodeMemoryCueSourceRef({
              family: drillFamily,
              anchor: event.sourceAnchor,
              revision: event.sourceRevision,
            }),
          },
        ]
      : envelope.admission.sourceRefs.map((ref) => ({ owner: 'memory', ref }));
    return {
      owner: envelope.admission.producerOwner,
      kind: 'memory',
      sourceRefs,
      decision,
      ...(decision === 'omitted' ? { reason: 'presentation_not_admitted' } : {}),
    };
  };
  return [
    ...attempt.admitted.map(({ envelope }) => project(envelope, 'admitted')),
    ...attempt.omitted.map((envelope) => project(envelope, 'omitted')),
  ];
}

export function requestGenerationMessageSourceRefs(input: {
  readonly threadId: string;
  readonly invocationId: string;
  readonly promptMessageIds: readonly string[];
  readonly presentations: readonly RequestGenerationPresentationV1[];
  readonly injectSystemPrompt: boolean;
  readonly hasContextHint: boolean;
  readonly hasStagingPrepend: boolean;
  readonly hasRoutingContextProjection?: boolean;
  readonly hasMissionPrefix: boolean;
}): RequestGenerationSourceRef[] {
  const refs: RequestGenerationSourceRef[] = [
    ...input.promptMessageIds.map((messageId) => ({
      owner: 'message' as const,
      ref: `${input.threadId}:${messageId}`,
    })),
    ...input.presentations
      .filter((presentation) => presentation.decision === 'admitted')
      .flatMap((presentation) => presentation.sourceRefs),
    ...(input.injectSystemPrompt ? [{ owner: 'system_prompt' as const, ref: CAT_CAFE_SYSTEM_PROMPT_SOURCE_REF }] : []),
    ...(input.hasContextHint
      ? [{ owner: 'runtime_context' as const, ref: `context-management-hint:${input.invocationId}` }]
      : []),
    ...(input.hasStagingPrepend ? [{ owner: 'system_prompt' as const, ref: 'staging:adr-038' }] : []),
    ...(input.hasRoutingContextProjection
      ? [{ owner: 'runtime_context' as const, ref: `routing-context:${input.invocationId}` }]
      : []),
    ...(input.hasMissionPrefix ? [{ owner: 'home_state' as const, ref: `thread-mission:${input.threadId}` }] : []),
    { owner: 'runtime_context', ref: `transcript-path-hints:${input.threadId}` },
  ];
  const seen = new Set<string>();
  return refs.filter((sourceRef) => {
    const key = `${sourceRef.owner}\0${sourceRef.ref}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function requestGenerationContinuity(
  handshake: ContextContinuityHandshake | undefined,
  epoch: Awaited<ReturnType<ContextEpochOwner['resolve']>> | undefined,
  compactionRefs: readonly string[],
): RequestGenerationEnvelopeV1['continuity'] {
  const reason = handshake?.disposition.reason;
  const capability = reason === 'carrier_unsupported' ? 'unsupported' : handshake ? 'exact' : 'unknown';
  return {
    ...(handshake
      ? {
          coordinate: {
            provider: handshake.coordinate.providerCarrier.provider,
            carrier: handshake.coordinate.providerCarrier.carrier,
          },
        }
      : {}),
    ...(epoch
      ? {
          contextEpoch: epoch.contextEpoch,
          mode: epoch.contextMode,
          transition: epoch.transition,
        }
      : {}),
    capability,
    compactionRefs: [...compactionRefs],
  };
}

function resolveMemoryCueLegacyFallbacks(
  fallbacks: InvocationParams['memoryCueLegacyFallbacks'],
  serverScope: { ownerUserId: string; threadId: string; invocationId: string },
  admittedOpportunityIds?: readonly string[],
): readonly MemoryCueLegacyFallbackProjection[] {
  const admitted = new Set(admittedOpportunityIds ?? []);
  return (fallbacks ?? []).flatMap((item) => {
    if (!item.promptContext) return [];
    const opportunityId = memoryCueOpportunityId(item.seed, serverScope);
    if (admitted.has(opportunityId)) return [];
    return [{ opportunityId }];
  });
}

function subjectSeenSeedMatchesNudge(
  seed: Extract<MemoryCueOpportunitySeed, { kind: 'subject_seen' }>,
  nudge: NudgePayload,
): boolean {
  return (
    seed.payload.entityId === nudge.entityId &&
    seed.payload.matchedAlias === nudge.matchedAlias &&
    seed.payload.sourceRevision === nudge.sourceRevision
  );
}

function isSubstantiveProviderOutput(message: AgentMessage): boolean {
  return (
    (message.type === 'text' && Boolean(message.content)) ||
    message.type === 'tool_use' ||
    message.type === 'tool_result'
  );
}

function createPresentationDeliveryAttempt(input: {
  readonly catId: CatId;
  readonly invocationId: string;
  readonly attempt: ProviderPresentationAttempt<InvocationPresentationReceipt>;
  readonly providerAdapterId: string;
  readonly omittedOpportunityIds: readonly string[];
  readonly memoryCuePromptService?: MemoryCueInvocationPromptResolver;
  readonly lifecyclePresentation?: {
    readonly hooks: HostTurnLifecycleHooks;
    readonly plans: readonly PreparedLifecyclePresentation[];
    readonly carrier?: InvocationLifecyclePresentation;
    readonly signal: AbortSignal;
  };
  readonly contextContinuity?: ContextContinuityHandshake;
  readonly telemetry?: {
    readonly generationReadyAtMs: number;
    recordDeliveryLatency(latencyMs: number): void;
    recordLedgerOutcome(outcome: string): void;
  };
}): {
  confirm(nativeInputEvidence?: string): Promise<AgentMessage[]>;
  release(reason: string): Promise<void>;
  providerPresentationSettled(): boolean;
} {
  const promptGenerationId = input.attempt.promptGenerationId;
  let terminal: 'open' | 'confirmed' | 'released' = 'open';

  let providerPresentationSettled = true;
  return {
    providerPresentationSettled: () => providerPresentationSettled,
    async confirm(nativeInputEvidence?: string): Promise<AgentMessage[]> {
      if (terminal !== 'open') return [];
      const evidenceRef = `context-delivery:${input.invocationId}:${promptGenerationId}${nativeInputEvidence ? `:${nativeInputEvidence}` : ''}`;
      terminal = 'confirmed';
      const providerReceivedAt = Date.now();
      const providerReceipt = mintDeliveryReceipt({
        promptGenerationId,
        providerReceivedAt,
        providerAdapterId: input.providerAdapterId,
      });
      input.telemetry?.recordDeliveryLatency(providerReceivedAt - input.telemetry.generationReadyAtMs);
      const commits = await input.attempt.confirm(providerReceipt);
      input.telemetry?.recordLedgerOutcome(
        ledgerOutcomeFromCommits(commits.map(({ outcome }) => (outcome.committed ? 'committed' : outcome.reason))),
      );
      if (commits.some(({ outcome }) => !outcome.committed && outcome.reason === 'generation_mismatch')) {
        throw new Error('presentation_delivery_generation_mismatch');
      }
      // One confirmed ledger fact drives every consumer: persistence, episodes,
      // and visible receipts must never confuse a prepared reservation with delivery.
      const presented = commits.flatMap(({ envelope, outcome }) =>
        outcome.committed && envelope.receipt.domain === 'memory_cue' ? [envelope.receipt.receipt] : [],
      );
      const presentedOpportunityIds = new Set(presented.map((receipt) => receipt.event.opportunityId));
      const rejected = commits.flatMap(({ envelope, outcome }) => {
        if (outcome.committed || envelope.receipt.domain !== 'memory_cue') return [];
        envelope.recordOmission?.(outcome.reason === 'context_epoch_retired' ? 'expired' : 'superseded');
        return [
          {
            opportunityId: envelope.receipt.receipt.event.opportunityId,
            projectionId: envelope.receipt.receipt.cueId,
            reason: outcome.reason,
          },
        ];
      });
      const omitted = [
        ...new Set([
          ...input.omittedOpportunityIds,
          ...input.attempt.omitted.flatMap((envelope) =>
            envelope.receipt.domain === 'memory_cue' ? [envelope.receipt.receipt.event.opportunityId] : [],
          ),
          ...rejected.map((item) => item.opportunityId),
        ]),
      ].filter((id) => !presentedOpportunityIds.has(id));
      const messages: AgentMessage[] = [];
      const recordedCueDelivery =
        presented.length > 0 &&
        input.memoryCuePromptService?.recordPresented &&
        (await input.memoryCuePromptService
          .recordPresented(presented, {
            generationId: promptGenerationId,
            evidenceRef,
          })
          .then(
            (result) => result !== false,
            () => {
              input.telemetry?.recordLedgerOutcome('cue_journal_unavailable');
              return false;
            },
          ));
      if (recordedCueDelivery) {
        messages.push({
          type: 'system_info',
          catId: input.catId,
          content: JSON.stringify({
            type: 'context_presentation_receipt',
            v: 1,
            outcome: 'presented',
            invocationId: input.invocationId,
            generationId: promptGenerationId,
            evidenceRef,
            projectionIds: presented.map((receipt) => receipt.cueId),
          }),
          timestamp: Date.now(),
        });
      }
      if (omitted.length > 0 || rejected.length > 0) {
        messages.push({
          type: 'system_info',
          catId: input.catId,
          content: JSON.stringify({
            type: 'context_presentation_receipt',
            v: 1,
            outcome: 'omitted',
            invocationId: input.invocationId,
            generationId: promptGenerationId,
            evidenceRef,
            opportunityIds: omitted,
            rejections: rejected,
          }),
          timestamp: Date.now(),
        });
      }
      const lifecycle = input.lifecyclePresentation;
      if (lifecycle && input.contextContinuity) {
        const observed = commits.flatMap(({ envelope, outcome }) =>
          outcome.committed && envelope.receipt.domain === 'lifecycle_presentation' ? [envelope.receipt.receipt] : [],
        );
        const observation = {
          generationId: promptGenerationId,
          evidenceRef,
          continuityDispositionRef: input.contextContinuity.disposition.evidenceRef,
          occurredAt: Date.now(),
        };
        const delivered = await lifecycle.hooks.settleProviderPresentations(observed, observation, lifecycle.signal);
        providerPresentationSettled = delivered.length === observed.length;
        const omitted = lifecycle.plans.flatMap((prepared) => {
          const present = new Set(
            observed.filter((receipt) => receipt.prepared === prepared).map(({ opaqueRef }) => opaqueRef),
          );
          return [...prepared.plan.omitted, ...prepared.plan.offers.filter(({ opaqueRef }) => !present.has(opaqueRef))]
            .filter(
              ({ validFrom, expiresAt }) => observation.occurredAt >= validFrom && observation.occurredAt < expiresAt,
            )
            .map(({ opaqueRef }) => ({ prepared, opaqueRef }));
        });
        if (!lifecycle.signal.aborted && (delivered.length || omitted.length)) {
          const notices = await lifecycle.carrier?.onSettled?.({ delivered, omitted, observation }).catch(() => []);
          messages.push(...(notices ?? []));
        }
      }
      return messages;
    },
    async release(reason: string): Promise<void> {
      if (terminal !== 'open') return;
      terminal = 'released';
      await input.attempt.release(reason);
      input.telemetry?.recordLedgerOutcome(input.attempt.admitted.length > 0 ? 'released' : 'no_reservation');
    },
  };
}

export function getOpenCodeKnownModels(): Promise<Set<string>> {
  if (_openCodeKnownModels !== null) return Promise.resolve(_openCodeKnownModels);
  if (openCodeModelProbe) return openCodeModelProbe;
  const generation = openCodeModelGeneration;
  const pending = (async () => {
    let models = new Set<string>();
    try {
      const opencodePath = resolveCliCommand('opencode');
      if (opencodePath) {
        const { stdout } = await execFileAsync(opencodePath, ['models'], {
          encoding: 'utf8',
          timeout: 5000,
          maxBuffer: 1024 * 1024,
        });
        models = new Set(
          stdout
            .trim()
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean),
        );
      }
    } catch {
      /* unavailable CLI keeps the existing empty-model fallback */
    }
    if (generation === openCodeModelGeneration) _openCodeKnownModels = models;
    return models;
  })().finally(() => {
    if (openCodeModelProbe === pending) openCodeModelProbe = null;
  });
  openCodeModelProbe = pending;
  return pending;
}

/** @internal Exposed for tests */
export function _resetOpenCodeKnownModels(override?: Set<string> | null): void {
  _openCodeKnownModels = override ?? null;
  openCodeModelGeneration++;
  openCodeModelProbe = null;
}

import {
  type CodexNativeResumeReplacementProvenance,
  isCodexSessionReplacementProvenance,
} from '../../runtime-session/CodexSessionReplacementProvenance.js';
import type {
  RuntimeSessionMetadata,
  RuntimeSessionUnexpectedRuntimeSessionSwitch,
} from '../../runtime-session/RuntimeSessionMetadata.js';
import type { IRuntimeSessionStore } from '../../runtime-session/RuntimeSessionStore.js';
import type { AuthoritativeCompactionEvent, ContextEpochOwner } from '../../session/context/ContextEpochOwner.js';
import { mintDeliveryReceipt } from '../../session/context/delivery-receipt.js';
import type { PresentationLedger } from '../../session/context/PresentationLedger.js';
import type { SessionManager } from '../../session/SessionManager.js';
import type { ISessionSealer } from '../../session/SessionSealer.js';
import type { TranscriptSessionInfo, TranscriptWriter } from '../../session/TranscriptWriter.js';
import type { CreateSessionInput, ISessionChainStore } from '../../stores/ports/SessionChainStore.js';
import type { IThreadStore } from '../../stores/ports/ThreadStore.js';
import { DEFAULT_THREAD_ID } from '../../stores/ports/ThreadStore.js';
import {
  type ITurnExecutionStore,
  type TurnExecutionCausalRefs,
  type TurnExecutionKind,
  type TurnExecutionTerminalInput,
} from '../../stores/ports/TurnExecutionStore.js';
import type { ToolEventLog } from '../../tool-usage/ToolEventLog.js';
import type {
  AgentMessage,
  AgentRouteIntent,
  AgentService,
  AgentServiceOptions,
  ClaudeCompactionHooksFactory,
  ContextContinuityHandshake,
  InvocationOrigin,
  ProviderCompactionObservation,
  ProviderContinuityPreflight,
  ProviderRequestGenerationCommitV1,
  RouteTopology,
} from '../../types.js';
import { hasL0CompilerSeam } from '../../types.js';
import type { InvocationRegistry } from '../invocation/InvocationRegistry.js';
import { HostProviderLaunchRejected } from '../session-contract/types.js';
import { agentSessionMutex } from './AgentSessionMutex.js';
import {
  completeCapsuleForRuntimeReplacement,
  completeCapsuleForSeal,
  type RouteStateContinuityCapsule,
} from './CollaborationContinuityCapsule.js';
import type { ResumeFailureKind } from './invoke-helpers.js';
import {
  classifyResumeFailure,
  extractTaskProgress,
  isCliStartupTimeoutError,
  isContextWindowOverflowError,
  isMalformedToolCallError,
  isMissingClaudeSessionError,
  isPromptTokenLimitExceededError,
  isSessionNotFoundDiagnostic,
  isTransientAcpPromptFailure,
  isTransientCliExitCode1,
  preflightRace,
} from './invoke-helpers.js';
import { MEMBER_TIMEOUT_REASON, MemberOutputTimeout, type MemberTimeoutEvent } from './member-output-timeout.js';
import type { TaskProgressItem, TaskProgressStatus, TaskProgressStore } from './TaskProgressStore.js';
import { assertToolExecutionPolicySupported, normalizeToolExecutionPolicy } from './tool-execution-policy.js';
import { createLifecycleTranscriptFilter } from './transcript-recording/lifecycle-refresh.js';
import { findWindowsLiveOwner } from './WindowsJobStopRecovery.js';

async function getOrCreateManagedSessionRecord(
  store: ISessionChainStore,
  input: CreateSessionInput,
): Promise<SessionRecord> {
  const compatible = store as ISessionChainStore & {
    getOrCreateActive?: ISessionChainStore['getOrCreateActive'];
  };
  if (typeof compatible.getOrCreateActive === 'function') {
    return compatible.getOrCreateActive(input);
  }
  const existing = await store.getActive(input.catId, input.threadId, input.userId);
  return existing ?? store.create(input);
}

async function bindManagedSessionRuntimeId(
  store: ISessionChainStore,
  id: string,
  cliSessionId: string,
): Promise<SessionRecord | null> {
  const compatible = store as ISessionChainStore & {
    bindCliSessionId?: ISessionChainStore['bindCliSessionId'];
  };
  return typeof compatible.bindCliSessionId === 'function'
    ? compatible.bindCliSessionId(id, cliSessionId)
    : store.update(id, { cliSessionId });
}

class SessionRuntimeIdBindingConflictError extends Error {
  constructor() {
    super('session_runtime_id_binding_conflict');
    this.name = 'SessionRuntimeIdBindingConflictError';
  }
}

async function requireManagedSessionRuntimeIdBinding(
  store: ISessionChainStore,
  id: string,
  cliSessionId: string,
): Promise<SessionRecord> {
  const bound = await bindManagedSessionRuntimeId(store, id, cliSessionId);
  if (!bound) throw new SessionRuntimeIdBindingConflictError();
  return bound;
}

async function persistManagedSessionPolicy(
  store: ISessionChainStore,
  id: string,
  snapshot: SessionPolicySnapshot,
): Promise<SessionRecord | null> {
  const compatible = store as ISessionChainStore & {
    applyPolicySnapshot?: ISessionChainStore['applyPolicySnapshot'];
  };
  return typeof compatible.applyPolicySnapshot === 'function'
    ? compatible.applyPolicySnapshot(id, snapshot)
    : store.update(id, { appliedPolicy: snapshot });
}

/**
 * F089: Race an async iterator's .next() against an AbortSignal.
 * Returns the iterator result, or throws the abort reason if the signal fires first.
 * This is necessary because `for await` blocks on gen.next() and cannot be interrupted.
 */
function abortableNext<T>(iter: AsyncIterator<T>, signal: AbortSignal): Promise<IteratorResult<T>> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise<IteratorResult<T>>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    iter.next().then(
      (result) => {
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

const SERVICE_ITERATOR_CLOSE_TIMEOUT_MS = 1_000;

async function closeServiceIterator<T>(iter: AsyncIterator<T>, drain = false): Promise<boolean> {
  if (!iter.return) return true;
  if (drain) {
    await iter.return();
    return true;
  }
  let timeout: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      Promise.resolve(iter.return()).then(() => true),
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => resolve(false), SERVICE_ITERATOR_CLOSE_TIMEOUT_MS);
        timeout.unref?.();
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

const ANTHROPIC_PROFILE_MODE_KEY = 'CAT_CAFE_ANTHROPIC_PROFILE_MODE';
const ANTHROPIC_PROFILE_MODE_API_KEY = 'api_key';

/** Derive a URL-safe slug from profile ID for proxy routing. */
function deriveProxySlug(profileId: string): string {
  // "profile-a247a834-1ac1-4752-aa73-6bd159b9acc5" → "a247a834"
  const match = profileId.match(/^profile-([a-f0-9]+)/);
  return match?.[1] ?? profileId.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** Register/update upstream mapping in .cat-cafe/proxy-upstreams.json (hot-reloaded by proxy). */
function registerProxyUpstream(projectRoot: string, slug: string, targetUrl: string): void {
  assertSafeTestConfigRoot(projectRoot, 'invoke-single-cat.registerProxyUpstream');
  const dir = resolve(projectRoot, '.cat-cafe');
  const filePath = resolve(dir, 'proxy-upstreams.json');
  let upstreams: Record<string, string> = {};
  try {
    if (existsSync(filePath)) {
      upstreams = JSON.parse(readFileSync(filePath, 'utf-8'));
    }
  } catch {
    /* start fresh */
  }
  if (upstreams[slug] === targetUrl) return; // no change
  upstreams[slug] = targetUrl;
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(upstreams, null, 2)}\n`);
}

/**
 * F-BLOAT: Context compression detection for non-Claude providers (Codex/Gemini).
 *
 * Track last known context fill per cat:thread. When usedTokens drops >60%
 * between turns, mark for systemPrompt re-injection on the next invocation.
 * This handles the edge case where auto-compact fires before our seal threshold.
 *
 * Note: module-level state — lost on server restart (acceptable, seal handles 95% of cases).
 */
const _prevContextFill = new Map<string, number>();
const _needsReinjection = new Set<string>();
const _staticIdentityDigest = new Map<string, { coordinate: string; digest: string }>();

/** @internal Exposed for testing */
export function _resetCompressionDetection(): void {
  _prevContextFill.clear();
  _needsReinjection.clear();
}

/** @internal Exposed for testing */
export function _resetStaticIdentityRegistryRevisionForTests(): void {
  _staticIdentityDigest.clear();
}

function sessionIdentityKey(userId: string, catId: CatId, threadId: string): string {
  return `${userId}:${catId as string}:${threadId}`;
}

function normalizeSessionWorkspacePath(workingDirectory: string): string {
  return resolve(workingDirectory);
}

function buildSessionWorkspaceFingerprint(workingDirectory: string): string {
  const normalized = normalizeSessionWorkspacePath(workingDirectory);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function getStoredSessionWorkspaceFingerprint(session: SessionRecord | null | undefined): string | undefined {
  if (!session) return undefined;
  return (
    session.workspaceFingerprint ??
    (session.workingDirectory ? buildSessionWorkspaceFingerprint(session.workingDirectory) : undefined)
  );
}

function isAntigravityRuntimeSessionInit(msg: AgentMessage): boolean {
  return (
    msg.type === 'session_init' &&
    msg.sessionLifecycle?.runtime === 'antigravity-desktop' &&
    typeof msg.sessionLifecycle.runtimeSessionId === 'string' &&
    msg.sessionLifecycle.runtimeSessionId.trim().length > 0
  );
}

const UNEXPECTED_RUNTIME_SESSION_SWITCH_SEAL_REASON = 'unexpected_runtime_session_switch';

function classifyUnexpectedRuntimeSessionSwitch(
  lifecycle: NonNullable<AgentMessage['sessionLifecycle']>,
  previousRuntimeSessionId: string,
): Pick<RuntimeSessionUnexpectedRuntimeSessionSwitch, 'declaredPreviousRuntimeSessionId' | 'reason'> | null {
  const declaredPreviousRuntimeSessionId = lifecycle.previousRuntimeSessionId?.trim();
  if (!declaredPreviousRuntimeSessionId) {
    return { reason: 'missing_previous_runtime_session_id' };
  }
  if (declaredPreviousRuntimeSessionId !== previousRuntimeSessionId) {
    return {
      declaredPreviousRuntimeSessionId,
      reason: 'mismatched_previous_runtime_session_id',
    };
  }
  return null;
}

function antigravityReplacementSealReason(msg: AgentMessage, previousRuntimeSessionId: string): string {
  if (isAntigravityRuntimeSessionInit(msg) && msg.sessionLifecycle) {
    const unexpected = classifyUnexpectedRuntimeSessionSwitch(msg.sessionLifecycle, previousRuntimeSessionId);
    if (unexpected) return UNEXPECTED_RUNTIME_SESSION_SWITCH_SEAL_REASON;
  }
  return msg.sessionLifecycle?.sealReason ?? 'cli_session_replaced';
}

function matchingCodexSessionReplacement(
  msg: AgentMessage,
  previousNativeThreadId: string,
): AgentMessage['sessionReplacement'] | undefined {
  const replacement = msg.sessionReplacement;
  if (!isCodexSessionReplacementProvenance(replacement)) return undefined;
  return replacement.previousNativeThreadId === previousNativeThreadId ? replacement : undefined;
}

type SessionRolloverFailureStage = 'seal_request' | 'seal_finalize' | 'replacement_create' | 'replacement_bind';

class SessionRolloverCommitError extends Error {
  constructor(
    message: string,
    readonly lifecycleMessages: readonly AgentMessage[],
  ) {
    super(message);
    this.name = 'SessionRolloverCommitError';
  }
}

function nativeResumeRolloverReason(
  replacement: CodexNativeResumeReplacementProvenance,
): 'oversized_retire' | 'resume_rejected' {
  return replacement.rejection === 'max_payload_size_exceeded' ? 'oversized_retire' : 'resume_rejected';
}

function buildSessionRolloverLifecycleMessage(input: {
  catId: CatId;
  rolloverId: string;
  status: 'pending' | 'succeeded' | 'failed';
  reason: 'oversized_retire' | 'resume_rejected';
  failureStage?: SessionRolloverFailureStage;
}): AgentMessage {
  return {
    type: 'system_info',
    catId: input.catId,
    content: JSON.stringify({
      type: 'session_rollover_lifecycle',
      v: 1,
      rolloverId: input.rolloverId,
      status: input.status,
      reason: input.reason,
      ...(input.failureStage ? { failureStage: input.failureStage } : {}),
    }),
    timestamp: Date.now(),
  };
}

function buildUnexpectedRuntimeSessionSwitch(input: {
  lifecycle: NonNullable<AgentMessage['sessionLifecycle']>;
  previousSessionId: string;
  previousRuntimeSessionId: string;
  currentRuntimeSessionId: string;
  detectedAt: number;
}): RuntimeSessionUnexpectedRuntimeSessionSwitch | null {
  const unexpected = classifyUnexpectedRuntimeSessionSwitch(input.lifecycle, input.previousRuntimeSessionId);
  if (!unexpected) return null;
  return {
    detectedAt: input.detectedAt,
    previousSessionId: input.previousSessionId,
    previousRuntimeSessionId: input.previousRuntimeSessionId,
    currentRuntimeSessionId: input.currentRuntimeSessionId,
    ...('declaredPreviousRuntimeSessionId' in unexpected && unexpected.declaredPreviousRuntimeSessionId
      ? { declaredPreviousRuntimeSessionId: unexpected.declaredPreviousRuntimeSessionId }
      : {}),
    reason: unexpected.reason,
  };
}

async function markPreviousAntigravityRetryFragment(input: {
  runtimeSessionStore: IRuntimeSessionStore;
  sessionChainStore: ISessionChainStore;
  lifecycle: NonNullable<AgentMessage['sessionLifecycle']>;
  activePreviousRuntimeSessionId?: string;
  userVisibleOutputSessionIds?: ReadonlySet<string>;
  threadId: string;
  catId: CatId;
  userId: string;
  now: number;
}): Promise<void> {
  const previousRuntimeSessionId = input.lifecycle.previousRuntimeSessionId;
  const retryReason = input.lifecycle.sealReason;
  if (!previousRuntimeSessionId) return;
  if (!retryReason) return;
  if (!ANTIGRAVITY_AUTOMATIC_RETRY_FRAGMENT_REASONS.has(retryReason)) return;
  if (input.activePreviousRuntimeSessionId && previousRuntimeSessionId !== input.activePreviousRuntimeSessionId) return;

  const previousRuntime = await input.runtimeSessionStore.getByRuntimeSession(
    'antigravity-desktop',
    previousRuntimeSessionId,
  );
  if (!previousRuntime) return;
  if (!isRuntimeSessionInThread(previousRuntime, input.threadId, input.catId)) return;
  if (!input.activePreviousRuntimeSessionId && !isAlreadySealedAntigravityRetryPrevious(previousRuntime, retryReason)) {
    return;
  }
  if (input.userVisibleOutputSessionIds?.has(previousRuntime.sessionId)) return;

  const previousRecord = await input.sessionChainStore.get(previousRuntime.sessionId);
  if (!previousRecord) return;
  if (!isSessionRecordInThread(previousRecord, input.threadId, input.catId)) return;
  const activeRecord = await input.sessionChainStore.getActive(input.catId, input.threadId, input.userId);
  if (activeRecord?.id === previousRecord.id) return;
  if (previousRecord.messageCount !== 0) return;

  await input.runtimeSessionStore.updateLifecycle(previousRuntime.sessionId, {
    retryFragment: {
      kind: 'retry',
      retryReason,
      nextRuntimeSessionId: input.lifecycle.runtimeSessionId,
      detectedAt: input.now,
    },
    lastObservedAt: Math.max(previousRuntime.lifecycle.lastObservedAt, input.now),
  });
}

function isAlreadySealedAntigravityRetryPrevious(runtimeSession: RuntimeSessionMetadata, retryReason: string): boolean {
  return runtimeSession.lifecycle.state !== 'active' && runtimeSession.lifecycle.sealReason === retryReason;
}

function isRuntimeSessionInThread(runtimeSession: RuntimeSessionMetadata, threadId: string, catId: CatId): boolean {
  return runtimeSession.threadId === threadId && runtimeSession.catId === catId;
}

function isSessionRecordInThread(session: SessionRecord, threadId: string, catId: CatId): boolean {
  return session.threadId === threadId && session.catId === catId;
}

function isUserVisibleSessionOutput(msg: AgentMessage): boolean {
  return msg.type === 'text' || msg.type === 'tool_use' || msg.type === 'tool_result';
}

async function syncAntigravityRuntimeMetadata(input: {
  runtimeSessionStore: IRuntimeSessionStore;
  sessionChainStore: ISessionChainStore;
  activeRec: SessionRecord;
  msg: AgentMessage;
  userVisibleOutputSessionIds?: ReadonlySet<string>;
  threadId: string;
  catId: CatId;
  userId: string;
}): Promise<void> {
  if (!isAntigravityRuntimeSessionInit(input.msg)) return;
  const lifecycle = input.msg.sessionLifecycle;
  if (!lifecycle) return;
  if (typeof input.msg.sessionId !== 'string' || input.activeRec.cliSessionId !== input.msg.sessionId) return;

  const runtimeSessionId = lifecycle.runtimeSessionId;
  const now = Date.now();
  const activeRuntime = await input.runtimeSessionStore.getActiveByThreadCat(
    'antigravity-desktop',
    input.threadId,
    input.catId,
  );
  const activeRuntimeBeingReplaced =
    activeRuntime &&
    activeRuntime.runtimeSessionId !== runtimeSessionId &&
    activeRuntime.sessionId !== input.activeRec.id
      ? activeRuntime
      : null;
  const unexpectedRuntimeSessionSwitch = activeRuntimeBeingReplaced
    ? buildUnexpectedRuntimeSessionSwitch({
        lifecycle,
        previousSessionId: activeRuntimeBeingReplaced.sessionId,
        previousRuntimeSessionId: activeRuntimeBeingReplaced.runtimeSessionId,
        currentRuntimeSessionId: runtimeSessionId,
        detectedAt: now,
      })
    : null;
  if (activeRuntimeBeingReplaced) {
    const hostRecord = await input.sessionChainStore.get(activeRuntimeBeingReplaced.sessionId);
    if (hostRecord && hostRecord.threadId === input.threadId && hostRecord.catId === input.catId) {
      const sealReason =
        unexpectedRuntimeSessionSwitch !== null
          ? UNEXPECTED_RUNTIME_SESSION_SWITCH_SEAL_REASON
          : (lifecycle.sealReason ?? activeRuntimeBeingReplaced.lifecycle.sealReason ?? 'cli_session_replaced');
      const drainIncomplete =
        lifecycle.degraded === true || (lifecycle.drainResult && lifecycle.drainResult !== 'complete');
      await input.runtimeSessionStore.updateLifecycle(activeRuntimeBeingReplaced.sessionId, {
        state: drainIncomplete ? 'runtime_seal_pending' : 'sealed',
        sealReason,
        ...(lifecycle.drainResult ? { drainResult: lifecycle.drainResult } : {}),
        ...(drainIncomplete
          ? {
              pendingSince: activeRuntimeBeingReplaced.lifecycle.pendingSince ?? now,
              retryCount: activeRuntimeBeingReplaced.lifecycle.retryCount ?? 0,
              lastFailureReason:
                lifecycle.degradedReason ??
                activeRuntimeBeingReplaced.lifecycle.lastFailureReason ??
                'runtime drain did not prove completion',
            }
          : {}),
        lastObservedAt: now,
      });
    } else {
      await input.runtimeSessionStore.updateLifecycle(activeRuntimeBeingReplaced.sessionId, {
        state: 'runtime_conflict_pending',
        lastObservedAt: now,
        lastFailureReason: `active runtime binding ${activeRuntimeBeingReplaced.runtimeSessionId} points to missing SessionRecord ${activeRuntimeBeingReplaced.sessionId}`,
      });
    }
  }

  await markPreviousAntigravityRetryFragment({
    runtimeSessionStore: input.runtimeSessionStore,
    sessionChainStore: input.sessionChainStore,
    lifecycle,
    activePreviousRuntimeSessionId: activeRuntimeBeingReplaced?.runtimeSessionId,
    userVisibleOutputSessionIds: input.userVisibleOutputSessionIds,
    threadId: input.threadId,
    catId: input.catId,
    userId: input.userId,
    now,
  });

  const existingRuntime = await input.runtimeSessionStore.getByRuntimeSession('antigravity-desktop', runtimeSessionId);
  const identityHistory =
    existingRuntime?.sessionId === input.activeRec.id && existingRuntime.identityHistory.length > 0
      ? existingRuntime.identityHistory
      : [
          {
            catId: input.catId,
            model: input.msg.metadata?.model ?? 'unknown',
            ...(typeof input.msg.metadata?.modelVerified === 'boolean'
              ? { modelVerified: input.msg.metadata.modelVerified }
              : {}),
            ...(input.msg.metadata?.provider ? { provider: input.msg.metadata.provider } : {}),
            from: now,
            source: 'session_init' as const,
          },
        ];

  await input.runtimeSessionStore.upsert({
    sessionId: input.activeRec.id,
    runtime: 'antigravity-desktop',
    runtimeSessionId,
    threadId: input.threadId,
    catId: input.catId,
    userId: input.userId,
    surface: 'cat-cafe-dispatch',
    identityHistory,
    lifecycle: {
      state: 'active',
      startedAt: existingRuntime?.sessionId === input.activeRec.id ? existingRuntime.lifecycle.startedAt : now,
      lastObservedAt: now,
      ...((unexpectedRuntimeSessionSwitch ?? existingRuntime?.lifecycle.unexpectedRuntimeSessionSwitch)
        ? {
            unexpectedRuntimeSessionSwitch:
              unexpectedRuntimeSessionSwitch ?? existingRuntime?.lifecycle.unexpectedRuntimeSessionSwitch,
          }
        : {}),
    },
  });
}

/**
 * Shared dependencies for all cat invocations within one AgentRouter
 */
export interface InvocationDeps {
  readonly turnLifecycleHooks?: HostTurnLifecycleHooks;
  readonly lifecycleDeliveryCursor?: import('../../stores/ports/DeliveryCursorStore.js').DeliveryCursorStore['getCursor'];
  readonly searchConversationMessages?: (
    input: import('@cat-cafe/shared').MessageSearchInput,
    caller: { userId: string; threadId: string; triggerMessageId?: string },
  ) => Promise<import('@cat-cafe/shared').MessageSearchResponse | null>;

  /** F337: tells a mid-turn machine sleep apart from a provider failure and waits for the lid to open. */
  readonly hostSleep?: {
    readonly readEvidence: import('./host-sleep/HostSleepEvidence.js').HostSleepEvidenceReader;
    readonly scheduleContinuation: (input: { readonly invocationId: string; readonly sleptAt: number }) => void;
  };
  /**
   * F337: true once the runtime's own stop began (its stop record targets this process, or the API's
   * SIGTERM arrived); turns ending after it are continued after the restart.
   */
  readonly isRuntimeShuttingDown?: () => boolean | Promise<boolean>;
  /** Scheduler system delivery used to wake a cat whose reply waited for an absent owner without a mention. */
  readonly ownerAskCorrectionDeliver?: (
    opts: import('../../../../../infrastructure/scheduler/types.js').DeliverOpts,
  ) => Promise<string>;
  readonly ordinaryTaskHandoffs?: import('../../../../ball-custody/OrdinaryTaskHandoffService.js').OrdinaryTaskHandoffService;
  readonly resolveInvocationPluginMcpView?: () => Promise<
    import('../../../../../config/capabilities/invocation-plugin-mcp-view.js').InvocationPluginMcpView | undefined
  >;
  readonly resolveTrustedImagePath?: (hmrId: string) => Promise<string | undefined>;
  readonly messageStore?: import('../../stores/ports/MessageStore.js').IMessageStore;
  /** F293: fresh owner-scoped sparse routing projection resolved for every provider generation. */
  readonly routingContextPromptProjection?: import('../../../../routing-context/RoutingContextPromptProjector.js').RoutingContextPromptProjectionPort;
  /** F293: observes routing evidence only after the canonical child terminal is durable. */
  readonly routingDispatchSignalObserver?: import('../../../../routing-context/RoutingDispatchSignalContract.js').RoutingDispatchTerminalObserver;
  /** F296 B3b-1: single owner of context epoch and cold/hot mode for provider-bound invocations. */
  readonly contextEpochOwner?: Pick<ContextEpochOwner, 'resolve' | 'observeCompaction' | 'confirmColdConsumed'>;
  /** Live project-hook auth readiness required before Claude can own a compaction sequence. */
  readonly hookAuthenticationReady?: boolean | (() => boolean);
  /** Active-workspace PreCompact carrier readiness; independent from callback registry recovery. */
  readonly claudeProjectHookCarrierReady?: boolean | ((projectRoot: string) => boolean);
  /**
   * F117 K2: Claude compaction hooks for a carrier that runs them in-process (the Agent SDK carrier).
   * Once wired they are that carrier's own proof: authenticated by construction, registered by it.
   */
  readonly claudeCompactionHooks?: ClaudeCompactionHooksFactory;
  /** F296 B3b-2: shared admission/delivery state machine for dynamic prompt projections. */
  readonly presentationLedger?: Pick<PresentationLedger, 'reserve' | 'commit' | 'release'>;
  readonly createAsrPersonMemoryPresentation?: typeof import('../../../../plugin/host-surface/memory/people/memory-people-presentation.js').createMemoryAsrPersonMemoryPresentation;
  readonly registry: InvocationRegistry;
  readonly sessionManager: SessionManager;
  readonly threadStore: IThreadStore | null;
  readonly apiUrl: string;
  /** Durable child-execution lifecycle truth. Optional only for isolated tests/legacy wiring. */
  readonly turnExecutionStore?: ITurnExecutionStore;
  /** F045 Gap #4: Redis-backed task progress snapshots (optional in memory mode/tests) */
  readonly taskProgressStore?: TaskProgressStore;
  /** F24: Session chain store for context health tracking */
  readonly sessionChainStore?: ISessionChainStore;
  /** F211 Phase A2: runtime sidecar for provider runtime session metadata. */
  readonly runtimeSessionStore?: IRuntimeSessionStore;
  /** F24 Phase B: Session sealer for auto-seal when context threshold reached */
  readonly sessionSealer?: ISessionSealer;
  /** F24 Phase C: Transcript writer for event collection + flush on seal */
  readonly transcriptWriter?: TranscriptWriter;
  /** F24 Phase D: Transcript reader for reading sealed session data */
  readonly transcriptReader?: import('../../session/TranscriptReader.js').TranscriptReader;
  /** F065: Task store for bootstrap task snapshot injection */
  readonly taskStore?: import('../../stores/ports/TaskStore.js').ITaskStore;
  /** F073 P4: Workflow SOP store for SOP stage hint injection */
  readonly workflowSopStore?: import('../../stores/ports/WorkflowSopStore.js').IWorkflowSopStore;
  /** F070 Phase 3a: Execution digest store for dispatch backflow */
  readonly executionDigestStore?: import('../../../../projects/execution-digest-store.js').ExecutionDigestStore;
  /** F089 Phase 2: tmux gateway for agent-in-pane execution */
  readonly tmuxGateway?: TmuxGateway;
  /** F089 Phase 2: agent pane registry for observability */
  readonly agentPaneRegistry?: AgentPaneRegistry;
  /** F155 B-4: Independent guide session store (optional, fallback to threadStore-backed bridge) */
  readonly guideSessionStore?: import('../../../../guides/GuideSessionRepository.js').IGuideSessionStore;
  /** F155 B-6: Dismiss tracker for guide offer suppression */
  readonly dismissTracker?: import('../../../../guides/GuideDismissTracker.js').IGuideDismissTracker;
  /** F229: 猫猫球 settings for duty-cat岗位 prompt injection (optional, fail-open) */
  readonly companionSettings?: import('../../../../concierge/companion-settings.js').ReadCompanionSettings;
  /** F229 Phase B: TriagePlan store for triage-plan marker → confirm/cancel card actions (optional, fail-open) */
  readonly conciergeTriagePlanStore?: import('../../../../concierge/ConciergeTriagePlanStore.js').IConciergeTriagePlanStore;
  /**
   * F247 cloud transport for cloud-only cats (provider='openai-chatgpt-pro').
   * The invocation waits for this bounded Host receipt/failure boundary, then
   * publishes one readable status. It never waits for the cloud cat's eventual
   * MCP response. A missing bridge is an explicit unavailable outcome, not a
   * silent no-op.
   */
  readonly cloudInvokeBridge?: import('../../cloud-bridge/types.js').ICloudInvokeBridge | null;
  /** F247: server-custodied exact-source authorization, issued before Host delivery. */
  readonly cloudReturnGrantStore?: Pick<
    import('../../cloud-bridge/cloud-return-grant.js').CloudReturnGrantStore,
    'issue'
  >;
  /**
   * F254 Phase C: Freshness invocation state store (optional).
   * Used to persist the carrier tier at invocation start so callback routes
   * can derive a RuntimeCapabilityDescriptor without AgentService access.
   */
  readonly freshnessStateStore?: import('../../freshness/FreshnessInvocationStateStore.js').FreshnessInvocationStateStore;
  /** F306: canonical cross-provider request/response surface. */
  readonly runtimeInteractionPort?: import('../../../../runtime-interaction/ports/RuntimeInteractionPort.js').RuntimeInteractionPort;
  /** F287: invocation-bound Cue resolver; receives only server-owned typed seeds. */
  readonly memoryCuePromptService?: MemoryCueInvocationPromptResolver;
  readonly contextSourceAdmission?: Pick<ContextSourceAdmission, 'prepare'>;
  readonly matterOpeningPrompt?: (
    caller: import('../../../../plugin/carrier/plugin-call-context.js').PluginCallContext,
  ) => Promise<string>;
  /** F312: lane-owned standing predicate for an unconsumed canonical Profile revision. */
  readonly profileCueOpportunitySource?: import('../../../../memory/cue/sources/ProfileMemoryCueSource.js').ProfileMemoryCueSource;
  /** F312: lane-owned temporal/subject predicate for one unconsumed F227 Event revision. */
  readonly threadOverviewOpportunitySource?: import('../../../../plugin/host-surface/memory/cue/memory-thread-overview-provider.js').MemoryThreadOverviewCueSource;
  readonly eventCueOpportunitySource?: import('../../../../memory/cue/sources/EventMemoryCueSource.js').EventMemoryCueSource;
  /** F231 canonical owner used only to bind embedded L0 profile bytes to their source lifecycle. */
  readonly profileRepository?: import('../../profile/ProfileRepository.js').FileProfileRepository;
  readonly readOpeningCapsule?: OpeningCapsuleReader;
}

/**
 * Per-invocation parameters
 */
export interface InvocationParams {
  readonly toolEventLog?: ToolEventLog;
  /** Owner-admitted member context; only its declared native MCP and approved prompt are projected. */
  readonly scopedMemberLaunch?: AgentServiceOptions['pluginNativeLaunch'];
  readonly routingAdmission?: import('@cat-cafe/shared').RoutingAdmissionProvenanceV1;
  /** Frozen before execution preflight/child creation; never persisted with its private account material. */
  readonly executionBinding?: FrozenExecutionBinding;
  readonly onRemoteExecutionDispatched?: AgentServiceOptions['onRemoteExecutionDispatched'];
  /** Host-derived Task coordinates and post-Queue-binding launch owner, never package input. */
  readonly liveCompanion?: AgentServiceOptions['liveCompanion'];
  /** Route-owned intent projected to provider behavior only when its provenance permits it. */
  readonly routeIntent?: AgentRouteIntent;
  /** F293: deterministic message scope, independent from provider prompt inference. */
  readonly routingContextIntent?: 'review' | 'architecture';
  /** F293: exact actual-send decision retained until the durable terminal transition. */
  readonly routingDispatchPreflightDecision?: RoutingPreflightDecisionV1;
  readonly catId: CatId;
  readonly service: AgentService;
  /** #1208: one pre-provider capacity owner shared by all invocation consumers. */
  readonly capacitySnapshot?: InvocationCapacitySnapshot;
  /** #1329: route-owned policy identity; execution evidence is refined in this invocation. */
  readonly sessionPolicySnapshot?: SessionPolicySnapshot;
  /** The fully-orchestrated prompt (dynamic context + chain context already prepended by caller) */
  readonly prompt: string;
  /**
   * F296 B3b-1: freeze route-owned dynamic context only after the provider
   * handshake has been normalized by the epoch owner.
   *
   * The result binds prompt bytes and exact body exposure ids to one epoch
   * decision. Returning only a string would let delivery/freshness receipts
   * keep describing the route's stale pre-decision projection.
   */
  readonly contextPromptFactory?: (input: {
    readonly handshake: ContextContinuityHandshake;
    readonly decision: Awaited<ReturnType<ContextEpochOwner['resolve']>>;
    readonly replaySealedHistory?: boolean;
    readonly deferSeenUntilPromptExposure?: boolean;
  }) => Promise<{
    readonly prompt: string;
    readonly promptMessageIds?: readonly string[];
    readonly acknowledgeSeenCursor?: () => Promise<void>;
    /** Existing F296 surface shape; telemetry forwards it without recomputing delta size. */
    readonly deltaSize?: import('../../session/context/context-surface-projection.js').ContextSurfaceProjection['deltaSize'];
  }>;
  /** Rebuild route-owned context when a late native binding turns a resume into a fresh session. */
  readonly rebuildPromptAfterSessionSeal?: () => Promise<string>;
  readonly userId: string;
  /** Strict owner authentication is a separate fact from the tenant-scoped userId. */
  readonly ownerAuthProvenance: import('./owner-auth-provenance.js').OwnerAuthProvenance;
  readonly threadId: string;
  /** F296 B0: ingress provenance and route shape remain independent of carrier identity. */
  readonly invocationOrigin?: InvocationOrigin;
  readonly routeTopology?: RouteTopology;
  /**
   * F247 AC-B1c-2/12: For cloud-cat dispatches via the bridge, the **raw**
   * mention text (the user's / mentioning cat's words — NOT the fully
   * orchestrated `prompt` which includes system context, dynamic injection,
   * chain history etc). Used as the `intent` field in the runtime delta
   * payload so the cloud cat sees what was actually asked.
   *
   * Route-owned provenance. When absent, transport is not attempted because
   * sending the orchestrated prompt would change attribution and payload
   * semantics; the invocation instead publishes an unavailable status.
   */
  readonly mentionContent?: string;
  /**
   * F247 AC-B1c-2/12: For cloud-cat dispatches via the bridge, the catId of
   * the local cat that @ mentioned the cloud cat. Used as `calledBy` in the
   * delta payload so the cloud cat knows whose ack to address.
   *
   * When absent, transport is not attempted (see `mentionContent`).
   */
  readonly mentioningCatId?: CatId;
  /** Server-authored exact source carrier for a queued/direct multi-mention cloud child. */
  readonly cloudDispatchProvenance?: CloudDispatchProvenance;
  /** Reject legacy reconstructed provenance when this invocation came from multi-mention. */
  readonly requiresExactCloudDispatchProvenance?: boolean;
  readonly contentBlocks?: readonly MessageContent[];
  readonly uploadDir?: string;
  readonly signal?: AbortSignal;
  /**
   * F117 KD-22 (J4): arms this member's output timeout (`CLI_TIMEOUT_MS`). Called once when it
   * fires; the route keeps the diagnostics and has the Queue stop the member. Absent → no timeout.
   */
  readonly onMemberTimeout?: (timeout: MemberTimeoutEvent) => void;
  readonly isLastCat: boolean;
  /** Static identity prompt — prepended to prompt on new sessions (gated by F-BLOAT logic) */
  readonly systemPrompt?: string;
  /** F108 fix: InvocationRecordStore's parent invocation ID for worklist key alignment */
  readonly parentInvocationId?: string;
  /** F121: The A2A trigger message ID for auto-replyTo */
  readonly a2aTriggerMessageId?: string;
  /** F153 Phase E: Parent route span — invocation span becomes its child */
  readonly routeSpan?: import('@opentelemetry/api').Span;
  /** F153: mutable ref so caller can capture the invocation span for trace propagation */
  readonly invocationSpanRef?: { current?: import('@opentelemetry/api').Span };
  /** #502 PR2: structured route control state to persist on threshold seal. */
  readonly continuityCapsule?: RouteStateContinuityCapsule;
  /** ADR-042 hard execution boundary for automatic supplement checks. */
  readonly toolExecutionPolicy?: import('../../types.js').ToolExecutionPolicy;
  /** Typed child purpose; never inferred from prompt or logs. */
  readonly executionKind?: TurnExecutionKind;
  /** Typed causal provenance used by history, relevance, and UI projections. */
  readonly executionCausal?: TurnExecutionCausalRefs;
  /**
   * F117 KD-21: this child belongs to an action-fenced dispatch, so it is created with a gated
   * output fence and no settlement path may publish its draft before the fence allows it. Any
   * other child is created open.
   */
  readonly outputFenced?: boolean;
  /** Exact persisted message bodies exposed to this child invocation's prompt. */
  readonly promptMessageIds?: readonly string[];
  /** Persists per-target body exposure after child identity exists and before provider start. */
  readonly onPromptMessagesExposed?: (input: {
    threadId: string;
    userId: string;
    catId: CatId;
    invocationId: string;
    messageIds: readonly string[];
    seenAt: number;
  }) => Promise<void>;
  /** Create the exact child's durable processing response before provider startup. */
  readonly onLifecycleInvocationStarted?: (input: {
    threadId: string;
    userId: string;
    catId: CatId;
    invocationId: string;
    parentInvocationId: string;
    startedAt: number;
  }) => Promise<{
    responseMessageId: string;
    priorFrontierMessageId: string | null;
    activeRun: import('@cat-cafe/shared').LifecycleActiveRun;
  }>;
  /** Bind the exact live provider adapter after provider turn acceptance. */
  readonly onAgentClientActiveRunReady?: (input: {
    catId: CatId;
    dispatcher: import('../../types.js').AgentClientActiveRunDispatcher;
  }) => (() => void) | undefined;
  /** Scope-free seeds are bound only after this child invocation id exists. */
  readonly contextSourceIngress?: ContextSourceIngress;
  readonly memoryCueOpportunitySeeds?: readonly MemoryCueOpportunitySeed[];
  readonly lifecycleProviderPresentation?: InvocationLifecyclePresentation;
  /** F276 trial: source-only ASR scenes bound to their exact owner trigger message. */
  readonly asrPersonMemoryScenes?: readonly import('./lifecycle/turn-source-signals.js').BoundAsrPersonMemoryScene[];
  /** Existing F260 prompt fragments retained when the corresponding subject cue resolves to zero. */
  readonly memoryCueLegacyFallbacks?: readonly {
    seed: MemoryCueOpportunitySeed;
    promptContext: string;
  }[];
  /** One route-level candidate set feeds reading metadata and any private-person cues. */
  readonly entityNudgePresentation?: {
    readonly service: EntityNudgeService;
    readonly candidates: EntityNudgeCandidateBatch;
    readonly sourceMessageId: string;
    readonly seeds?: readonly Extract<MemoryCueOpportunitySeed, { kind: 'subject_seen' }>[];
  };
}

/**
 * Invoke a single cat agent and yield messages.
 *
 * The caller is responsible for:
 * - Building and prepending the system prompt to params.prompt
 * - Accumulating text/metadata from yielded messages
 * - Storing the final response in messageStore
 */
function resolveInvocationMcpServerPath() {
  const configured = process.env.CAT_CAFE_MCP_SERVER_PATH?.trim();
  return configured ? resolve(process.cwd(), configured) : resolveDefaultMcpServerPath();
}

export async function prepareInvocationExecutionBinding(
  deps: Pick<
    InvocationDeps,
    | 'threadStore'
    | 'profileRepository'
    | 'readOpeningCapsule'
    | 'resolveInvocationPluginMcpView'
    | 'turnLifecycleHooks'
    | 'sessionChainStore'
    | 'apiUrl'
  >,
  input: {
    catId: CatId;
    threadId: string;
    userId: string;
    service?: AgentService;
    model?: string;
    signal?: AbortSignal;
    ownerAuthProvenance?: InvocationParams['ownerAuthProvenance'];
    toolExecutionPolicy?: AgentServiceOptions['toolExecutionPolicy'];
    liveCompanion?: AgentServiceOptions['liveCompanion'];
  },
): Promise<FrozenExecutionBinding> {
  input.signal?.throwIfAborted();
  const memberRegistryRevision = catRegistry.getRevision();
  const catConfig = catRegistry.tryGet(input.catId as string)?.config;
  if (!isPublishedCatalogSnapshotCurrent(catConfig))
    throw new ExecutionAdmissionConflict(
      'Member catalog publication is stale; retry after configuration refresh.',
      true,
    );
  const carrier = input.service?.freshnessCarrierCapability?.();
  const declaredImplementation = input.service?.implementationSnapshot?.();
  if (declaredImplementation?.clientId && declaredImplementation.clientId !== catConfig?.clientId)
    throw new StaleServiceSourceConflict(
      'execution_client_changed: 成员与已准备的 client 不一致，请在配置刷新后重试。',
    );
  const implementationSource =
    declaredImplementation ??
    (input.service
      ? {
          key: `builtin:${catConfig?.clientId ?? 'unknown'}/${carrier?.carrier ?? 'unknown'}`,
          generation: agentServiceGeneration(input.service),
        }
      : undefined);
  const implementation = implementationSource ? Object.freeze({ ...implementationSource }) : undefined;
  const captureThread = async () => {
    const workspace = await freezeExecutionWorkspace({
      threadStore: deps.threadStore,
      threadId: input.threadId,
      userId: input.userId,
      provider: catConfig?.clientId,
      ...(input.signal ? { signal: input.signal } : {}),
      requiresAgyWorkspace: Boolean(input.service && requiresAgyThreadWorkspace(input.service)),
      requiresAppServerWorkspace: Boolean(
        catConfig?.clientId === 'openai' &&
          catConfig.carrier === 'app_server' &&
          usesNativeToolConfiguration(catConfig) &&
          matchesRuntimeOfficialAgentProvider(declaredImplementation?.key, codexV2OAuthRoleRef) &&
          matchesRuntimeOfficialAgentProvider(catConfig.agentProvider, codexV2OAuthRoleRef) &&
          !input.toolExecutionPolicy &&
          !input.liveCompanion,
      ),
      allowDefaultWorkspace: Boolean(declaredImplementation?.key.startsWith('plugin:')),
    });
    input.signal?.throwIfAborted();
    const [effort, speed] = await Promise.allSettled([
      preflightRace(
        Promise.resolve().then(() => deps.threadStore?.getMemberEffort?.(input.threadId, input.catId, input.userId)),
        'threadStore.getMemberEffort:execution-binding',
        input.signal,
      ),
      preflightRace(
        Promise.resolve().then(() =>
          catConfig?.clientId === 'openai'
            ? deps.threadStore?.getMemberSpeed?.(input.threadId, input.catId, input.userId)
            : undefined,
        ),
        'threadStore.getMemberSpeed:execution-binding',
        input.signal,
      ),
    ] as const);
    input.signal?.throwIfAborted();
    return {
      workspace,
      threadPreferences: Object.freeze({
        reasoningEffortOverride: effort.status === 'fulfilled' ? effort.value : undefined,
        speedOverride: speed.status === 'fulfilled' ? speed.value : undefined,
        effortReadFailed: effort.status === 'rejected',
        speedReadFailed: speed.status === 'rejected',
      }),
    };
  };
  const { workspace, threadPreferences } = await captureThread();
  const binding = freezeExecutionAccountBinding({
    catId: input.catId,
    catConfig,
    model: input.model,
    workspace,
  });
  const isScopedMember =
    input.toolExecutionPolicy?.mode === 'plugin_native' && Boolean(input.toolExecutionPolicy.memberSession);
  const captureOptions =
    !isScopedMember || carrier?.carrier === 'claude_agent_sdk'
      ? input.service?.captureInvocationOptions?.bind(input.service)
      : undefined;
  const captureOpenCodeMcp =
    !isScopedMember &&
    catConfig?.clientId === 'opencode' &&
    binding.resolvedAccount &&
    resolveEffectiveOpenCodeModel(catConfig.provider?.trim() || undefined, binding.executionPreferences?.model?.trim())
      ? {
          mcpServerPath: resolveInvocationMcpServerPath(),
          ...(workspace.workingDirectory ? { allowedWorkspaceDirs: resolve(workspace.workingDirectory) } : {}),
        }
      : undefined;
  const exposureProject = pluginMcpExposureProject(
    workspace.threadProjectPath,
    workspace.usesDefaultWorkspace && catConfig?.carrier === 'app_server' ? undefined : workspace.workingDirectory,
  );
  const mcpTransport = isScopedMember ? 'stdio' : (process.env.CAT_CAFE_MCP_TRANSPORT ?? 'shared');
  const captureSharedMcp =
    !isScopedMember &&
    catConfig?.provider !== 'openai-chatgpt-pro' &&
    catConfig?.mcpSupport !== false &&
    input.toolExecutionPolicy?.mode !== 'read_only';
  let isPluginMcpCurrent = () => true;
  const mcpSources = await captureInvocationMcpSources(() =>
    withEnvironmentReferenceOverrides(binding.accountEnv ?? {}, async () =>
      captureOptions || captureOpenCodeMcp || captureSharedMcp
        ? await preflightRace(
            Promise.resolve().then(async () => {
              const view = isScopedMember ? undefined : await deps.resolveInvocationPluginMcpView?.();
              isPluginMcpCurrent = () => view?.isCurrent?.() !== false;
              input.signal?.throwIfAborted();
              return withInvocationPluginMcpView(
                async () => {
                  const providerOptions = captureOptions
                    ? await captureOptions({
                        signal: input.signal,
                        workingDirectory: workspace.workingDirectory,
                        ...(workspace.usesDefaultWorkspace ? { usesDefaultWorkspace: true } : {}),
                        toolExecutionPolicy: input.toolExecutionPolicy,
                        accountEnv: binding.accountEnv,
                        accountRef: binding.resolvedAccount?.id,
                        mcpSupport: binding.catConfig?.mcpSupport !== false,
                        liveCompanion: input.liveCompanion,
                      })
                    : undefined;
                  input.signal?.throwIfAborted();
                  const openCodeMcpConfig = captureOpenCodeMcp
                    ? await captureOpenCodeMcpConfig(
                        binding.projectRoot,
                        input.catId,
                        captureOpenCodeMcp,
                        workspace.workingDirectory,
                      )
                    : undefined;
                  input.signal?.throwIfAborted();
                  const sharedMcpContext = captureSharedMcp
                    ? await prepareSharedMcpLaunch({
                        catId: input.catId,
                        apiUrl: deps.apiUrl,
                        workingDirectory: workspace.workingDirectory,
                        transport: mcpTransport,
                      })
                    : undefined;
                  return {
                    ...(providerOptions ? { providerOptions } : {}),
                    ...(openCodeMcpConfig ? { openCodeMcpConfig } : {}),
                    sharedMcpLaunch: { transport: mcpTransport, context: sharedMcpContext },
                  };
                },
                view,
                input.ownerAuthProvenance === 'strict' && exposureProject
                  ? { kind: 'member', projectRoot: exposureProject, memberCatId: input.catId }
                  : undefined,
              );
            }),
            'service.captureInvocationOptions:execution-binding',
            input.signal,
          )
        : { sharedMcpLaunch: { transport: mcpTransport } },
    ),
  );
  const captured = mcpSources.value;
  const captureL0 =
    catConfig &&
    (input.service?.injectsL0Natively?.() ||
      catConfig.clientId === 'opencode' ||
      binding.registeredAcpLaunch?.agyProfile !== undefined);
  const sessionDeadline = AbortSignal.timeout(LIFECYCLE_HOOK_DEADLINES['session.init'].totalMs);
  const sessionSignal = input.signal ? AbortSignal.any([input.signal, sessionDeadline]) : sessionDeadline;
  const activeSession =
    deps.turnLifecycleHooks && !isScopedMember
      ? await preflightRace(
          Promise.resolve(deps.sessionChainStore?.getActive(input.catId, input.threadId, input.userId)),
          'session-lifecycle-snapshot',
          sessionSignal,
        ).catch(() => undefined)
      : undefined;
  const sessionFragments = isScopedMember
    ? []
    : ((await deps.turnLifecycleHooks?.collectSessionInit(
        {
          ownerUserId: input.userId,
          catId: input.catId,
          threadId: input.threadId,
          sessionEpoch: activeSession?.seq ?? 0,
          scope: 'owner',
          existingFingerprints: {},
        },
        sessionSignal,
      )) ?? []);
  const hasSessionIdentity = sessionFragments.some(({ fragment }) => fragment.section === 'identity_context');
  const openingCapsule =
    !hasSessionIdentity && captureL0 && !isScopedMember
      ? ((await deps.readOpeningCapsule?.(input.userId)) ?? null)
      : null;
  input.signal?.throwIfAborted();
  const currentThread = await captureThread();
  const workspaceChanged = (
    ['workingDirectory', 'workingProjectRoot', 'threadProjectPath', 'usesDefaultWorkspace'] as const
  ).some((key) => workspace[key] !== currentThread.workspace[key]);
  if (workspaceChanged || !isDeepStrictEqual(threadPreferences, currentThread.threadPreferences))
    throw new ExecutionAdmissionConflict(
      'Thread execution configuration changed during admission; retry this invocation.',
      true,
    );
  if (catRegistry.getRevision() !== memberRegistryRevision || !isPublishedCatalogSnapshotCurrent(catConfig))
    throw new ExecutionAdmissionConflict(
      'Member configuration changed during execution admission; retry this invocation.',
      true,
    );
  const currentAccountBinding = freezeExecutionAccountBinding({
    catId: input.catId,
    catConfig,
    model: input.model,
    workspace,
  });
  if (!isDeepStrictEqual(binding, currentAccountBinding))
    throw new ExecutionAdmissionConflict(
      'Execution configuration changed during execution admission; retry this invocation.',
      true,
    );
  if (
    input.service?.implementationSnapshot &&
    !isDeepStrictEqual(input.service.implementationSnapshot(), implementation)
  )
    throw new ExecutionAdmissionConflict('session_host_generation_changed', true);
  if (!mcpSources.isCurrent())
    throw new ExecutionAdmissionConflict(
      'MCP configuration changed during execution admission; retry this invocation.',
      true,
    );
  if (!isPluginMcpCurrent())
    throw new ExecutionAdmissionConflict(
      'Plugin MCP activation changed during execution admission; retry this invocation.',
      true,
    );
  const frozenL0Input = captureL0
    ? captureInvocationL0Input(
        isScopedMember
          ? {
              catId: input.catId,
              catConfig,
              model:
                (catConfig.clientId === 'kimi' && binding.accountEnv?.KIMI_MODEL_NAME) ||
                binding.executionPreferences?.model ||
                catConfig.defaultModel,
              projection: 'scoped-member',
            }
          : {
              catId: input.catId,
              catConfig,
              userId: input.userId,
              model: binding.executionPreferences?.model,
              profileRepository: deps.profileRepository,
              openingCapsule,
            },
      )
    : undefined;
  const prepared = {
    ...binding,
    ...deepFreeze(captured),
    memberRegistryRevision,
    ...(implementation ? { implementation } : {}),
    threadPreferences,
    ...(frozenL0Input ? { frozenL0Input } : {}),
    ...(sessionFragments.length ? { sessionFragments: Object.freeze(sessionFragments) } : {}),
  };
  return Object.freeze({
    ...prepared,
    hostExecutionBoundary: captureHostExecutionBoundary(prepared, carrier?.carrier ?? 'undeclared'),
  });
}

export async function* invokeSingleCat(deps: InvocationDeps, params: InvocationParams): AsyncIterable<AgentMessage> {
  const invocationDeps = params.scopedMemberLaunch ? scopedMemberInvocationDeps(deps) : deps;
  const services = new InvocationServiceScope();
  try {
    const service = params.executionBinding ? params.service : services.pin(params.service);
    let executionBinding: FrozenExecutionBinding;
    try {
      executionBinding =
        params.executionBinding ?? (await prepareInvocationExecutionBinding(invocationDeps, { ...params, service }));
      if (deps.threadStore && !executionBinding.workspace.workingDirectory && requiresAgyThreadWorkspace(service))
        throw new Error('AGY requires a thread projectPath before provider startup.');
    } catch (error) {
      yield {
        type: 'error',
        catId: params.catId,
        errorCode:
          error instanceof ExecutionAdmissionConflict ? 'execution_binding_conflict' : 'execution_binding_unavailable',
        error: error instanceof Error ? error.message : 'Execution binding is unavailable',
        timestamp: Date.now(),
      };
      yield { type: 'done', catId: params.catId, timestamp: Date.now() };
      return;
    }
    yield* invokePreparedSingleCat(invocationDeps, { ...params, executionBinding, service });
  } finally {
    await services.dispose();
  }
}

async function* invokePreparedSingleCat(deps: InvocationDeps, params: InvocationParams): AsyncIterable<AgentMessage> {
  const { registry, sessionManager, threadStore, apiUrl } = deps;
  const { catId, userId, threadId, isLastCat, signal: callerSignal } = params;
  const frozenExecutionBinding = params.executionBinding;
  if (!frozenExecutionBinding) throw new Error('Invocation requires its frozen execution binding');
  const service = params.service;
  let prompt = params.prompt;
  const invocationPromptAdditions: string[] = [];
  const originTriggerMessageId = params.a2aTriggerMessageId ?? params.executionCausal?.triggerMessageId;
  const effectiveToolExecutionPolicy =
    params.scopedMemberLaunch && params.toolExecutionPolicy
      ? normalizeToolExecutionPolicy(params.toolExecutionPolicy)
      : params.toolExecutionPolicy;
  const scopedMemberLaunch = captureScopedMemberLaunch(params, frozenExecutionBinding.workspace.workingDirectory);
  const isScopedMember = scopedMemberLaunch !== undefined;
  const usesOpenCodeRunJson =
    !isScopedMember &&
    matchesRuntimeOfficialAgentProvider(frozenExecutionBinding.implementation?.key, openCodeV2CanaryRoleRef);
  const requiresStrictSavedResume =
    !isScopedMember &&
    service.requiresExactSavedResume?.({
      registeredAcpLaunch: frozenExecutionBinding.registeredAcpLaunch,
      executionPreferences: frozenExecutionBinding.executionPreferences,
    }) === true;
  await scopedMemberLaunch?.assertCurrent();
  const retryPolicy = service.retryPolicy;
  assertToolExecutionPolicySupported(service, effectiveToolExecutionPolicy);
  const freshnessCarrierCapability = service.freshnessCarrierCapability?.(
    params.liveCompanion ? { liveCompanion: params.liveCompanion } : undefined,
  ) ?? {
    provider: 'other' as const,
    carrier: 'other' as const,
    deliverySemantics: 'undeclared' as const,
    activeInvocationGuidance: 'undeclared' as const,
  };
  let invocationCapacitySnapshot = params.capacitySnapshot;
  const isAgyAcp = freshnessCarrierCapability.carrier === 'agy_acp';
  const isRegisteredKimi = matchesRuntimeOfficialAgentProvider(
    frozenExecutionBinding.implementation?.key,
    kimiAdapterRef,
  );
  const selectsAcp = frozenExecutionBinding.executionPreferences?.carrier === 'acp';
  const isRegisteredKimiPrint =
    freshnessCarrierCapability.carrier === 'kimi_stream_json' &&
    isRegisteredKimi &&
    !selectsAcp &&
    !frozenExecutionBinding.registeredAcpLaunch;
  const restoresRegisteredIdentityHistory =
    !isScopedMember &&
    !frozenExecutionBinding.registeredAcpLaunch &&
    (!selectsAcp || isRegisteredKimi) &&
    (isRegisteredKimiPrint || service.restoresHistoryOnIdentityChange === true);
  const deferKimiPromptCoverage = isRegisteredKimiPrint && Boolean(params.contextPromptFactory);

  // F247 KD-17: cloud-only cats skip provider CLI dispatch, but still own a
  // normal durable child invocation. The bounded Host transport branch runs
  // after invocation creation/body exposure so Queue and F167 can bind the
  // exact source to one terminal outcome.
  const cloudOnlyConfig = frozenExecutionBinding.catConfig;
  const isCloudOnlyInvocation = cloudOnlyConfig?.provider === 'openai-chatgpt-pro';

  // F198 Bug #3: a bg carrier has no stable per-conversation sessionId — the
  // daemon forks a fresh UUID every `--bg --resume` round. Derive a stable
  // chainKey anchor so sessionId resolution / resume mutex / session_init
  // record reuse / done bookkeeping all route through it instead of the
  // rotating cliSessionId. Non-bg services are untouched (usesChainKeyResume
  // defaults false → bgChainKey stays undefined and every existing path runs).
  const isBgCarrier = service.usesChainKeyResume?.() ?? false;
  const bgChainKey = isBgCarrier
    ? threadId === 'default'
      ? `bg:${threadId}:${userId}:${catId}`
      : `bg:${threadId}:${catId}`
    : undefined;

  const reportSlowPreparation = (stage: string, startedAt: number) => {
    const durationMs = performance.now() - startedAt;
    if (durationMs >= 1_000) {
      log.info(
        { threadId, catId, parentInvocationId: params.parentInvocationId, stage, durationMs },
        'Slow invocation preparation stage',
      );
    }
  };
  const managedWorkStartedAt = performance.now();
  const managedWorkBinding = await resolveManagedWorkInvocationBinding({
    ownerAuthProvenance: params.ownerAuthProvenance,
    ownerUserId: userId,
    threadId,
    executorCatId: catId,
    threadStore,
    ...(deps.workflowSopStore ? { workflowSopStore: deps.workflowSopStore } : {}),
  });

  reportSlowPreparation('managed_work_binding', managedWorkStartedAt);

  const sharedMcpLaunch = frozenExecutionBinding.sharedMcpLaunch;
  if (!sharedMcpLaunch) throw new Error('Shared MCP admission snapshot unavailable');
  const { transport: mcpTransport, context: admittedSharedMcpContext } = sharedMcpLaunch;
  const sharedMcpContext = isScopedMember ? undefined : admittedSharedMcpContext;
  // #1838: an earlier execution of this exact role that a Windows host job or its exact controller
  // API still owns is a live writer on the same native session; a per-process session mutex cannot
  // see it across API instances. Only that positive proof refuses entry, and it must refuse before
  // registry.create, which replaces the live turn's callback credential. An unknown or unlinked one
  // is no live owner and settles through the ordinary #1849 path, so it never blocks.
  if (process.platform === 'win32' && deps.turnExecutionStore) {
    callerSignal?.throwIfAborted();
    const runningReadStartedAt = performance.now();
    const running = await deps.turnExecutionStore.listRunningByUser(userId);
    reportSlowPreparation('running_execution_lookup', runningReadStartedAt);
    const ownerProbeStartedAt = performance.now();
    const liveOwner = await findWindowsLiveOwner({
      store: deps.turnExecutionStore,
      records: running.filter((record) => record.threadId === threadId && record.catId === catId),
    });
    reportSlowPreparation('windows_prior_owner_probe', ownerProbeStartedAt);
    if (liveOwner) {
      // Refused like any admission that ends before an invocation exists: an error, then done.
      yield {
        type: 'error',
        catId,
        errorCode: 'prior_provider_live_owner',
        error: `同一角色的上一轮执行仍有存活的 owner，暂不能开始新任务。阻塞执行 invocationId=${liveOwner.invocationId}`,
        timestamp: Date.now(),
      };
      yield { type: 'done', catId, timestamp: Date.now() };
      return;
    }
  }
  const registryStartedAt = performance.now();
  const { invocationId, callbackToken } = await registry.create(
    userId,
    catId,
    threadId,
    params.parentInvocationId,
    params.a2aTriggerMessageId,
    effectiveToolExecutionPolicy,
    // The exact A2A source is server-owned callback identity. Do not make it
    // depend on a second optional causal alias used by direct invocations.
    params.a2aTriggerMessageId ?? params.executionCausal?.triggerMessageId,
    params.ownerAuthProvenance,
    managedWorkBinding,
    sharedMcpContext,
  );
  reportSlowPreparation('invocation_registration', registryStartedAt);
  let invocationMcpCredentialFile: string | undefined;
  let invocationHasAuthoritativeUsage = false;
  let invocationPolicyRecordId: string | undefined;
  let invocationPolicyPersistenceReady = false;
  let invocationPolicyExecutionPersisted = false;
  const hasContinuityBootstrap = Boolean(params.contextPromptFactory || params.rebuildPromptAfterSessionSeal);
  let invocationPolicySnapshot = resolveManagedSessionPolicySnapshot({
    catId: catId as string,
    ...(params.sessionPolicySnapshot ? { base: params.sessionPolicySnapshot } : {}),
    evidence: {
      capacitySnapshot: invocationCapacitySnapshot,
      authoritativeUsage: false,
      sessionRotation: Boolean(deps.sessionChainStore && deps.sessionSealer),
      continuityBootstrap: hasContinuityBootstrap,
    },
  });
  const refreshInvocationPolicyExecution = async (): Promise<void> => {
    invocationPolicySnapshot = resolveManagedSessionPolicySnapshot({
      catId: catId as string,
      base: invocationPolicySnapshot,
      evidence: {
        capacitySnapshot: invocationCapacitySnapshot,
        authoritativeUsage: invocationHasAuthoritativeUsage,
        sessionRotation: Boolean(deps.sessionChainStore && deps.sessionSealer),
        continuityBootstrap: hasContinuityBootstrap,
      },
    });
    if (deps.sessionChainStore && invocationPolicyRecordId && invocationPolicyPersistenceReady) {
      invocationPolicyExecutionPersisted = false;
      const persisted = await persistManagedSessionPolicy(
        deps.sessionChainStore,
        invocationPolicyRecordId,
        invocationPolicySnapshot,
      );
      if (!persisted) throw new Error('session_policy_snapshot_persist_failed');
      invocationPolicyExecutionPersisted = true;
    }
  };
  const executionKind = params.executionKind ?? 'ordinary';
  const executionParentInvocationId = params.parentInvocationId ?? invocationId;
  const executionStartedAt = Date.now();
  let promptMessageIds = [...new Set(params.promptMessageIds ?? [])];
  /**
   * F296 B4 (Sol review #5): a stable array the recovery anchor can hold on to.
   *
   * With a preflight carrier the real ids only exist once `settle` has run the
   * context prompt factory — long after `baseOptions` was built. Reassigning
   * `promptMessageIds` would leave the anchor pointing at a stale array, so the
   * anchor gets this one and it is updated in place.
   */
  const anchorPromptMessageIds: string[] = [...promptMessageIds];
  const syncAnchorPromptMessageIds = (): void => {
    anchorPromptMessageIds.length = 0;
    anchorPromptMessageIds.push(...promptMessageIds);
  };
  const bindCurrentPromptCoverage = async () => {
    if (!deps.turnExecutionStore || promptMessageIds.length === 0) return;
    const bound = await deps.turnExecutionStore.bindCoveredMessageIds(invocationId, promptMessageIds);
    if (bound.outcome === 'conflict' || bound.outcome === 'not_found')
      throw new Error(`turn_execution_prompt_coverage_${bound.outcome}:${invocationId}`);
  };
  let awaitingKimiPromptExposure = deferKimiPromptCoverage;
  let acknowledgeProjectedSeenCursor: (() => Promise<void>) | undefined;
  const recordedPromptMessageIds = new Set<string>();
  const exposeCurrentPromptMessages = async (): Promise<void> => {
    if (!params.onPromptMessagesExposed) return;
    const unrecorded = promptMessageIds.filter((messageId) => !recordedPromptMessageIds.has(messageId));
    if (unrecorded.length === 0) return;
    await params.onPromptMessagesExposed({
      threadId,
      userId,
      catId,
      invocationId,
      messageIds: unrecorded,
      seenAt: Date.now(),
    });
    for (const messageId of unrecorded) recordedPromptMessageIds.add(messageId);
  };
  let ownsTurnExecution = false;
  let turnExecutionFailureReason: string | undefined;
  let turnExecutionInterruptionReason: string | undefined;
  let turnExecutionCompletedSuccessfully = false;
  let routingDispatchFailureClass: RoutingDispatchFailureClass | undefined;
  let routingFailureObservedAt: number | undefined;
  // F337: whether the host, not the provider, cut this turn off: the runtime's own stop (it kills provider
  // children before the API exits) or a machine sleep. Read once, at the first failure; null = the
  // provider's own failure, or no readable evidence.
  type HostCut = { readonly kind: HostCutKind; readonly sleptAt?: number };
  let hostCut: HostCut | null | undefined;
  // A turn that was itself a continuation is not woken again (loop guard), so it must not promise to be.
  let hostCutRepeat = false;
  const resolveHostCut = async (): Promise<HostCut | null> => {
    if (hostCut !== undefined) return hostCut;
    hostCut = null;
    if (await deps.isRuntimeShuttingDown?.()) {
      hostCut = { kind: 'restart_shutdown' };
    } else if (deps.hostSleep) {
      const failedAt = Date.now();
      try {
        const evidence = await deps.hostSleep.readEvidence({ from: executionStartedAt, to: failedAt });
        const sleep = findSleepInterruption(evidence, { turnStartedAt: executionStartedAt, failedAt });
        if (sleep) hostCut = { kind: 'host_sleep', sleptAt: sleep.sleptAt };
      } catch {
        hostCut = null;
      }
    }
    const triggerMessageId = params.executionCausal?.triggerMessageId ?? params.a2aTriggerMessageId;
    if (hostCut && triggerMessageId) {
      try {
        hostCutRepeat = isContinuationMessage(await deps.messageStore?.getById(triggerMessageId));
      } catch {
        // Unknown trigger: do not promise a wake the loop guard may refuse.
        hostCutRepeat = true;
      }
    }
    return hostCut;
  };
  /** The host cut the turn off, the provider did not fail: no availability penalty. */
  const clearDispatchFailure = (): void => {
    routingDispatchFailureClass = undefined;
    routingFailureObservedAt = undefined;
  };
  /**
   * At a stop that is not a provider error event (an exception, a consumer that stopped reading): once
   * the runtime's stop began, it is that cut. A cut seen earlier in the turn stands.
   */
  const cutAtStop = async (): Promise<(typeof HOST_CUT)[HostCutKind] | undefined> => {
    const resolved = hostCut === undefined && (await deps.isRuntimeShuttingDown?.()) ? await resolveHostCut() : hostCut;
    if (!resolved) return undefined;
    const cut = HOST_CUT[resolved.kind];
    turnExecutionFailureReason = hostCutRepeat ? cut.repeatTerminalReason : cut.terminalReason;
    clearDispatchFailure();
    return cut;
  };
  const noteProviderFailure = async (out: AgentMessage): Promise<void> => {
    const resolved = await resolveHostCut();
    if (!resolved) {
      turnExecutionFailureReason ??= 'provider_execution_failed';
      return;
    }
    const cut = HOST_CUT[resolved.kind];
    turnExecutionFailureReason ??= hostCutRepeat ? cut.repeatTerminalReason : cut.terminalReason;
    clearDispatchFailure();
    // Say so in the reply the owner and the waiting caller read; the response reason comes from
    // `done.errorCode`, so carry the cut there for receipts too.
    const note = hostCutRepeat ? cut.repeatNote : cut.note;
    if (out.type === 'error') out.error = `${out.error ?? ''}${note}`.trim();
    if (out.type === 'done') out.errorCode = hostCutRepeat ? cut.repeatErrorCode : cut.errorCode;
  };
  // F153: Record cat invocation count with trigger type
  const triggerType = params.a2aTriggerMessageId ? 'mention' : params.parentInvocationId ? 'routing' : 'default';
  catInvocationCount.add(1, { [AGENT_ID]: catId, [TRIGGER]: triggerType });

  // F117 KD-22 (J4): this member's one timeout — no output for CLI_TIMEOUT_MS (0 = never). When it
  // fires the member is stopped the way Stop stops it (reason `timeout`), through the caller's
  // signal, so the run winds down through the same path as a Stop.
  const onMemberTimeout = params.onMemberTimeout;
  const memberTimeout = onMemberTimeout
    ? new MemberOutputTimeout({
        timeoutMs: resolveCliTimeoutMs(undefined),
        probeProcess: () => readProcessActivity(invocationId),
        invocationId,
        onTimeout: (diagnostics) => {
          log.warn({ invocationId, catId, threadId, diagnostics }, 'Member output timeout fired; stopping the member');
          onMemberTimeout({ executionId: executionParentInvocationId, diagnostics });
        },
      })
    : undefined;
  // A run without a caller signal (no Queue slot) can still be torn down only by its own end.
  const signal: AbortSignal = callerSignal ?? new AbortController().signal;

  log.info({ invocationId, catId, threadId, userId }, 'Created invocation');

  const callbackEnv: Record<string, string> = {
    CAT_CAFE_API_URL: apiUrl,
    // Internal, non-secret control-plane identity. The child invocation id below
    // authenticates callbacks; this parent id lets a tracker-less supervisor be
    // projected and canceled against the same execution handle as Queue/UI.
    CAT_CAFE_EXECUTION_ID: executionParentInvocationId,
    CAT_CAFE_INVOCATION_ID: invocationId,
    CAT_CAFE_CALLBACK_TOKEN: callbackToken,
    CAT_CAFE_USER_ID: userId,
    CAT_CAFE_CAT_ID: catId,
    // F061 Bug-F cold-start (codex peer review on 47922fe7): cat_cafe_list_session_chain
    // requires threadId; without it, Bengal's cold-start prompt step 1 fails with
    // "missing required parameter". Inject the live threadId so prompt template
    // can resolve to a concrete value.
    CAT_CAFE_THREAD_ID: threadId,
    ...(effectiveToolExecutionPolicy?.mode === 'read_only' ? { CAT_CAFE_READONLY: 'true' } : {}),
    // F254 AC-C2: Runtime mode for freshness gate descriptor derivation.
    // The MCP server reads this to construct RuntimeCapabilityDescriptor,
    // which parameterizes held/notice behavior per carrier tier.
    // carrierTier is extracted after this block and persisted to Redis
    // via freshnessStateStore.setCarrierTier() (producer side of AC-C2).
    ...((service as unknown as { _carrierTier?: string })._carrierTier
      ? { CAT_CAFE_RUNTIME_MODE: (service as unknown as { _carrierTier: string })._carrierTier }
      : {}),
    ...(process.env.CAT_CAFE_SIGNAL_USER ? { CAT_CAFE_SIGNAL_USER: process.env.CAT_CAFE_SIGNAL_USER } : {}),
    // Per-cat git author identity (W1: cats are Agents with identity).
    // GIT_AUTHOR_NAME/GIT_COMMITTER_NAME override the runtime git config's pinned
    // user.name so each cat's commits carry its own name instead of all collapsing
    // to one. Model comes from the admitted choices used for the system-prompt
    // identity line, so the author name
    // tracks the cat's real model (opus-45 → claude-opus-4-8), not the catId or a stale
    // catalog copy. Email is intentionally NOT set — it inherits git config (the operator's
    // GitHub noreply account) so contribution-graph attribution stays on one account
    // while the name distinguishes the cat. (operator directive 2026-05-28)
    ...buildCatGitIdentityEnv(
      catId as string,
      frozenExecutionBinding.catConfig?.breedId,
      frozenExecutionBinding.executionPreferences?.model,
    ),
  };

  // #1092 / #1099 review P1: persistent provider carriers (ACP and pooled Codex)
  // allocate a nonce credential path at session acquisition — NOT here. A deterministic
  // per-(thread,cat) path written before exclusive session ownership lets a superseded
  // or concurrently rejected process read newer invocation credentials and defeat
  // registry.isLatest(). Per-invocation carriers keep using their frozen env directly.

  // F254 AC-C2: Persist carrier tier at invocation start (fire-and-forget, fail-open).
  // Callback routes read this via FreshnessInvocationStateStore.get() to derive
  // RuntimeCapabilityDescriptor — closing the producer/consumer chain.
  const carrierTier = (service as unknown as { _carrierTier?: string })._carrierTier;
  if (deps.freshnessStateStore && carrierTier) {
    deps.freshnessStateStore.setCarrierTier(invocationId, carrierTier).catch(() => {
      // Fail-open: Redis write failure must not block invocation.
    });
  }

  let contextSourceDecision: ContextSourceDecision | undefined;
  const contextSourceBudget = new ContextSourceWorkBudget();
  let sourceRefreshRequired = false;
  let lifecycleCollection: Promise<readonly PresentedLifecycleHookFragment[]> | undefined;
  let lifecycleProviderPlans: readonly PreparedLifecyclePresentation[] = [];
  let preparedLifecycleAttemptRef: string | undefined;
  let lifecyclePayload: TurnInitPayload | undefined;
  let lifecycleDeadlineAt = 0;
  let lifecycleAssistantMessageRef: string | undefined;
  let lifecycleUsage: { inputTokens?: number; outputTokens?: number } | undefined;
  let lifecycleFragments: readonly PresentedLifecycleHookFragment[] = [];
  let sentLifecycleFragments: readonly PresentedLifecycleHookFragment[] = [];
  let submittedLifecycle:
    | {
        readonly generationId: string;
        readonly wireBody: string;
        readonly needsTransportAck: boolean;
        readonly fragments: readonly PresentedLifecycleHookFragment[];
      }
    | undefined;
  let confirmedLifecycleFragments: readonly PresentedLifecycleHookFragment[] = [];
  let lifecycleSourceWithdrawn = false;
  const invalidSourceKeys = new Set<string>();
  let memoryCuePresentationEnvelopes: readonly InvocationPresentationEnvelope[] = [];
  let omittedMemoryCueOpportunityIds: readonly string[] = [];
  let entityNudgePromptPresentation: EntityNudgePromptPresentation | undefined;
  let queuedOpeningChecked = false;
  let unsentQueuedOpening: readonly InvocationPresentationEnvelope[] = [];
  let preserveUnsentOpening = false;
  const resolveInvocationMemoryCues = async (): Promise<void> => {
    invocationPromptAdditions.length = 0;
    if (isScopedMember) return;
    if (deps.matterOpeningPrompt && params.ownerAuthProvenance === 'strict') {
      invocationPromptAdditions.push(
        await deps.matterOpeningPrompt({
          userId,
          catId,
          threadId,
          invocationId,
          assertCurrent: async () => signal.throwIfAborted(),
        }),
      );
    }
    if (deps.runtimeInteractionPort && params.ownerAuthProvenance === 'strict') {
      try {
        const pendingDecisionPrompt = await deps.runtimeInteractionPort.pendingConversationDecisionPrompt(
          userId,
          threadId,
          catId,
          originTriggerMessageId,
        );
        if (pendingDecisionPrompt) invocationPromptAdditions.push(pendingDecisionPrompt);
      } catch (err) {
        log.warn({ err, invocationId, threadId, catId }, '[F306] Pending conversation decision prompt failed closed');
      }
    }
    memoryCuePresentationEnvelopes = preserveUnsentOpening
      ? unsentQueuedOpening.filter((item) => !invalidSourceKeys.has(memoryCuePresentationKey(item)))
      : [];
    omittedMemoryCueOpportunityIds = [];
    let queuedOpeningId: string | undefined;
    const serverScope = { ownerUserId: userId, threadId, invocationId };
    let seeds = params.memoryCueOpportunitySeeds ?? [];
    if (deps.contextSourceAdmission && contextSourceDecision && params.contextSourceIngress && !params.liveCompanion) {
      const seed = await contextSourceBudget
        .run((signal) =>
          deps.contextSourceAdmission!.prepare({
            scope: serverScope,
            consumerCatId: catId,
            signal,
            exactSourceMessageId: params.executionCausal?.triggerMessageId,
            ingress: params.contextSourceIngress,
            ownerAuthProvenance: params.ownerAuthProvenance,
            decision: contextSourceDecision!,
            now: Date.now(),
          }),
        )
        .catch((err) => {
          log.warn({ err, invocationId }, '[F321] context source admission omitted');
          return null;
        });
      if (seed) {
        seeds = [...seeds, seed];
      }
    }
    const fallbacks = params.memoryCueLegacyFallbacks;
    if (
      deps.profileCueOpportunitySource &&
      params.invocationOrigin === 'interactive' &&
      params.ownerAuthProvenance === 'strict'
    ) {
      try {
        const profileSeed = await deps.profileCueOpportunitySource.prepareOpportunity({
          ownerUserId: userId,
          occurredAt: Date.now(),
        });
        if (profileSeed) seeds = [...seeds, profileSeed];
      } catch (err) {
        log.warn({ err, invocationId, threadId, catId }, '[F312] Profile cue predicate failed closed');
      }
    }
    if (
      deps.eventCueOpportunitySource &&
      params.invocationOrigin === 'interactive' &&
      params.ownerAuthProvenance === 'strict'
    ) {
      try {
        const eventSeed = await deps.eventCueOpportunitySource.prepareOpportunity({
          ownerUserId: userId,
          threadId,
          occurredAt: Date.now(),
        });
        if (eventSeed) seeds = [...seeds, eventSeed];
      } catch (err) {
        log.warn({ err, invocationId, threadId, catId }, '[F312] Event cue predicate failed closed');
      }
    }
    if (
      deps.threadOverviewOpportunitySource &&
      // Live admission stores a Host bootstrap message, not the owner's first
      // spoken request. Do not run the opening librarian before RTC is ready.
      !params.liveCompanion &&
      params.ownerAuthProvenance === 'strict' &&
      (params.invocationOrigin === 'interactive' ||
        (!queuedOpeningChecked &&
          params.contextSourceIngress?.kind === 'owner' &&
          params.contextSourceIngress.freshOwnerOpening &&
          params.contextSourceIngress.sourceMessageId === params.executionCausal?.triggerMessageId))
    ) {
      if (params.contextSourceIngress?.freshOwnerOpening) queuedOpeningChecked = true;
      try {
        const seed = await deps.threadOverviewOpportunitySource.prepareOpportunity({
          ownerUserId: userId,
          threadId,
          consumerCatId: catId as string,
          sourceMessageId: params.executionCausal?.triggerMessageId,
          occurredAt: Date.now(),
          signal,
        });
        if (seed) {
          seeds = [...seeds, seed];
          if (params.contextSourceIngress?.freshOwnerOpening) {
            queuedOpeningId = memoryCueOpportunityId(seed, serverScope);
          }
        }
      } catch (err) {
        log.warn({ err, invocationId, threadId }, '[F321] thread opening predicate failed closed');
      }
    }
    if (!deps.memoryCuePromptService || seeds.length === 0) return;
    try {
      const cueResolution = await deps.memoryCuePromptService.resolve({
        seeds,
        serverScope,
        now: Date.now(),
        consumerCatId: catId as string,
        contextSourceBudget,
        signal,
      });
      const typedEnvelopes = cueResolution.presentationEnvelopes ?? [];
      if (cueResolution.promptSegment && typedEnvelopes.length === 0) {
        throw new Error('memory_cue_presentation_envelope_unavailable');
      }
      const resolvedEnvelopes = typedEnvelopes
        .filter((envelope) => !invalidSourceKeys.has(memoryCuePresentationKey(envelope)))
        .map((envelope) => ({
          ...envelope,
          ...(envelope.validateCurrent
            ? {
                validateCurrent: async () => {
                  const key = memoryCuePresentationKey(envelope);
                  if (invalidSourceKeys.has(key)) return false;
                  if (await envelope.validateCurrent!()) return true;
                  invalidSourceKeys.add(key);
                  return false;
                },
              }
            : {}),
          receipt: { domain: 'memory_cue' as const, receipt: envelope.receipt },
        }));
      memoryCuePresentationEnvelopes = [...memoryCuePresentationEnvelopes, ...resolvedEnvelopes];
      const overview = deps.threadOverviewOpportunitySource;
      if (queuedOpeningId && overview) {
        // A pre-provider replacement can reuse the librarian's answer only while
        // the opening and its cited version are still visible to the same member.
        unsentQueuedOpening = resolvedEnvelopes
          .filter(
            ({ receipt }) =>
              receipt.receipt.event.opportunityId === queuedOpeningId &&
              receipt.receipt.event.resolverFamily === 'thread_overview',
          )
          .map((item) => {
            const event = item.receipt.receipt.event;
            return {
              ...item,
              validateCurrent: async () => {
                const key = memoryCuePresentationKey(item);
                if (invalidSourceKeys.has(key)) return false;
                const current = await overview
                  .prepareOpportunity({
                    ownerUserId: userId,
                    threadId,
                    consumerCatId: catId,
                    sourceMessageId: params.executionCausal?.triggerMessageId,
                    occurredAt: Date.now(),
                    signal,
                  })
                  .then(async (opening) => {
                    if (!opening || (item.validateCurrent && !(await item.validateCurrent()))) return false;
                    const source = await overview.read({
                      scope: serverScope,
                      signal,
                      ownerUserId: userId,
                      consumerCatId: catId,
                      anchor: event.sourceAnchor,
                      expectedRevision: event.sourceRevision,
                    });
                    return source.status === 'ok';
                  })
                  .catch(() => false);
                if (!current) invalidSourceKeys.add(key);
                return current;
              },
            };
          });
      }
      omittedMemoryCueOpportunityIds = cueResolution.omittedOpportunityIds ?? [];
      const fallbackProjections = resolveMemoryCueLegacyFallbacks(
        fallbacks,
        serverScope,
        cueResolution.admittedOpportunityIds,
      );
      omittedMemoryCueOpportunityIds = [
        ...new Set([
          ...omittedMemoryCueOpportunityIds,
          ...fallbackProjections.map(({ opportunityId }) => opportunityId),
        ]),
      ];
    } catch (err) {
      log.warn({ err, invocationId, threadId, catId }, '[F287] memory cue prompt resolution failed closed');
      const fallbackProjections = resolveMemoryCueLegacyFallbacks(fallbacks, serverScope);
      omittedMemoryCueOpportunityIds = fallbackProjections.map(({ opportunityId }) => opportunityId);
    }
  };
  const resolveEntityNudgePresentation = (): void => {
    const source = params.entityNudgePresentation;
    if (!source) return;
    // Resolve the bounded person sources before applying the shared F260 cap:
    // a person with neither independent reading metadata nor a private cue must
    // not displace a later readable entity.
    const sourceSeeds = new Map(
      (source.seeds ?? []).map((seed) => [
        memoryCueOpportunityId(seed, { ownerUserId: userId, threadId, invocationId }),
        seed,
      ]),
    );
    const typedEntityIds = new Set<string>();
    for (const envelope of memoryCuePresentationEnvelopes) {
      if (envelope.receipt.domain !== 'memory_cue') continue;
      const seed = sourceSeeds.get(envelope.receipt.receipt.event.opportunityId);
      if (seed) typedEntityIds.add(seed.payload.entityId);
    }
    entityNudgePromptPresentation ??= source.service.preparePresentation(
      source.candidates,
      { catId: catId as string, invocationId, sourceMessageId: source.sourceMessageId },
      typedEntityIds,
    );
    const admittedNudges = entityNudgePromptPresentation.result.nudges;
    memoryCuePresentationEnvelopes = memoryCuePresentationEnvelopes.filter((envelope) => {
      if (envelope.receipt.domain !== 'memory_cue') return true;
      const seed = sourceSeeds.get(envelope.receipt.receipt.event.opportunityId);
      return !seed || admittedNudges.some((nudge) => subjectSeenSeedMatchesNudge(seed, nudge));
    });
    if (entityNudgePromptPresentation.promptContext) {
      invocationPromptAdditions.push(entityNudgePromptPresentation.promptContext);
    }
  };
  const confirmEntityNudgePresentation = (preparedBody: string | undefined): void => {
    const presentation = entityNudgePromptPresentation;
    const source = params.entityNudgePresentation;
    if (!presentation || !source) return;
    if (preparedBody === undefined) throw new Error('entity_nudge_prepared_prompt_unavailable');
    const confirmed = new Set(presentation.renderedNudges);
    for (const seed of source.seeds ?? []) {
      const id = memoryCueOpportunityId(seed, { ownerUserId: userId, threadId, invocationId });
      const delivered = (currentPresentationAttempt?.admitted ?? []).filter(
        ({ envelope }) =>
          envelope.receipt.domain === 'memory_cue' && envelope.receipt.receipt.event.opportunityId === id,
      );
      if (delivered.length === 0) continue;
      if (delivered.some(({ promptSegment }) => !preparedBody.includes(promptSegment))) {
        throw new Error('entity_nudge_prepared_prompt_not_exact');
      }
      const nudge = presentation.result.nudges.find((candidate) => subjectSeenSeedMatchesNudge(seed, candidate));
      if (nudge) confirmed.add(nudge);
    }
    presentation.confirmAssembled([...confirmed]);
  };
  const lifecycleProviderPresentation: InvocationLifecyclePresentation | undefined =
    params.lifecycleProviderPresentation ??
    deps.createAsrPersonMemoryPresentation?.({ candidates: params.asrPersonMemoryScenes ?? [] });
  const auditLog = getEventAuditLog();
  const promptDigest = createPromptDigest([prompt, ...invocationPromptAdditions].filter(Boolean).join('\n'));
  const startTime = executionStartedAt;

  let threadCreatedAt: number | undefined;

  // F118 AC-C5: Flags for finally block fallback audit (must be before any early return)
  let hadError = false;
  let hadProviderCancellation = false;
  let didWriteAudit = false;
  let didComplete = false;
  let didResetRestoreFailures = false;
  let openCodeRuntimeConfigPath: string | undefined;
  const hostProjectRoot = findMonorepoRoot(process.cwd());

  // === CAT_INVOKED 审计 (fire-and-forget, 缅因猫 review P2-3) ===
  auditLog
    .append({
      type: AuditEventTypes.CAT_INVOKED,
      threadId,
      data: {
        catId,
        userId,
        invocationId,
        promptDigest,
        isLastCat,
      },
    })
    .catch((err) => {
      // P2-2: 打印完整错误信息 + 上下文
      log.warn({ threadId, invocationId, err }, 'CAT_INVOKED audit write failed');
    });

  let hadStreamError = false;
  let lastTasks: TaskProgressItem[] | null = null;
  let terminalTaskProgressStatus: TaskProgressStatus | null = null;
  let terminalInterruptReason: 'error' | 'aborted' | null = null;
  let finalizedTaskProgressStatus: TaskProgressStatus | null = null;

  const attachInvocationIdToTaskProgress = (message: AgentMessage): AgentMessage => {
    if (message.type !== 'system_info' || !message.content) return message;
    try {
      const parsed = JSON.parse(message.content) as Record<string, unknown>;
      if (parsed.type !== 'task_progress' || typeof parsed.invocationId === 'string') return message;
      return {
        ...message,
        content: JSON.stringify({ ...parsed, invocationId }),
      };
    } catch {
      return message;
    }
  };

  const maybePersistTaskProgress = async (out: AgentMessage): Promise<void> => {
    if (!deps.taskProgressStore) return;
    if (out.type !== 'system_info' || !out.content) return;
    let tasks: TaskProgressItem[] | null = null;
    try {
      const parsed = JSON.parse(out.content) as { type?: string; tasks?: unknown };
      if (parsed.type !== 'task_progress' || !Array.isArray(parsed.tasks)) return;
      tasks = parsed.tasks as TaskProgressItem[];
      lastTasks = tasks;
    } catch {
      return;
    }

    try {
      await deps.taskProgressStore.setSnapshot({
        threadId,
        catId,
        tasks,
        status: 'running',
        updatedAt: Date.now(),
        lastInvocationId: invocationId,
      });
    } catch (err) {
      log.warn({ threadId, catId, invocationId, err }, 'Task progress persist running snapshot failed');
    }
  };

  const finalizeTaskProgress = async (): Promise<void> => {
    if (!deps.taskProgressStore || !lastTasks) return;
    const wasAborted = Boolean(signal?.aborted);

    // Determine the terminal status once per invocation and keep it stable.
    // In particular: if we already reached a successful terminal (`done` without error),
    // later `AbortSignal` flips (client disconnect / iterator.return()) must NOT
    // downgrade the snapshot to `interrupted`.
    const status: TaskProgressStatus =
      terminalTaskProgressStatus ?? (hadError || wasAborted ? 'interrupted' : 'completed');
    const interruptReason =
      terminalInterruptReason ??
      (status === 'interrupted' ? (hadError ? 'error' : wasAborted ? 'aborted' : undefined) : undefined);

    // Once we have persisted a "completed" snapshot, don't downgrade it to
    // "interrupted" just because the request was aborted after completion
    // (e.g. client disconnect / iterator.return()).
    if (finalizedTaskProgressStatus === 'completed' && status === 'interrupted' && !hadError) return;
    // Similarly, don't upgrade an interrupted snapshot back to completed.
    if (finalizedTaskProgressStatus === 'interrupted' && status === 'completed') return;
    if (finalizedTaskProgressStatus === status) return;

    try {
      await deps.taskProgressStore.setSnapshot({
        threadId,
        catId,
        tasks: lastTasks,
        status,
        updatedAt: Date.now(),
        lastInvocationId: invocationId,
        ...(interruptReason ? { interruptReason } : {}),
      });
      finalizedTaskProgressStatus = status;
    } catch (err) {
      log.warn({ threadId, catId, invocationId, status, err }, 'Task progress persist final snapshot failed');
    }
  };

  // F118/#1329: Declared before try so both the stable conversation custody
  // lock and the provider-runtime resume lock are released in finally.
  const sessionMutexReleases: Array<() => void> = [];

  // F152: Create invocation span for distributed tracing
  // F153 Phase E: If a route span exists, make invocation its child
  const parentCtx = params.routeSpan ? trace.setSpan(context.active(), params.routeSpan) : undefined;
  const invocationSpan = tracer.startSpan(
    'cat_cafe.invocation',
    { attributes: { [AGENT_ID]: catId, [OPERATION_NAME]: 'invoke', invocationId } },
    parentCtx,
  );

  // F153 Phase J AC-J3: per-invocation tool span tracker (real-duration MCP tool spans).
  // Used when provider emits toolUseId; falls back to legacy recordToolUseSpan when not.
  const toolSpanTracker = new ToolSpanTracker(invocationSpan, catId as string);
  let activeServiceIterator: AsyncIterator<AgentMessage> | null = null;
  const unclosedServiceIterators = new Set<AsyncIterator<AgentMessage>>();
  let providerTeardownUnconfirmed = false;
  let reportUnconfirmedWindowsExit = false;
  let windowsStopNeedsResponseSettlement = false;
  let pendingProviderStop: ReturnType<typeof pendingProviderStops.get>;
  // #1838: this turn's link to the API's kernel job; removed once its terminal and teardown are durable.
  let windowsHostScope: WindowsProviderHostScope | undefined;
  const lateAcpExits = new WeakMap<
    AsyncIterator<AgentMessage>,
    Parameters<NonNullable<AgentServiceOptions['onAcpCarrierLateExit']>>[0]
  >();
  let lateAcpSettlement: Promise<TurnExecutionRecord | null> | undefined;
  const settleLateAcpCarrier = () => {
    if (lateAcpSettlement) return lateAcpSettlement;
    const turnStore = deps.turnExecutionStore;
    const [iterator] = unclosedServiceIterators;
    const lateExit = !windowsHostScope && unclosedServiceIterators.size === 1 && iterator && lateAcpExits.get(iterator);
    if (!turnStore || !ownsTurnExecution || !lateExit) return undefined;
    lateAcpSettlement = lateExit
      .then(async (exit) => {
        const readOriginalChild = async () => {
          const child = await turnStore.get(invocationId);
          return child?.invocationId === invocationId &&
            child.parentInvocationId === executionParentInvocationId &&
            child.threadId === threadId &&
            child.userId === userId &&
            child.catId === catId &&
            child.startedAt === executionStartedAt &&
            child.providerStartedAt !== undefined
            ? child
            : null;
        };
        const userStopped = (child: TurnExecutionRecord) =>
          child.userStopRequestedAt !== undefined ||
          callerSignal?.reason === 'user_cancel' ||
          callerSignal?.reason === 'cancel_all';
        const persist = async <T>(
          step: string,
          write: (child: TurnExecutionRecord) => Promise<T>,
        ): Promise<T | null> => {
          const child = await readOriginalChild();
          if (!child) return null;
          try {
            return await write(child);
          } catch (err) {
            if (!userStopped(child)) throw err;
            await delay(250);
            if (await deps.isRuntimeShuttingDown?.()) throw err;
            const original = await readOriginalChild();
            if (!original) return null;
            log.warn({ invocationId, step, err }, 'Retrying persisted settlement of the original ACP Stop');
            return write(original);
          }
        };
        const recorded = await persist('provider_teardown', async () => {
          await turnStore.recordProviderTeardown(invocationId, exit.exitedAt, {
            ...exit,
            execution: {
              invocationId,
              parentInvocationId: executionParentInvocationId,
              threadId,
              userId,
              catId,
              startedAt: executionStartedAt,
            },
          });
          return true;
        });
        if (!recorded) return null;
        const childOutcome = await persist('child_terminal', async (verified) => {
          if (verified.providerTeardownAt === undefined) return null;
          if (verified.status !== 'running') return verified;
          const stopped = userStopped(verified);
          return (
            await turnStore.transitionTerminal(invocationId, {
              status: stopped ? 'canceled' : 'interrupted',
              terminalReason: stopped ? 'user_cancel' : 'provider_exited_without_terminal',
              endedAt: Math.max(exit.exitedAt, verified.userStopRequestedAt ?? exit.exitedAt),
            })
          ).record;
        });
        if (!childOutcome || childOutcome.status === 'running') return null;
        log.info(
          { invocationId, exitedAt: exit.exitedAt, code: exit.code, signal: exit.signal },
          'Confirmed late ACP carrier exit',
        );
        await releaseStoppedProviderResources();
        return childOutcome;
      })
      .catch((err: unknown) => {
        log.error({ invocationId, err }, 'Late ACP carrier exit settlement failed');
        return null;
      });
    return lateAcpSettlement;
  };
  const unconfirmedTeardownMessage = () => {
    const message = {
      type: 'status' as const,
      catId,
      invocationId,
      providerTeardown: 'unconfirmed' as const,
      content: '停止尚未确认，执行绑定仍被占用',
      timestamp: Date.now(),
    };
    if (callerSignal?.reason === 'user_cancel' || callerSignal?.reason === 'cancel_all') {
      const settlement = settleLateAcpCarrier();
      if (settlement) {
        pendingProviderStop ??= {
          invocationId,
          confirmation: async () => (await settlement)?.providerTeardownAt,
          settle: async () => (await settlement) ?? undefined,
        };
      }
    }
    if (pendingProviderStop) pendingProviderStops.set(message, pendingProviderStop);
    return message;
  };
  let ordinaryTaskExecutionId: string | undefined;
  const finishOrdinaryTasks = async () => {
    if (ordinaryTaskExecutionId) {
      try {
        await deps.ordinaryTaskHandoffs?.finish(ordinaryTaskExecutionId, invocationId);
      } catch (err) {
        log.error({ invocationId, taskId: ordinaryTaskExecutionId, err }, 'Task execution release remains pending');
      }
    }
    try {
      await deps.ordinaryTaskHandoffs?.finishInvocation({ userId, catId, threadId, invocationId });
    } catch (err) {
      log.error({ invocationId, err }, 'Created Task execution release remains pending');
    }
  };
  async function releaseStoppedProviderResources() {
    if (deps.turnExecutionStore && ownsTurnExecution) await finishOrdinaryTasks();
    // F118/#1329: release runtime resume custody before conversation policy custody.
    for (const release of sessionMutexReleases.splice(0).reverse()) release();
    if (openCodeRuntimeConfigPath) {
      const openCodeRuntimeConfigDir = dirname(openCodeRuntimeConfigPath);
      await rm(openCodeRuntimeConfigDir, { recursive: true, force: true }).catch((err) => {
        log.warn({ invocationId, path: openCodeRuntimeConfigDir, err }, 'Failed to remove OpenCode runtime config dir');
      });
    }
  }
  let presentationDelivery: ReturnType<typeof createPresentationDeliveryAttempt> | undefined;
  let submittedPresentation:
    | {
        generationId: string;
        wireBody: string;
        delivery: ReturnType<typeof createPresentationDeliveryAttempt>;
        hold?: InvocationPresentationHold;
        confirmation?: Promise<AgentMessage[]>;
        drained?: boolean;
      }
    | undefined;
  const resetSubmittedPresentation = () => {
    submittedPresentation?.hold?.release();
    submittedPresentation = undefined;
  };
  let currentPresentationAttempt: ProviderPresentationAttempt<InvocationPresentationReceipt> | undefined;
  let requestGenerationRecorder: ReturnType<typeof createRequestGenerationRecorder> | undefined;
  let currentRequestGenerationCommit: ProviderRequestGenerationCommitV1 | undefined;
  let currentRequestGenerationSettled = false;
  let previousLiveGeneration: { commit: ProviderRequestGenerationCommitV1 | undefined; settled: boolean } | undefined;
  const observeCurrentRequestGeneration = async (message: AgentMessage): Promise<boolean> => {
    const providerEvidence =
      isProviderEvidenceMessage(message) && (message.type !== 'text' || Boolean(message.content));
    if (!requestGenerationRecorder) return providerEvidence;
    if (!currentRequestGenerationCommit || currentRequestGenerationSettled) return false;
    const metadata = message.metadata as Record<string, unknown> | undefined;
    const telemetryUsage = toToolSurfaceUsage(metadata?.usage);
    // Locally synthesized warnings/errors/end events are not evidence that the
    // request reached the provider; they must not mint an `invoked` stage.
    if (!providerEvidence) {
      if (telemetryUsage) requestGenerationRecorder.recordUsage(currentRequestGenerationCommit, telemetryUsage);
      return false;
    }
    try {
      await requestGenerationRecorder.recordObserved(currentRequestGenerationCommit, {
        evidenceRef: `provider_event:${invocationId}:${currentRequestGenerationCommit.generationOrdinal}:${message.type}:${message.timestamp}`,
        ...(message.sessionId ? { runtimeSessionId: message.sessionId } : {}),
        ...(typeof metadata?.model === 'string' ? { model: metadata.model } : {}),
        ...(telemetryUsage ? { usage: telemetryUsage } : {}),
      });
      return true;
    } catch (error) {
      log.error(
        { invocationId, generationOrdinal: currentRequestGenerationCommit.generationOrdinal, error },
        'Failed to persist request-generation observation',
      );
      return false;
    }
  };
  const terminateCurrentRequestGeneration = async (
    outcome: 'accepted' | 'replaced' | 'rejected' | 'error' | 'cancelled' | 'unknown',
    reason?: string,
  ): Promise<void> => {
    if (!requestGenerationRecorder || !currentRequestGenerationCommit || currentRequestGenerationSettled) return;
    try {
      await requestGenerationRecorder.recordTerminal(currentRequestGenerationCommit, outcome, reason);
    } catch (error) {
      log.error(
        { invocationId, generationOrdinal: currentRequestGenerationCommit.generationOrdinal, outcome, error },
        'Failed to persist request-generation terminal evidence',
      );
    }
  };
  const closeActiveServiceIterator = async (): Promise<void> => {
    const iterator = activeServiceIterator;
    if (!iterator) return;
    activeServiceIterator = null;
    try {
      if (!(await closeServiceIterator(iterator, service.cancellationMode === 'drain'))) {
        log.warn({ catId, threadId, invocationId }, 'Timed out closing abandoned provider iterator');
      } else if (!providerTeardownUnconfirmed) unclosedServiceIterators.delete(iterator);
    } catch (err) {
      log.warn({ catId, threadId, invocationId, err }, 'Failed to close abandoned provider iterator');
      if (service.cancellationMode === 'drain') {
        providerTeardownUnconfirmed = true;
        throw err;
      }
    }
  };

  // F153: Expose invocation span to caller + persist trace context for A2A propagation
  if (params.invocationSpanRef) params.invocationSpanRef.current = invocationSpan;
  const sc = invocationSpan.spanContext();
  try {
    if (typeof deps.registry.setTraceContext === 'function') {
      await deps.registry.setTraceContext(invocationId, {
        traceId: sc.traceId,
        spanId: sc.spanId,
        traceFlags: sc.traceFlags,
      });
    }
  } catch (err) {
    log.warn({ catId, threadId, invocationId, err }, 'Trace context persistence failed, continuing invocation');
  }

  try {
    // F152: Track active invocations — must be inside try so add/sub symmetry
    // is guaranteed by the finally block, even on generator early abort.
    activeInvocations.add(1, { [AGENT_ID]: catId, [OPERATION_NAME]: 'invoke' });
    if (sharedMcpContext) {
      const prepared = await prepareSessionCredentialFile('invocation-mcp-turn', callbackEnv);
      if (!prepared) throw new Error('Shared MCP launch credentials unavailable');
      invocationMcpCredentialFile = prepared.path;
      callbackEnv.CAT_CAFE_CREDENTIAL_FILE = prepared.path;
      callbackEnv.CAT_CAFE_MCP_TRANSPORT = mcpTransport;
      callbackEnv.CAT_CAFE_DATA_DIR = sharedMcpContext.dataDir;
      callbackEnv.ALLOWED_WORKSPACE_DIRS = sharedMcpContext.allowedWorkspaceDirs.join(',');
    }

    // F152: Emit invocation start through OTel log pipeline
    emitOtelLog('INFO', 'invocation_started', { [AGENT_ID]: catId, [OPERATION_NAME]: 'invoke' }, invocationSpan);

    if (deps.turnExecutionStore) {
      // The running record is created before provider/session preflight. A
      // factory-owned projection does not have truthful covered ids yet, so do
      // not persist the caller's stale pre-decision set as immutable causal data.
      const initialCoveredMessageIds = params.contextPromptFactory ? [] : promptMessageIds;
      const executionCausal = {
        ...(params.executionCausal ?? {}),
        ...(params.routingDispatchPreflightDecision
          ? {
              routingPreflight: {
                stage: 'execution_preflight' as const,
                observedAt: params.routingDispatchPreflightDecision.observedAt,
                ...(params.routingAdmission?.targets.some((target) => target.targetCatId === catId)
                  ? {
                      admission: {
                        stage: params.routingAdmission.stage,
                        observedAt: params.routingAdmission.observedAt,
                        ...(params.routingAdmission.snapshotRef
                          ? { snapshotRef: params.routingAdmission.snapshotRef }
                          : {}),
                      },
                    }
                  : {}),
                ...(params.routingDispatchPreflightDecision.snapshotRef
                  ? { snapshotRef: params.routingDispatchPreflightDecision.snapshotRef }
                  : {}),
              },
            }
          : {}),
        ...(initialCoveredMessageIds.length > 0 ? { coveredMessageIds: initialCoveredMessageIds } : {}),
      };
      let created;
      try {
        created = await deps.turnExecutionStore.createRunning({
          invocationId,
          parentInvocationId: executionParentInvocationId,
          threadId,
          userId,
          catId,
          executionKind,
          startedAt: executionStartedAt,
          providerLifecycleTracked: true,
          ...(params.liveCompanion ? { queueCompletionPolicy: 'explicit_source' as const } : {}),
          ...(Object.keys(executionCausal).length > 0 ? { causal: executionCausal } : {}),
          outputFence: params.outputFenced ? 'gated' : 'open',
        });
      } catch (error) {
        // Auth was minted first so the exact child id could be shared with the
        // canonical TurnExecution. The credential has never been exposed to a
        // provider at this point; record the typed admission failure explicitly.
        if (typeof deps.registry.commitTerminal === 'function') {
          await deps.registry.commitTerminal({
            invocationId,
            disposition: 'failed',
            endedAt: Date.now(),
            endReason: 'registration_failed',
          });
        }
        throw error;
      }
      if (created.outcome !== 'created') {
        // Idempotent persistence does not grant a second provider lease. A
        // replay means another attempt already owns (or owned) this child;
        // conflict means the child id was reused for different immutable
        // identity. In both cases fail before body exposure/provider startup.
        if (typeof deps.registry.commitTerminal === 'function') {
          await deps.registry.commitTerminal({
            invocationId,
            disposition: 'failed',
            endedAt: Date.now(),
            endReason: `registration_${created.outcome}`,
          });
        }
        throw new Error(`turn_execution_not_created:${created.outcome}:${invocationId}`);
      }
      ownsTurnExecution = true;
    }

    const taskSourceId = params.a2aTriggerMessageId ?? params.executionCausal?.triggerMessageId;
    if (taskSourceId) {
      if (deps.ordinaryTaskHandoffs) {
        ordinaryTaskExecutionId = await deps.ordinaryTaskHandoffs.start(
          taskSourceId,
          { userId, catId, threadId, invocationId },
          executionParentInvocationId,
        );
      } else {
        const taskSource = await deps.messageStore?.getById(taskSourceId);
        if (taskSource?.extra?.taskHandoff || taskSource?.extra?.taskHandoffInvalid)
          throw new Error('task_execution_authority_unavailable');
      }
    }

    const lifecycleAdmission = params.onLifecycleInvocationStarted
      ? await params.onLifecycleInvocationStarted({
          threadId,
          userId,
          catId,
          invocationId,
          parentInvocationId: executionParentInvocationId,
          startedAt: executionStartedAt,
        })
      : undefined;
    lifecycleAssistantMessageRef = lifecycleAdmission?.responseMessageId;

    // F22 R2 P1-1 + durable child truth: expose the exact child identity only
    // after its running record exists. Keeping this yield inside the outer try
    // guarantees iterator.return() reaches the lifecycle terminalizer.
    yield {
      type: 'system_info' as const,
      catId,
      turnInvocationId: invocationId,
      turnExecutionStartedAt: executionStartedAt,
      ...(lifecycleAdmission ? { lifecycleResponseMessageId: lifecycleAdmission.responseMessageId } : {}),
      ...(lifecycleAdmission ? { activeRun: lifecycleAdmission.activeRun } : {}),
      ...(lifecycleAdmission ? { lifecyclePriorFrontierMessageId: lifecycleAdmission.priorFrontierMessageId } : {}),
      extra: {
        turnExecution: {
          invocationId,
          parentInvocationId: executionParentInvocationId,
          executionKind,
        },
      },
      content: JSON.stringify({
        type: 'invocation_created',
        invocationId,
        parentInvocationId: executionParentInvocationId,
        executionKind,
        startedAt: executionStartedAt,
        freshnessCarrierCapability,
        effectiveStrategy: invocationPolicySnapshot,
      }),
      timestamp: Date.now(),
    };

    // A contextPromptFactory owns the final prompt/exposure projection and runs
    // only after the epoch decision below. Legacy/cloud paths still expose here.
    if (!params.contextPromptFactory) await exposeCurrentPromptMessages();

    if (isCloudOnlyInvocation) {
      const cloudDispatchProvenance = params.cloudDispatchProvenance;
      const exactProvenanceMissing = params.requiresExactCloudDispatchProvenance && !cloudDispatchProvenance;
      const sourceMessageId =
        cloudDispatchProvenance?.sourceMessageId ??
        (exactProvenanceMissing ? undefined : (params.a2aTriggerMessageId ?? params.executionCausal?.triggerMessageId));
      const cloudIntent =
        cloudDispatchProvenance?.intent ?? (exactProvenanceMissing ? undefined : params.mentionContent);
      const cloudCalledBy =
        cloudDispatchProvenance?.calledByCatId ?? (exactProvenanceMissing ? undefined : params.mentioningCatId);
      log.info(
        { catId, threadId, userId, provider: cloudOnlyConfig.provider, clientId: cloudOnlyConfig.clientId },
        'F247 KD-17: cloud-only cat — running bounded Host transport instead of provider CLI',
      );
      let outcome: BridgeDispatchOutcome;
      const sourceSender =
        cloudDispatchProvenance?.sourceSender ??
        (sourceMessageId && cloudCalledBy
          ? params.a2aTriggerMessageId
            ? {
                kind: 'cat' as const,
                id: cloudCalledBy,
              }
            : ({ kind: 'user' as const, id: userId } satisfies CloudBridgeAuditContext['sourceSender'])
          : undefined);
      const sourceMatches =
        sourceMessageId && sourceSender
          ? await cloudDispatchSourceMatches({
              messageStore: deps.messageStore,
              sourceMessageId,
              sourceSender,
              threadId,
              userId,
              targetCatId: catId,
            })
          : false;
      const cloudProvider = cloudConversationProviderOf(catRegistry, catId as string);
      const cloudCat = cloudProvider ? resolveCloudConversationCat(catRegistry, cloudProvider) : undefined;
      if (cloudCat?.status === 'ambiguous') {
        const detail = `Cats configured for the ${cloudProvider} provider: ${cloudCat.catIds.join(', ')} — configure exactly one`;
        outcome = { kind: 'fallback', reason: 'ambiguous-cloud-cat', detail };
        log.warn(
          { catId, threadId, provider: cloudProvider, catIds: cloudCat.catIds },
          `F202 cloud dispatch refused: ${detail}`,
        );
      } else if (
        deps.cloudInvokeBridge &&
        deps.cloudReturnGrantStore &&
        cloudIntent &&
        cloudCalledBy &&
        sourceMessageId &&
        sourceSender &&
        sourceMatches
      ) {
        let threadMetadata = null;
        if (threadStore) {
          try {
            threadMetadata = await threadStore.get(threadId);
          } catch (err) {
            log.warn(
              { catId, threadId, invocationId, err },
              'F247 cloud transport thread metadata unavailable; dispatching with empty metadata',
            );
          }
        }
        let grant: Awaited<ReturnType<NonNullable<InvocationDeps['cloudReturnGrantStore']>['issue']>> | undefined;
        try {
          grant = await deps.cloudReturnGrantStore.issue({
            threadId,
            userId,
            sourceMessageId,
            dispatchInvocationId: invocationId,
            targetCatId: String(catId),
          });
        } catch (err) {
          log.warn(
            { catId, threadId, invocationId, sourceMessageId, err },
            'F247 cloud return grant persistence failed; suppressing Host dispatch',
          );
        }
        if (grant && !grant.ok && grant.reason === 'source_retargeted') {
          // F202 h3c-2 review P1-3: a source answers to one cloud cat; its grant already names another.
          outcome = {
            kind: 'fallback',
            reason: 'source-retargeted',
            detail: `This message was already sent to @${grant.boundTargetCatId}; its reply can belong to one cloud cat only`,
          };
        } else if (grant && !grant.ok && grant.reason === 'source_history_unknown') {
          outcome = {
            kind: 'fallback',
            reason: 'source-history-unknown',
            detail: 'Which cloud cat this message was sent to before cannot be established',
          };
        } else if (!grant?.ok) {
          outcome = {
            kind: 'fallback',
            reason: 'incomplete-dispatch-provenance',
            detail:
              grant?.ok === false && grant.reason === 'in_flight'
                ? '当前来源的回复正在落盘，本次重试尚未投递；请等待原回复或稍后重试。'
                : 'Cloud return grant could not be persisted before Host delivery',
          };
        } else {
          outcome = await deps.cloudInvokeBridge.dispatch({
            catId,
            threadId,
            userId,
            threadTitle: threadMetadata?.title ?? null,
            participants: (threadMetadata?.participants ?? []).map((participantCatId) => ({
              catId: participantCatId,
              handle: `@${participantCatId}`,
            })),
            calledBy: cloudCalledBy,
            intent: cloudIntent,
            sourceMessageId,
            dispatchInvocationId: invocationId,
          });
        }
      } else {
        const reason = !sourceMessageId
          ? 'missing-source-message-id'
          : deps.cloudInvokeBridge &&
              (!deps.cloudReturnGrantStore || !cloudIntent || !cloudCalledBy || !sourceSender || !sourceMatches)
            ? 'incomplete-dispatch-provenance'
            : 'no-adapter';
        const detail = !sourceMessageId
          ? 'Cloud bridge exact source message provenance was unavailable'
          : deps.cloudInvokeBridge
            ? 'Cloud bridge invocation provenance or return-grant store was incomplete'
            : 'No configured personal Chrome Host Adapter';
        outcome = { kind: 'fallback', reason, detail };
        log.warn(
          {
            catId,
            threadId,
            hasBridge: Boolean(deps.cloudInvokeBridge),
            hasMentionContent: Boolean(cloudIntent),
            hasMentioningCatId: Boolean(cloudCalledBy),
          },
          'F247 cloud transport unavailable before dispatch',
        );
      }

      yield {
        type: 'system_info' as const,
        catId,
        invocationId,
        content: buildCloudBridgeStatusContent({
          catId,
          outcome,
          ...(sourceMessageId && sourceSender
            ? {
                audit: {
                  sourceMessageId,
                  sourceSender,
                  dispatchInvocationId: invocationId,
                },
              }
            : {}),
        }),
        timestamp: Date.now(),
      };
      const directUserNeedsBinding =
        outcome.kind === 'fallback' &&
        outcome.reason === 'needs-binding' &&
        sourceSender?.kind === 'user' &&
        !params.a2aTriggerMessageId;
      if (directUserNeedsBinding) {
        turnExecutionFailureReason = 'cloud_needs_binding';
      } else {
        turnExecutionCompletedSuccessfully = true;
      }
      didComplete = true;
      yield {
        type: 'done' as const,
        catId,
        invocationId,
        isFinal: isLastCat,
        timestamp: Date.now(),
        ...(directUserNeedsBinding ? { errorCode: 'CLOUD_NEEDS_BINDING' } : {}),
      };
      return;
    }

    let sessionId: string | undefined;
    try {
      sessionId = await preflightRace(sessionManager.get(userId, catId, threadId), 'sessionManager.get', signal);
    } catch (err) {
      // Redis read failure or preflight timeout — continue without session
      log.warn({ catId, threadId, invocationId, err }, 'Session get failed (timeout or Redis), proceeding without');
    }

    // R8 P1: Read-side short-circuit — if sessionChainStore has sealed/sealing sessions
    // but NO active session, the previous session was sealed. Discard the persisted CLI
    // sessionId to prevent --resume into a sealed session. This eliminates the race
    // window between fire-and-forget delete and next get().
    // Only applies when chain is non-empty (empty chain = fresh thread, keep sessionId).
    //
    // R11 P1-1: When active record exists, its cliSessionId is the authoritative value.
    // sessionManager.get() may return a stale value if session_init updated the record
    // but sessionManager wasn't re-written. Always align to the active record.
    //
    // F33-fix: Always check chain even when sessionManager returns nothing.
    // The PATCH bind endpoint writes to sessionChainStore but not sessionManager,
    // so a freshly-bound session would be missed if we gate on sessionId being truthy.
    let activeSessionRecordForResume: SessionRecord | null = null;
    if (isBgCarrier && bgChainKey && deps.sessionChainStore) {
      // F198 Bug #3: bg resolves its resume target via the chainKey record's
      // latestResumeSessionId (the daemon's previous fork UUID). bg reuses one
      // record across daemon rotation instead of seal+create — but still
      // respects an EXTERNAL seal (manual / threshold / reaper): a sealed record
      // must NOT be resumed (mirrors the non-bg "no active → no resume" path).
      try {
        const bgRec = await preflightRace(
          Promise.resolve(deps.sessionChainStore.getByChainKey(bgChainKey)),
          'getByChainKey',
          signal,
        );
        // Cloud review P1: only resume an ACTIVE bg record — start fresh if sealed.
        sessionId = bgRec?.status === 'active' ? bgRec.latestResumeSessionId : undefined;
      } catch {
        // Fail-closed: start fresh if the chainKey read fails.
        sessionId = undefined;
      }
    } else if (deps.sessionChainStore) {
      // Reaper: reconcile any sessions stuck in 'sealing' > 5 minutes (best-effort).
      if (deps.sessionSealer) {
        try {
          await preflightRace(deps.sessionSealer.reconcileStuck(catId, threadId), 'reconcileStuck', signal);
        } catch {
          /* best-effort reconcile — timeout or error */
        }
      }
      try {
        const chain = await preflightRace(
          Promise.resolve(deps.sessionChainStore.getChain(catId, threadId, userId)),
          'getChain',
          signal,
        );
        if (chain.length > 0) {
          const activeRec = chain.find((s) => isHomeSession(s) && s.status === 'active');
          if (
            !activeRec ||
            (!activeRec.cliSessionId &&
              sessionId &&
              chain.some(
                (entry) =>
                  isHomeSession(entry) &&
                  entry.status === 'sealed' &&
                  entry.seq < activeRec.seq &&
                  entry.cliSessionId === sessionId,
              ))
          ) {
            // A failed first launch can leave the new node empty while the legacy pointer still names its sealed predecessor.
            sessionId = undefined;
          } else if (activeRec.cliSessionId) {
            activeSessionRecordForResume = activeRec;
            // F118 AC-C6: Overflow circuit breaker — too many consecutive restore failures (#86)
            // Note: time-based "stale" check removed — idle sessions are healthy,
            // only repeated restore failures indicate a toxic session.
            const MAX_CONSECUTIVE_FAILURES = 3;
            const isOverflow = (activeRec.consecutiveRestoreFailures ?? 0) >= MAX_CONSECUTIVE_FAILURES;
            if (isOverflow && deps.sessionSealer && !usesOpenCodeRunJson && !requiresStrictSavedResume) {
              let sealOk = false;
              try {
                const result = await preflightRace(
                  deps.sessionSealer.requestSeal({ sessionId: activeRec.id, reason: 'overflow_circuit_breaker' }),
                  'requestSeal',
                  signal,
                );
                sealOk = result.accepted;
                if (sealOk) {
                  // Must finalize to write transcript + digest to disk,
                  // otherwise session recall tools get 404 (no data on disk).
                  deps.sessionSealer.finalize({ sessionId: activeRec.id }).catch(() => {});
                }
              } catch {
                /* best-effort seal */
              }
              // Only drop sessionId if seal succeeded — otherwise resume with existing
              if (sealOk) {
                sessionId = undefined;
              } else {
                sessionId = activeRec.cliSessionId;
              }
            } else {
              // Active record's cliSessionId is authoritative (includes F33 manual bind)
              sessionId = activeRec.cliSessionId;
            }
          }
        }
      } catch (error) {
        signal.throwIfAborted();
        if (requiresStrictSavedResume)
          throw new Error('Cannot verify the saved native session; no replacement session was created.', {
            cause: error,
          });
        if (usesOpenCodeRunJson && sessionId)
          throw new Error('Cannot verify the existing OpenCode session; no replacement session was created.');
        // R9 P1: Fail-closed — if chain store read fails, discard sessionId.
        // Rationale: requestSeal accepted = hard seal boundary. When we can't
        // verify chain state, it's safer to start fresh than risk --resume
        // into a sealed session. Lost resume is recoverable; sealed-session
        // corruption is not.
        sessionId = undefined;
      }
    }

    // #1329: Session state is an unconditional managed-invocation substrate.
    // Create the logical node before provider launch; session_init only binds a
    // runtime ID onto this node and is no longer the creation gate.
    if (deps.sessionChainStore) {
      try {
        let logicalRecord = await preflightRace(
          Promise.resolve(
            getOrCreateManagedSessionRecord(deps.sessionChainStore, {
              ...(sessionId && !isBgCarrier ? { cliSessionId: sessionId } : {}),
              threadId,
              catId,
              userId,
              ...(bgChainKey ? { chainKey: bgChainKey } : {}),
              compressionCount:
                !sessionId && invocationCapacitySnapshot?.capability.observesCompression === true ? 0 : null,
            }),
          ),
          'getOrCreateActive',
          signal,
        );
        if (!logicalRecord.cliSessionId && sessionId && !isBgCarrier) {
          const boundRecord = await preflightRace(
            Promise.resolve(bindManagedSessionRuntimeId(deps.sessionChainStore, logicalRecord.id, sessionId)),
            'bindCliSessionId',
            signal,
          );
          if (boundRecord) {
            logicalRecord = boundRecord;
          } else {
            if (requiresStrictSavedResume) throw new Error('session_runtime_id_binding_conflict');
            log.warn(
              { catId, threadId, userId, invocationId, cliSessionId: sessionId },
              'Discarding stale resume identity after logical-session binding conflict',
            );
            sessionId = undefined;
            logicalRecord = await preflightRace(
              Promise.resolve(
                getOrCreateManagedSessionRecord(deps.sessionChainStore, {
                  threadId,
                  catId,
                  userId,
                  ...(bgChainKey ? { chainKey: bgChainKey } : {}),
                  compressionCount: invocationCapacitySnapshot?.capability.observesCompression === true ? 0 : null,
                }),
              ),
              'getOrCreateActiveAfterBindConflict',
              signal,
            );
          }
        }
        activeSessionRecordForResume = logicalRecord;
        invocationPolicyRecordId = logicalRecord.id;
        // Persisted health belongs to an earlier invocation. It remains useful
        // ledger telemetry, but cannot satisfy this invocation's same-carrier
        // handoff proof. Only a usage event below may set this flag.
        invocationHasAuthoritativeUsage = false;
        await refreshInvocationPolicyExecution();
      } catch (err) {
        log.error({ catId, threadId, invocationId, err }, 'Failed to establish required logical session state');
        throw err;
      }
    }

    // #1329: policy custody is keyed by the stable managed conversation, not
    // the current runtime ID. A provider may rotate its runtime ID while this
    // invocation is still active; the next invocation must remain queued and
    // cannot publish its policy snapshot until custody transfers.
    //
    // F118 remains a distinct runtime-resume invariant: the same cliSessionId
    // must not be resumed by two conversations concurrently. Acquire the
    // stable policy key first, then the runtime key, and release in reverse.
    const acquireSessionCustody = async (mutexKey: string): Promise<boolean> => {
      try {
        const release = await agentSessionMutex.acquire(
          {
            key: mutexKey,
            invocationId,
            executionId: params.parentInvocationId ?? invocationId,
            threadId,
            catId,
            userId,
            acquiredAt: Date.now(),
          },
          signal,
        );
        sessionMutexReleases.push(release);
        return true;
      } catch (err) {
        if (signal?.aborted) return false;
        throw err; // unexpected error — let outer catch handle
      }
    };
    const custodyAbortMessage = (): AgentMessage => {
      const spanContext = invocationSpan.spanContext();
      const parentSpanId = params.routeSpan?.spanContext().spanId;
      return {
        type: 'done' as const,
        catId,
        isFinal: isLastCat,
        timestamp: Date.now(),
        tracing: {
          traceId: spanContext.traceId,
          spanId: spanContext.spanId,
          ...(parentSpanId ? { parentSpanId } : {}),
        },
      };
    };

    const policyMutexKey =
      deps.sessionChainStore && invocationPolicyRecordId
        ? `policy:${sessionIdentityKey(userId, catId, threadId)}`
        : undefined;
    if (policyMutexKey && !(await acquireSessionCustody(policyMutexKey))) {
      yield custodyAbortMessage();
      didComplete = true; // F118 AC-C5: Abort early exit, not force-return
      return;
    }

    // The record selected before policy custody may have sealed while this
    // invocation was queued. Re-resolve under the stable conversation lock so
    // the new snapshot and runtime resume target belong to the current active
    // node, creating an unbound replacement when the former node is terminal.
    if (deps.sessionChainStore && invocationPolicyRecordId) {
      const logicalRecord = await preflightRace(
        Promise.resolve(
          getOrCreateManagedSessionRecord(deps.sessionChainStore, {
            threadId,
            catId,
            userId,
            ...(bgChainKey ? { chainKey: bgChainKey } : {}),
            compressionCount: invocationCapacitySnapshot?.capability.observesCompression === true ? 0 : null,
          }),
        ),
        'getOrCreateActiveAfterPolicyCustody',
        signal,
      );
      activeSessionRecordForResume = logicalRecord;
      invocationPolicyRecordId = logicalRecord.id;
      sessionId = isBgCarrier ? logicalRecord.latestResumeSessionId : logicalRecord.cliSessionId;
    }

    const runtimeMutexKey =
      isBgCarrier && bgChainKey ? `runtime:${bgChainKey}` : sessionId ? `runtime:${sessionId}` : undefined;
    if (runtimeMutexKey && runtimeMutexKey !== policyMutexKey && !(await acquireSessionCustody(runtimeMutexKey))) {
      yield custodyAbortMessage();
      didComplete = true; // F118 AC-C5: Abort early exit, not force-return
      return;
    }

    // Policy becomes hook-visible only after this invocation owns session
    // custody. A queued invocation must not overwrite the still-running
    // invocation's snapshot before the mutex handoff.
    if (deps.sessionChainStore && invocationPolicyRecordId) {
      invocationPolicyPersistenceReady = true;
      await refreshInvocationPolicyExecution();
    }

    const catConfig = frozenExecutionBinding.catConfig;
    const provider = catConfig?.clientId;
    const usesRegisteredOpenCode =
      usesOpenCodeRunJson ||
      (!isScopedMember &&
        provider === 'opencode' &&
        catConfig?.carrier === 'acp' &&
        (catConfig.agentProvider === undefined
          ? frozenExecutionBinding.registeredAcpAgentProvider
          : catConfig.agentProvider) === 'plugin:official.agent-opencode/opencode');
    let firstReplyNamingInstruction = '';
    const { workingDirectory, threadProjectPath } = frozenExecutionBinding.workspace;
    const hostExecutionBoundary = frozenExecutionBinding.hostExecutionBoundary;
    if (deps.sessionChainStore && !hostExecutionBoundary) throw new Error('execution_boundary_missing');
    if (frozenExecutionBinding.workspace.usesDefaultWorkspace && workingDirectory)
      yield {
        catId,
        ...defaultWorkspaceNotice({
          workingDirectory,
          threadId,
          userId,
          sourceMessageId: originTriggerMessageId,
        }),
      };
    let isReborn: boolean | undefined;
    if (threadStore) {
      const thread = frozenExecutionBinding.workspace.thread;
      if (thread) {
        if (!isScopedMember && threadId !== DEFAULT_THREAD_ID && !thread.systemKind) {
          if (thread.titleSource === 'temporary') {
            firstReplyNamingInstruction =
              '这条对话尚未起名。如果只是寒暄，或还看不出用户要做什么，保留临时标题，直接回复，无需为了起名查找或调用工具。' +
              '等到任务明确的那一轮，再调用 cat_cafe_set_thread_metadata 的 title，起一个概括这次任务的短名（不照抄用户原话）。' +
              '本轮还有必要的工具调用时，把起名和它们放在同一批发出。若要先查找命名工具，把查找和本来就要发出的调用一起做。' +
              '默认命名只执行一次，用户自己填过或改过的名字会受保护。';
          } else if (thread.titleSource === 'cat') {
            firstReplyNamingInstruction =
              '这条对话由猫猫起名。任务阶段、关联 issue/PR 或重点实质变化时，可用 cat_cafe_set_thread_metadata 的 title 和 titleIntent=update 更新标题。';
          }
        }
        if (thread.createdAt) threadCreatedAt = thread.createdAt;
        // #836: Reborn session strategy — force new session every invocation.
        // Uses store lookup (isRebornSession) instead of thread field because
        // Redis stores strategy in separate hash fields not hydrated by get().
        // Optional chaining: test mocks may omit isRebornSession (absent = false).
        // Best-effort: a transient Redis failure must not skip workspace resolution
        // below — wrap in its own try/catch, defaulting to non-reborn.
        try {
          isReborn = threadStore.isRebornSession
            ? await preflightRace(
                Promise.resolve(threadStore.isRebornSession(threadId, catId as string)),
                'isRebornSession',
                signal,
              )
            : false;
        } catch (rebornErr) {
          log.warn(
            { catId, threadId, err: rebornErr },
            '#836: isRebornSession lookup failed pre-invoke, defaulting to non-reborn',
          );
        }
        const hasExplicitImportedHistory =
          activeSessionRecordForResume?.externalImport?.cliSessionId === sessionId && Boolean(sessionId);
        if (isReborn && !hasExplicitImportedHistory) {
          sessionId = undefined;
          log.info({ catId, threadId }, '#836: reborn session strategy — forcing new session');
        }
      }
    }
    const workingProjectRoot = frozenExecutionBinding.workspace.workingProjectRoot;
    const sessionWorkspaceBinding =
      provider === 'opencode' && workingDirectory
        ? {
            workingDirectory: normalizeSessionWorkspacePath(workingDirectory),
            workspaceFingerprint: buildSessionWorkspaceFingerprint(workingDirectory),
          }
        : {};
    const hasSessionWorkspaceBinding = 'workspaceFingerprint' in sessionWorkspaceBinding;
    if (provider === 'opencode' && sessionId && (workingDirectory || usesRegisteredOpenCode)) {
      const requestedSessionId = sessionId;
      const storedWorkspaceFingerprint = getStoredSessionWorkspaceFingerprint(activeSessionRecordForResume);
      const currentWorkspaceFingerprint = workingDirectory
        ? buildSessionWorkspaceFingerprint(workingDirectory)
        : undefined;
      if (
        !storedWorkspaceFingerprint ||
        !currentWorkspaceFingerprint ||
        !pathsEqual(storedWorkspaceFingerprint, currentWorkspaceFingerprint)
      ) {
        const reason =
          storedWorkspaceFingerprint && currentWorkspaceFingerprint ? 'workspace_mismatch' : 'workspace_unknown';
        const imported = activeSessionRecordForResume?.externalImport?.cliSessionId === requestedSessionId;
        if (imported || usesRegisteredOpenCode) {
          throw new Error(
            `Cannot resume the ${imported ? 'imported' : 'saved'} OpenCode session in a different or unknown workspace. Restore its original project and binding before retrying; no replacement session was created.`,
          );
        }
        log.warn(
          {
            catId,
            threadId,
            invocationId,
            reason,
            threadProjectPath: threadProjectPath ?? null,
            workingDirectory,
            requestedSessionId,
            storedWorkingDirectory: activeSessionRecordForResume?.workingDirectory ?? null,
            storedWorkspaceFingerprint: activeSessionRecordForResume?.workspaceFingerprint ?? null,
            currentWorkspaceFingerprint,
          },
          'OpenCode resume workspace guard dropped stale session',
        );
        sessionId = undefined;
        sessionManager.delete(userId, catId, threadId).catch(() => {});
        yield {
          type: 'system_info' as const,
          catId,
          content: JSON.stringify({
            type: 'opencode_resume_workspace_guard',
            action: 'start_fresh',
            reason,
            threadId,
            threadProjectPath: threadProjectPath ?? null,
            workingDirectory,
            requestedSessionId,
            storedWorkingDirectory: activeSessionRecordForResume?.workingDirectory ?? null,
            storedWorkspaceFingerprint: activeSessionRecordForResume?.workspaceFingerprint ?? null,
            currentWorkspaceFingerprint,
          }),
          timestamp: Date.now(),
        };
      }
    }

    // Shared-state preflight — covers ALL cats (Claude/Codex/Gemini), vendor-agnostic.
    // Three-layer defense model (shared-rules §14):
    //   L1 .githooks/pre-commit = hard block (prevents committing on wrong branch)
    //   L2 this check = see below
    //   L3 CI guard = hard block (prevents merging PRs with shared-state changes)
    //
    // Scope: only check the host Clowder AI repo (or its worktrees). External projects /
    // fork playgrounds may be routed by this runtime, but they must not inherit
    // shared-state warnings from the repo that launched the API process.
    if (
      process.env.CAT_CAFE_DISABLE_SHARED_STATE_PREFLIGHT !== '1' &&
      (!workingProjectRoot || isSameProject(workingProjectRoot, hostProjectRoot))
    ) {
      // L2 behavior is warn-only during interactive invocation. Hard safety still lives
      // in L1/L3 (`pre-commit` + CI / merge gate); blocking regular chat invocations on
      // local git state made multi-cat routing unusable whenever shared-state lagged.
      try {
        const { checkSharedStatePreflight } = await import('../../../../../config/shared-state-preflight.js');
        const preflightRoot = workingProjectRoot ?? hostProjectRoot;
        const ssCheck = await checkSharedStatePreflight(preflightRoot);
        if (!ssCheck.ok) {
          if (ssCheck.unpushedFiles?.length) {
            const msg =
              `Shared-state files committed but not pushed: ${ssCheck.unpushedFiles.join(', ')}. ` +
              'Please `git push` soon so other cats see the latest shared state (shared-rules §14).';
            log.warn(
              { catId, preflightRoot, unpushedFiles: ssCheck.unpushedFiles },
              'Shared-state preflight: unpushed files',
            );
            yield {
              type: 'system_info' as const,
              catId,
              content: `⚠️ ${msg}`,
              timestamp: Date.now(),
            };
          }
          if (ssCheck.uncommittedFiles?.length) {
            const msg = `uncommitted shared-state files: ${ssCheck.uncommittedFiles.join(', ')}`;
            log.warn(
              { catId, preflightRoot, uncommittedFiles: ssCheck.uncommittedFiles },
              'Shared-state preflight: uncommitted files',
            );
            yield {
              type: 'system_info' as const,
              catId,
              content: `⚠️ Shared-state preflight: ${msg}. Please commit+push before continuing (shared-rules §14).`,
              timestamp: Date.now(),
            };
          }
        }
      } catch {
        // Don't block on preflight errors
      }
    }

    // F070 Phase 2: Inject dispatch mission context for external projects
    let missionPrefix = '';
    let capturedMissionPack: import('@cat-cafe/shared').DispatchMissionPack | undefined;
    if (!isScopedMember && workingDirectory && !isSameProject(workingDirectory, hostProjectRoot) && threadStore) {
      try {
        const thread = await preflightRace(
          Promise.resolve(threadStore.get(threadId)),
          'threadStore.get:mission',
          signal,
        );
        /* @segment M1 — Dispatch Mission Context */
        if (thread) {
          const { buildMissionPack, formatMissionPackPrompt } = await import(
            '../../../../../config/governance/mission-pack.js'
          );
          // clowder-ai#1037: buildMissionPack returns null when the thread has
          // no concrete mission anchor (title/phase/backlogItemId all empty).
          // Skip M1 injection in that case so the model is not handed an empty
          // dispatch marker on a chat-only thread.
          const pack = buildMissionPack({
            title: thread.title ?? undefined,
            phase: thread.phase ?? undefined,
            backlogItemId: thread.backlogItemId ?? undefined,
          });
          if (pack) {
            capturedMissionPack = pack;
            missionPrefix = formatMissionPackPrompt(pack);
          }
        }
      } catch {
        // Thread store timeout — proceed without mission context
      }
    }

    // F127 account injection:
    // Members bind to a concrete accountRef (builtin oauth account or generic api_key account).
    const defaultModel =
      (frozenExecutionBinding.executionPreferences
        ? frozenExecutionBinding.executionPreferences.model
        : invocationCapacitySnapshot?.model || catConfig?.defaultModel
      )?.trim() || undefined;
    const projectRoot = frozenExecutionBinding.projectRoot;
    const effectiveAccountRef = frozenExecutionBinding.effectiveAccountRef;
    const resolvedAccount = frozenExecutionBinding.resolvedAccount;

    // clowder-ai#340: Protocol is fully derived from client/provider identity — account.protocol retired.
    // Non-opencode clients have a fixed protocol. OpenCode derives protocol from the
    // variant's model provider name or model string prefix, defaulting to anthropic.
    const protocolForProvider: Record<string, string> = {
      anthropic: 'anthropic',
      openai: 'openai',
      google: 'google',
      kimi: 'kimi',
      opencode: 'anthropic',
      openrouter: 'openai',
    };
    let effectiveProtocol: string | null = provider ? (protocolForProvider[provider] ?? null) : null;
    if (provider === 'opencode') {
      // Priority 1: explicit variant.provider field
      const modelProviderHint = catConfig?.provider?.trim();
      if (modelProviderHint && protocolForProvider[modelProviderHint]) {
        effectiveProtocol = protocolForProvider[modelProviderHint];
      } else {
        // Priority 2: model string prefix (e.g. 'openrouter/google/model' → openrouter → openai)
        const trimmedModel = typeof defaultModel === 'string' ? defaultModel.trim() : '';
        const parsed = trimmedModel ? parseOpenCodeModel(trimmedModel) : null;
        if (parsed && protocolForProvider[parsed.providerName]) {
          effectiveProtocol = protocolForProvider[parsed.providerName];
        }
      }
    }

    // F161: ACP is a transport, not a provider. Derive credential protocol from the
    // bound account's client family so env injection branches (MOONSHOT_API_KEY,
    // GEMINI_API_KEY, etc.) fire correctly for ACP subprocesses.
    if (provider === 'acp' && !effectiveProtocol && resolvedAccount?.client) {
      effectiveProtocol = protocolForProvider[resolvedAccount.client] ?? null;
    }

    // effectiveProtocol is used below for env injection branching (anthropic/openai/google)
    // but is NOT passed to callbackEnv — it should not influence CLI routing decisions.

    // ── F161: Data-driven env var injection via resolveEnvMap ──────────────
    // Standard provider credential env vars (OPENAI_API_KEY, GEMINI_API_KEY, etc.)
    // are resolved from BUILTIN_ENV_MAPS templates. Clowder AI internal routing vars
    // (CAT_CAFE_*_PROFILE_MODE, CODEX_AUTH_MODE, proxy) remain explicit below.
    const userEnvTemplates = resolvedAccount?.envVars ? extractUserEnvTemplates(resolvedAccount.envVars) : undefined;

    // Inject standard provider env vars for api_key accounts
    if (resolvedAccount?.authType === 'api_key') {
      const credentialAccount = {
        apiKey: resolvedAccount.apiKey,
        baseUrl: resolvedAccount.baseUrl,
        baseModel: defaultModel,
      };
      // Protocol-level mapping (anthropic → ANTHROPIC_API_KEY, openai → OPENAI_API_KEY, google → GEMINI_API_KEY, etc.)
      if (effectiveProtocol) {
        const protocolKey = effectiveProtocol === 'openai-responses' ? 'openai' : effectiveProtocol;
        const envFromMap = resolveEnvMap(protocolKey, undefined, credentialAccount, userEnvTemplates);
        Object.assign(callbackEnv, envFromMap);
      }
    }

    // ── Clowder AI internal routing vars (not in BUILTIN_ENV_MAPS) ──────────
    if (catConfig?.configurationSource !== 'native_tool' || (resolvedAccount && !resolvedAccount.syntheticNative)) {
      if (effectiveProtocol === 'anthropic') {
        if (resolvedAccount?.authType === 'api_key') {
          callbackEnv.CAT_CAFE_ANTHROPIC_PROFILE_MODE = 'api_key';
          if (resolvedAccount.apiKey) callbackEnv.CAT_CAFE_ANTHROPIC_API_KEY = resolvedAccount.apiKey;
          // #1086: account.models is an allowed-model list, never a runtime default.
          // The member-selected model remains authoritative even if that list is absent.
          if (defaultModel && provider !== 'opencode') {
            callbackEnv.CAT_CAFE_ANTHROPIC_MODEL_OVERRIDE = defaultModel;
          }
          if (resolvedAccount.baseUrl) {
            const proxyPortStr = process.env.ANTHROPIC_PROXY_PORT || '9877';
            const proxyPortNum = parseInt(proxyPortStr, 10);
            const proxyEnabled = process.env.ANTHROPIC_PROXY_ENABLED !== '0';
            if (proxyEnabled && !Number.isNaN(proxyPortNum) && proxyPortNum > 0 && proxyPortNum <= 65535) {
              const proxyAlive = await tcpProbe('127.0.0.1', proxyPortNum);
              if (proxyAlive) {
                const slug = deriveProxySlug(resolvedAccount.id);
                registerProxyUpstream(projectRoot, slug, resolvedAccount.baseUrl);
                callbackEnv.CAT_CAFE_ANTHROPIC_BASE_URL = `http://127.0.0.1:${proxyPortStr}/${slug}`;
              } else {
                log.warn(
                  { proxyPort: proxyPortStr, baseUrl: resolvedAccount.baseUrl },
                  'Proxy unreachable, falling back to direct upstream',
                );
                callbackEnv.CAT_CAFE_ANTHROPIC_BASE_URL = resolvedAccount.baseUrl;
              }
            } else {
              if (proxyEnabled && (Number.isNaN(proxyPortNum) || proxyPortNum <= 0 || proxyPortNum > 65535)) {
                log.warn({ proxyPort: proxyPortStr }, 'Invalid ANTHROPIC_PROXY_PORT, falling back to direct upstream');
              }
              callbackEnv.CAT_CAFE_ANTHROPIC_BASE_URL = resolvedAccount.baseUrl;
            }
          }
        } else {
          callbackEnv.CAT_CAFE_ANTHROPIC_PROFILE_MODE = 'subscription';
        }
      } else if (effectiveProtocol === 'openai' || effectiveProtocol === 'openai-responses') {
        // Standard env vars (OPENAI_API_KEY, etc.) already set by resolveEnvMap above
        if (resolvedAccount?.authType === 'api_key') {
          callbackEnv.CODEX_AUTH_MODE = 'api_key';
        } else if (effectiveAccountRef) {
          // A legacy builtin ref may be a synthetic placeholder for the local
          // CLI configuration. It is not evidence of an explicit OAuth choice.
          callbackEnv.CODEX_AUTH_MODE = resolvedAccount?.syntheticNative ? 'auto' : 'oauth';
        }
      } else if (effectiveProtocol === 'kimi') {
        if (resolvedAccount?.authType === 'api_key' && resolvedAccount.apiKey) {
          callbackEnv.CAT_CAFE_KIMI_PROFILE_MODE = 'api_key';
          callbackEnv.CAT_CAFE_KIMI_API_KEY = resolvedAccount.apiKey;
          // MOONSHOT_API_KEY already set by resolveEnvMap above
          if (resolvedAccount.baseUrl) {
            callbackEnv.CAT_CAFE_KIMI_BASE_URL = resolvedAccount.baseUrl;
          }
        } else {
          callbackEnv.CAT_CAFE_KIMI_PROFILE_MODE = 'subscription';
        }
      } else if (provider === 'anthropic' || provider === 'opencode') {
        // Fallback for unresolved accounts on anthropic/opencode providers
        callbackEnv.CAT_CAFE_ANTHROPIC_PROFILE_MODE = 'subscription';
      }
    }
    // Note: google protocol branch no longer needs explicit credential injection
    // — fully handled by resolveEnvMap above.

    // Account overrides were filtered once by the admission owner, separately from callback authority.
    const accountEnv = frozenExecutionBinding.accountEnv;

    const trimmedDefaultModel = typeof defaultModel === 'string' ? defaultModel.trim() : undefined;
    const modelProviderName = catConfig?.provider?.trim() || undefined;
    const parsedOpenCodeModel =
      provider === 'opencode' && trimmedDefaultModel ? parseOpenCodeModel(trimmedDefaultModel) : null;
    const resolvedOpenCodeModel =
      provider === 'opencode' ? resolveEffectiveOpenCodeModel(modelProviderName, trimmedDefaultModel) : null;
    const effectiveProviderName = resolvedOpenCodeModel?.providerName;
    const effectiveModel = resolvedOpenCodeModel?.model;

    if (provider === 'opencode') {
      log.debug(
        {
          catId,
          invocationId,
          boundAccountRef: effectiveAccountRef ?? null,
          resolvedAccount: resolvedAccount
            ? {
                id: resolvedAccount.id,
                authType: resolvedAccount.authType,
                baseUrl: resolvedAccount.baseUrl ?? null,
                modelCount: resolvedAccount.models?.length ?? 0,
                hasApiKey: Boolean(resolvedAccount.apiKey),
              }
            : null,
          defaultModel: trimmedDefaultModel ?? null,
          modelProviderName: modelProviderName ?? null,
          parsedOpenCodeModel,
          effectiveProviderName: effectiveProviderName ?? null,
          effectiveModel: effectiveModel ?? null,
        },
        'Resolved OpenCode runtime inputs',
      );
    }
    // fix(#280): explicit provider name means we must force the clowder-ai#223 path so the
    // effective "provider/model" string is injected into opencode, even for builtin
    // providers. For legacy members without provider name, only synthesize runtime
    // config when the fully-qualified model is not already routable by `opencode models`.
    //
    // MCP injection: even known models need a runtime config to get deterministic
    // Clowder AI MCP server access (especially in game threads where project-level
    // opencode.json may not be discoverable).
    const hasExplicitOcProvider = Boolean(modelProviderName);
    const mcpServerPath = frozenExecutionBinding.openCodeMcpConfig
      ? frozenExecutionBinding.openCodeMcpConfig.mcpServerPath
      : resolveInvocationMcpServerPath();

    // F203 Phase I: compile L0 for OpenCode BEFORE the runtime config condition.
    // OpenCodeAgentService.injectsL0Natively() = true, so the route layer omits
    // the static identity prepend. We MUST ensure every OpenCode invocation path gets compiled L0
    // in the runtime config's instructions array — otherwise the cat loses its
    // identity/governance/roster post-compaction (砚砚 P1 guard).
    //
    // The L0 file is written into the per-invocation config dir (P2: no separate
    // dir leak — cleaned up together with the runtime config in finally).
    let openCodeL0InstructionPaths: string[] | undefined;
    if (provider === 'opencode') {
      try {
        // Use service's injectable l0CompilerFn if available (test seam, like Claude/Codex),
        // otherwise fall back to the subprocess compiler (production path).
        // l0CompilerFn via typed guard (no `any` — L0InjectableAgentService in types.ts).
        // hasL0CompilerSeam guarantees l0CompilerFn is a function (type guard checks typeof),
        // but TS narrows to `L0CompilerFn | undefined`. Use `?? compileL0ViaSubprocess` as
        // the undefined branch is unreachable post-guard — avoids biome noNonNullAssertion.
        const compilerFn = (hasL0CompilerSeam(service) && service.l0CompilerFn) || compileL0ViaSubprocess;

        const l0Content = await compilerFn({
          catId: catId as string,
          userId,
          frozenInput: frozenExecutionBinding.frozenL0Input,
          requireFrozenInput: true,
        });
        // Write compiled L0 into the runtime config dir (created below or reused).
        const safeCatId = (catId as string).replace(/[^a-zA-Z0-9._-]+/g, '-');
        const safeInvocationId = invocationId.replace(/[^a-zA-Z0-9._-]+/g, '-');
        const configDir = join(projectRoot, '.cat-cafe', `oc-config-${safeCatId}-${safeInvocationId}`);
        mkdirSync(configDir, { recursive: true });
        const l0Path = join(configDir, 'system-prompt-l0.md');
        writeFileSync(l0Path, l0Content, 'utf8');
        // Resolve OPENCODE.md from project root (OpenCode-specific addendum: question deny, interaction channel).
        const opencodeInstructionsPath = resolve(projectRoot, 'OPENCODE.md');
        openCodeL0InstructionPaths = [l0Path, opencodeInstructionsPath];
        log.debug(
          { catId, invocationId, l0Path, opencodeInstructionsPath, l0Bytes: l0Content.length },
          'Compiled L0 for OpenCode (F203 Phase I)',
        );
      } catch (err) {
        // Fail-closed: L0 compilation failure = cat invocation without identity is dangerous.
        // Log and throw — do not proceed with a naked invocation.
        log.error(
          { catId, invocationId, err: err instanceof Error ? err.message : String(err) },
          'F203 Phase I: L0 compilation failed for OpenCode — fail-closed, aborting invocation',
        );
        throw new Error(
          `F203 fail-closed: cannot compile L0 for OpenCode cat ${catId as string}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const openCodeExternalDirs: string[] = [];
    const openCodeAllowedWorkspaceDirs = workingDirectory ? resolve(workingDirectory) : undefined;
    if (provider === 'opencode') {
      if (workingDirectory && !isSameProject(workingDirectory, hostProjectRoot)) {
        // External project — grant access to Clowder AI host root (configs, MCP, etc.)
        openCodeExternalDirs.push(hostProjectRoot);
      }
      if (workingProjectRoot && workingProjectRoot !== workingDirectory) {
        // Working directory is a subdirectory of a monorepo — grant monorepo root.
        openCodeExternalDirs.push(workingProjectRoot);
      }
    }

    // authType is either 'api_key' or 'oauth' — both need runtime config (MCP +
    // L0 + model routing). The only difference is credential injection below.
    const isApiKey = resolvedAccount?.authType === 'api_key';
    const hasResolvedInvocationCapacity =
      invocationCapacitySnapshot != null && invocationCapacitySnapshot.capacity.source !== 'unresolved';
    let capacityBecameActionableAfterNativeBinding = false;
    if (
      provider === 'opencode' &&
      resolvedAccount != null &&
      effectiveModel &&
      effectiveProviderName &&
      (hasExplicitOcProvider ||
        !(await getOpenCodeKnownModels()).has(effectiveModel) ||
        mcpServerPath ||
        hasResolvedInvocationCapacity)
    ) {
      // Remap model prefix when provider name collides with OpenCode builtins
      // (e.g. 'openai/gpt-4o' → 'openai-compat/gpt-4o') so the CLI -m arg
      // matches the remapped provider key in opencode.json.
      // Only remap for api_key — OAuth uses native providers, no custom entry
      // in opencode.json, so remapping to 'openai-compat/...' would reference a nonexistent provider.
      const safeProvider = isApiKey ? safeProviderName(effectiveProviderName) : effectiveProviderName;
      const safeModel =
        safeProvider !== effectiveProviderName && effectiveModel.startsWith(`${effectiveProviderName}/`)
          ? `${safeProvider}/${effectiveModel.slice(effectiveProviderName.length + 1)}`
          : effectiveModel;
      callbackEnv.CAT_CAFE_ANTHROPIC_MODEL_OVERRIDE = safeModel;
      const apiType = deriveOpenCodeApiType(effectiveProviderName);
      const rawModels = resolvedAccount.models?.length ? resolvedAccount.models : [effectiveModel];
      const runtimeConfigOptions = {
        providerName: effectiveProviderName,
        models: rawModels,
        ...(resolvedAccount.modelAliases ? { modelAliases: resolvedAccount.modelAliases } : {}),
        defaultModel: effectiveModel,
        apiType,
        hasBaseUrl: Boolean(resolvedAccount.baseUrl),
        omitProviderAuth: !isApiKey,
        mcpServerPath,
        ...(openCodeAllowedWorkspaceDirs ? { allowedWorkspaceDirs: openCodeAllowedWorkspaceDirs } : {}),
        // F203 Phase I: inject compiled L0 + OPENCODE.md into instructions.
        instructions: openCodeL0InstructionPaths,
        // #935: External directory permissions for Windows/cross-project access.
        ...(openCodeExternalDirs.length > 0 ? { externalDirectories: openCodeExternalDirs } : {}),
        // OAuth: MCP-only config — no custom provider entry, so OpenCode uses its
        // native auth handler instead of an empty apiKey placeholder.
        mcpOnly: !isApiKey,
      } as const;
      openCodeRuntimeConfigPath = await writeOpenCodeRuntimeConfig(
        projectRoot,
        catId as string,
        invocationId,
        runtimeConfigOptions,
        workingDirectory,
        frozenExecutionBinding.openCodeMcpConfig,
      );
      callbackEnv.OPENCODE_CONFIG = openCodeRuntimeConfigPath;
      if (invocationCapacitySnapshot && effectiveModel && invocationCapacitySnapshot.capacity.windowTokens > 0) {
        const wasActionable = invocationCapacitySnapshot.capacity.actionable;
        invocationCapacitySnapshot = applyContextBindingToInvocationSnapshot({
          snapshot: invocationCapacitySnapshot,
          binding: {
            model: effectiveModel,
            windowTokens: invocationCapacitySnapshot.capacity.windowTokens,
            source: 'invocation_config',
          },
        });
        capacityBecameActionableAfterNativeBinding = !wasActionable && invocationCapacitySnapshot.capacity.actionable;
      }
      // Credentials: only for api_key auth.
      // OAuth users authenticate through OpenCode's native flow; their runtime
      // config omits provider auth placeholders and signals buildEnv to preserve
      // native auth instead of clearing it for the custom provider config path.
      if (isApiKey) {
        if (resolvedAccount.apiKey) callbackEnv[OC_API_KEY_ENV] = resolvedAccount.apiKey;
        if (resolvedAccount.baseUrl) callbackEnv[OC_BASE_URL_ENV] = resolvedAccount.baseUrl;
      } else {
        callbackEnv[OC_INSTRUCTIONS_ONLY_ENV] = '1';
      }
      log.debug(
        {
          catId,
          invocationId,
          openCodeConfigPath: openCodeRuntimeConfigPath,
          apiType,
          authType: resolvedAccount.authType,
          mcpOnly: !isApiKey,
          callbackEnvSummary: {
            opencodeConfig: callbackEnv.OPENCODE_CONFIG,
            ocBaseUrl: callbackEnv[OC_BASE_URL_ENV] ?? null,
            ocApiKeyPresent: Boolean(callbackEnv[OC_API_KEY_ENV]),
            modelOverride: callbackEnv.CAT_CAFE_ANTHROPIC_MODEL_OVERRIDE ?? null,
          },
          runtimeConfigSummary: summarizeOpenCodeRuntimeConfigForDebug(runtimeConfigOptions),
        },
        'Prepared OpenCode runtime config',
      );
    } else if (provider === 'opencode' && openCodeL0InstructionPaths) {
      // F203 Phase I safety net (砚砚 P1 three-path guard): when the full runtime
      // config condition is NOT met (e.g. subscription mode, no resolvedAccount,
      // known legacy model without MCP), we STILL need instructions in a config
      // so the cat doesn't lose its L0 identity.
      //
      // P1-1 fix: use instructions-only config (no provider block) + signal
      // OC_INSTRUCTIONS_ONLY_ENV so buildEnv does NOT clear native auth.
      openCodeRuntimeConfigPath = writeOpenCodeInstructionsOnlyConfig(
        projectRoot,
        catId as string,
        invocationId,
        openCodeL0InstructionPaths,
        openCodeExternalDirs,
      );
      callbackEnv.OPENCODE_CONFIG = openCodeRuntimeConfigPath;
      callbackEnv[OC_INSTRUCTIONS_ONLY_ENV] = '1';
      log.info(
        { catId, invocationId, openCodeConfigPath: openCodeRuntimeConfigPath },
        'F203 Phase I: wrote instructions-only OpenCode config (fallback path, auth preserved)',
      );
    }

    if (capacityBecameActionableAfterNativeBinding && invocationCapacitySnapshot) {
      await refreshInvocationPolicyExecution();
      const sealed = await sealBeforeInvocationIfNeeded({
        snapshot: invocationCapacitySnapshot,
        catId,
        threadId,
        userId,
        sessionChainStore: deps.sessionChainStore,
        sessionSealer: deps.sessionSealer,
        policySnapshot: invocationPolicySnapshot,
        clearProviderSession: () => sessionManager.delete(userId, catId, threadId),
      });
      if (sealed) {
        sessionId = undefined;
        activeSessionRecordForResume = null;
        if (deps.sessionChainStore) {
          const replacement = await deps.sessionChainStore.create({
            threadId,
            catId,
            userId,
            ...(bgChainKey ? { chainKey: bgChainKey } : {}),
            compressionCount: invocationCapacitySnapshot.capability.observesCompression ? 0 : null,
          });
          invocationPolicyRecordId = replacement.id;
          await refreshInvocationPolicyExecution();
        }
        if (!params.contextPromptFactory && !params.rebuildPromptAfterSessionSeal) {
          throw new Error('late_capacity_seal_requires_prompt_rebuild');
        }
        if (params.rebuildPromptAfterSessionSeal) {
          prompt = await params.rebuildPromptAfterSessionSeal();
        }
      }
    }

    const contextCapability =
      service.contextCapability?.() ??
      (params.contextPromptFactory
        ? {
            provider: 'unknown',
            carrier: 'unknown',
            reportsRuntimeWindow: false,
            authoritativeUsage: false,
            usageTelemetry: 'unavailable' as const,
            nativeWindowControl: false,
            nativeCompressionControl: false,
            observesCompression: false,
            reason: 'context capability undeclared; F296 fail-closed projection',
          }
        : undefined);
    const claudeCompactionHooks =
      contextCapability?.provider === 'anthropic' && contextCapability.carrier === 'agent_sdk'
        ? deps.claudeCompactionHooks?.({ invocationId, userId, catId, threadId })
        : undefined;
    // F296 B4a: the adapter must expose the seam AND the carrier must be one we
    // dynamically proved has it. Either half missing keeps the carrier cold.
    const providerPreflightAvailable = typeof service.invokeWithContinuityPreflight === 'function';
    let contextContinuityHandshake: ContextContinuityHandshake | undefined = contextCapability
      ? resolveContextContinuity({
          capability: contextCapability,
          invocationId,
          ...(sessionId ? { requestedRuntimeSessionId: sessionId } : {}),
          invocationOrigin: params.invocationOrigin ?? 'unknown',
          routeTopology: params.routeTopology ?? 'independent',
          providerPreflightAvailable,
        })
      : undefined;
    const usesProviderContinuityPreflight = Boolean(
      providerPreflightAvailable &&
        contextContinuityHandshake &&
        supportsProviderContinuityPreflight(contextContinuityHandshake),
    );
    const hasTargetContinuityHandshake = Boolean(
      contextContinuityHandshake &&
        (params.contextPromptFactory ||
          usesProviderContinuityPreflight ||
          supportsPreProviderContinuityHandshake(contextContinuityHandshake)),
    );
    let contextEpochDecision: Awaited<ReturnType<ContextEpochOwner['resolve']>> | undefined;
    const resolveContextEpoch = async (): Promise<void> => {
      if (!contextContinuityHandshake || !hasTargetContinuityHandshake) return;
      if (!deps.contextEpochOwner) throw new Error('context_epoch_owner_unavailable');
      contextEpochDecision = await deps.contextEpochOwner.resolve({
        userId,
        catId,
        threadId,
        disposition: contextContinuityHandshake.disposition,
      });
      contextSourceDecision = contextEpochDecision;
      const compacted = contextEpochDecision.pendingCompaction;
      if (
        compacted &&
        contextEpochDecision.coldConsumedAtEpoch !== contextEpochDecision.contextEpoch &&
        compacted.runtimeSessionId === contextEpochDecision.boundRuntimeSessionId
      ) {
        contextSourceDecision = {
          ...contextEpochDecision,
          transition: 'context_compacted',
          lastTransitionRef: compacted.evidenceRef,
        };
      }
      contextContinuityHandshake = {
        ...contextContinuityHandshake,
        disposition: contextEpochDecision.normalizedDisposition,
      };
    };
    let nativeAuthContinuation: NativeAuthContinuation | undefined;
    let replayNativeReplacementHistory = false;
    const applyContextPromptFactory = async (): Promise<boolean> => {
      if (!params.contextPromptFactory) return false;
      if (!contextContinuityHandshake || !contextEpochDecision) {
        throw new Error('context_prompt_factory_decision_unavailable');
      }
      let replaySealedHistory = replayNativeReplacementHistory;
      const record = activeSessionRecordForResume;
      if (
        !replaySealedHistory &&
        contextEpochDecision.transition === 'unknown' &&
        isReborn === false &&
        !sessionId &&
        isHomeSession(record) &&
        record.status === 'active' &&
        !record.cliSessionId &&
        record.seq > 0 &&
        deps.sessionChainStore
      ) {
        // Some plugins cannot report continuity before input. The locked Host chain can still prove a
        // fresh successor to a manually sealed session without changing the provider's unknown verdict.
        const chain = await preflightRace(
          Promise.resolve(deps.sessionChainStore.getChain(catId, threadId, userId)),
          'readManuallySealedPredecessor',
          signal,
        );
        const previous = chain.filter((item) => isHomeSession(item) && item.seq < record.seq).at(-1);
        replaySealedHistory =
          previous?.status === 'sealed' &&
          Boolean(previous.cliSessionId) &&
          (previous.sealReason === 'manual' ||
            (restoresRegisteredIdentityHistory && previous.sealReason === 'native_binding_changed'));
      }
      const projection = await params.contextPromptFactory({
        handshake: contextContinuityHandshake,
        decision: contextEpochDecision,
        ...(replaySealedHistory ? { replaySealedHistory } : {}),
        ...(deferKimiPromptCoverage ? { deferSeenUntilPromptExposure: true } : {}),
      });
      acknowledgeProjectedSeenCursor = projection.acknowledgeSeenCursor;
      prompt = projection.prompt;
      promptMessageIds = [...new Set(projection.promptMessageIds ?? [])];
      projectionDeltaSize = projection.deltaSize;
      syncAnchorPromptMessageIds();
      if (!deferKimiPromptCoverage) {
        await bindCurrentPromptCoverage();
        await exposeCurrentPromptMessages();
      }
      return true;
    };
    let routingContextPrepend = '';
    let routingContextProjectionFailureAudited = false;
    const resolveRoutingContextProjection = async (): Promise<void> => {
      routingContextPrepend = '';
      if (isScopedMember || !deps.routingContextPromptProjection) return;
      try {
        routingContextPrepend = await deps.routingContextPromptProjection.resolve({
          ownerId: userId,
          ...(params.routingContextIntent ? { intent: params.routingContextIntent } : {}),
        });
      } catch (err) {
        log.warn(
          { threadId, invocationId, catId, errorName: err instanceof Error ? err.name : 'unknown' },
          'Routing context prompt projection failed; continuing without dynamic routing context',
        );
        if (routingContextProjectionFailureAudited) return;
        routingContextProjectionFailureAudited = true;
        try {
          await auditLog.append({
            type: AuditEventTypes.ROUTING_CONTEXT_PROJECTION_FAILED,
            threadId,
            data: {
              catId,
              invocationId,
              errorName: err instanceof Error ? err.name : 'unknown',
            },
          });
        } catch (auditErr) {
          log.warn({ threadId, invocationId, auditErr }, 'Routing context projection failure audit write failed');
        }
      }
    };
    const collectTurnFragments = async (preparation?: ProviderPreparation) => {
      const hooks = deps.turnLifecycleHooks;
      if (!hooks || !originTriggerMessageId || !deps.messageStore || isScopedMember) return [];
      const budget = LIFECYCLE_HOOK_DEADLINES['turn.init'].totalMs;
      lifecycleDeadlineAt = preparation?.deadline ?? performance.now() + budget;
      const remaining = Math.max(0, Math.ceil(lifecycleDeadlineAt - performance.now()));
      const initiationSignal = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
      const [source, delivered] = await preflightRace(
        Promise.all([
          deps.messageStore.getById(originTriggerMessageId),
          deps.lifecycleDeliveryCursor?.(userId, catId, threadId),
        ]),
        'turn-lifecycle-snapshot',
        initiationSignal,
      ).catch(() => [undefined, undefined] as const);
      if (!source || messageFrom(source).kind !== 'user' || source.userId !== userId || source.threadId !== threadId) {
        return [];
      }
      const dispatch = source.lifecycle?.dispatchRefs?.find(({ targetId }) => targetId === catId);
      if (dispatch && (dispatch.phase === 'settled' || dispatch.statusMessageId !== lifecycleAssistantMessageRef)) {
        return [];
      }
      if (!source.lifecycle && delivered) {
        const currentCursor = await preflightRace(
          Promise.resolve(deps.messageStore.canonicalizeCursor?.(source.id, threadId) ?? cursorFor(source)),
          'turn-lifecycle-cursor',
          initiationSignal,
        ).catch(() => null);
        if (!currentCursor || compareCursors(delivered, currentCursor) >= 0) return [];
      }
      lifecyclePayload = {
        invocationId,
        ownerUserId: userId,
        catId,
        threadId,
        sessionEpoch: contextEpochDecision?.contextEpoch ?? 0,
        triggerMessage: { id: source.id, text: source.content.slice(0, LIFECYCLE_TRIGGER_CHAR_LIMIT), origin: 'human' },
        recentMessageRefs: [],
        turnSignals: {
          sourceScenes:
            params.asrPersonMemoryScenes?.filter(
              (entry) => entry.source.threadId === threadId && entry.source.sourceMessageId === source.id,
            ) ?? [],
        },
        presentationBudget: { maxChars: 12_000, maxFragments: 6 },
      };
      if (!preparation) return hooks.collectTurnInit(lifecyclePayload, initiationSignal);
      const collected = await hooks.collectTurnInitWithPresentation(lifecyclePayload, preparation, initiationSignal);
      preparedLifecycleAttemptRef = preparation.attemptRef;
      lifecycleProviderPlans = collected.presentations;
      return collected.fragments;
    };
    const collectLifecycleForGeneration = async (): Promise<void> => {
      lifecycleProviderPlans = [];
      if (nativeAuthContinuation || params.liveCompanion || lifecycleSourceWithdrawn) return;
      const lifecycle = lifecycleProviderPresentation;
      const hooks = deps.turnLifecycleHooks;
      const continuity = contextContinuityHandshake;
      const scope = {
        ownerUserId: userId,
        threadId,
        catId,
        invocationId,
        sessionEpoch: contextEpochDecision?.contextEpoch ?? 0,
      };
      const preparation =
        hooks?.hasProviderPresentation() && continuity && !isScopedMember
          ? {
              attemptRef: randomUUID(),
              deadline: performance.now() + LIFECYCLE_HOOK_DEADLINES['turn.init'].totalMs,
              sourceFacts: lifecycle?.sourceFacts(scope, continuity),
            }
          : undefined;
      lifecycleCollection ??= collectTurnFragments(preparation);
      lifecycleFragments = await lifecycleCollection;
      if (preparation && hooks && preparedLifecycleAttemptRef !== preparation.attemptRef) {
        const left = Math.max(0, Math.ceil(preparation.deadline - performance.now()));
        const prepareSignal = AbortSignal.any([signal, AbortSignal.timeout(left)]);
        lifecycleProviderPlans = await hooks.prepareProviderPresentations(
          scope,
          { maxChars: 12_000, maxFragments: 6 },
          preparation,
          prepareSignal,
        );
      }
    };
    const applyEpochScopedPrompt = async (): Promise<void> => {
      const promptBuiltForEpoch = await applyContextPromptFactory();
      await resolveRoutingContextProjection();
      if (
        !promptBuiltForEpoch &&
        hasTargetContinuityHandshake &&
        contextContinuityHandshake?.disposition.state === 'unknown' &&
        sessionId
      ) {
        if (!params.rebuildPromptAfterSessionSeal) {
          throw new Error('context_continuity_cold_rebuild_unavailable');
        }
        prompt = await params.rebuildPromptAfterSessionSeal();
      }
      await resolveInvocationMemoryCues();
      resolveEntityNudgePresentation();
      await collectLifecycleForGeneration();
    };

    // Reuse only a successfully delivered prefix with the same content and native coordinate.
    // Compression or a cold continuity verdict invalidates the previous delivery evidence.
    //
    // Injection method: prepend to prompt string (universal, all CLIs).
    // --append-system-prompt proved unreliable (cats didn't receive content).
    // Codex/Gemini AgentServices also prepend if options.systemPrompt is set,
    // so we intentionally do NOT pass systemPrompt in options to avoid double injection.
    // A scoped native launch restores its own admitted journal, rather than
    // resuming an ambient native conversation from the ordinary member route.
    if (isScopedMember) sessionId = undefined;
    const isResume = !!sessionId;
    const canSkipOnResume = true;
    const compressionKey = `${userId}:${catId as string}:${threadId}`;
    const forceReinjection = _needsReinjection.delete(compressionKey);
    const identityKey = sessionIdentityKey(userId, catId, threadId);
    if (forceReinjection) _staticIdentityDigest.delete(identityKey);
    const identityCoordinate = isBgCarrier ? (invocationPolicyRecordId ?? bgChainKey) : sessionId;
    const frozenSessionFragments = frozenExecutionBinding.sessionFragments ?? [];
    let sessionFragmentsForGeneration = frozenSessionFragments.filter(({ lifetime }) => !lifetime.aborted);
    let appliedIdentityCoordinate = identityCoordinate;
    const staticIdentityDigest = createHash('sha256')
      .update(params.systemPrompt ?? '')
      .update(JSON.stringify(sessionFragmentsForGeneration.map(({ fragment }) => [fragment.id, fragment.fingerprint])))
      .digest('hex');
    const previousStaticIdentity = _staticIdentityDigest.get(identityKey);
    const staticIdentityChanged =
      previousStaticIdentity?.digest !== staticIdentityDigest ||
      previousStaticIdentity.coordinate !== identityCoordinate;
    let injectSystemPrompt = !canSkipOnResume || !isResume || forceReinjection || staticIdentityChanged;
    /**
     * F296 B4a: whether a cold epoch forces identity re-injection can only be
     * known after the epoch owner has seen the provider continuity verdict, so
     * this is recomputed for each final generation rather than frozen up front.
     */
    const computeIdentityInjection = (): void => {
      const forceContinuityColdIdentity = Boolean(
        hasTargetContinuityHandshake && contextEpochDecision?.contextMode === 'cold',
      );
      if (forceContinuityColdIdentity) _staticIdentityDigest.delete(identityKey);
      injectSystemPrompt =
        !canSkipOnResume || !isResume || forceReinjection || staticIdentityChanged || forceContinuityColdIdentity;
    };

    // F225 软层: deliver a pending context-management hint into the cat's actual
    // prompt (a system_info output can't reach cat cognition — see
    // context-management-hint). Queued on the prior warn turn; independent of
    // injectSystemPrompt so it lands even on resumes that skip identity re-injection.
    const contextHintPrefix = isScopedMember ? '' : takeContextHintPrefix(compressionKey);

    // L0-budget-defense PR-B-impl (ADR-038 件套 ④): staging layer prepend.
    // Wired here (next to F225 contextHintPrefix) and NOT folded into
    // staticIdentity — Cloud R2 P1 #2237 L1099: folding into staticIdentity
    // would let resumed session-chain turns drop staging because the
    // staticIdentity injection is skipped on canSkipOnResume + isResume
    // turns. ADR-038 contract is "每轮注入生效" → must mirror F225 pattern
    // (independent of injectSystemPrompt). Staging content goes to runtime
    // prompt path, NOT compiled native L0 (砚砚 PR #2221 R1 P2 boundary).
    const stagingPrepend = isScopedMember ? '' : buildStagingPrepend(catId);
    let promptWithInvocationAdditions = '';
    let effectivePrompt = '';
    let projectionDeltaSize: 'small' | 'large' | undefined;
    const composeEffectivePrompt = (
      includeSystemPrompt: boolean,
      presentationSegments: readonly string[],
    ): { readonly promptWithInvocationAdditions: string; readonly effectivePrompt: string } => {
      if (isScopedMember) {
        if (presentationSegments.length || invocationPromptAdditions.length)
          throw new Error('scoped_member_context_expanded');
        return { promptWithInvocationAdditions: prompt, effectivePrompt: prompt };
      }
      if (nativeAuthContinuation) {
        return {
          promptWithInvocationAdditions: NATIVE_AUTH_CONTINUATION_PROMPT,
          effectivePrompt: NATIVE_AUTH_CONTINUATION_PROMPT,
        };
      }
      // Prepend staticIdentity to prompt when injection is needed.
      // F070-P2: missionPrefix (dispatch context) is prepended for external projects.
      const composedPrompt = [
        prompt,
        firstReplyNamingInstruction,
        ...invocationPromptAdditions,
        ...(includeSystemPrompt ? sessionFragmentsForGeneration.map(({ fragment }) => fragment.text) : []),
        ...sentLifecycleFragments.map(({ fragment }) => fragment.text),
        ...presentationSegments,
      ]
        .filter(Boolean)
        .join('\n');
      const promptWithMission = missionPrefix ? `${missionPrefix}\n\n${composedPrompt}` : composedPrompt;
      let composedEffectivePrompt =
        includeSystemPrompt && params.systemPrompt && !service.usesSessionInstructions
          ? `${params.systemPrompt}\n\n---\n\n${promptWithMission}`
          : `${promptWithMission}`;
      if (contextHintPrefix) composedEffectivePrompt = `${contextHintPrefix}\n\n---\n\n${composedEffectivePrompt}`;
      if (stagingPrepend) composedEffectivePrompt = `${stagingPrepend}\n\n---\n\n${composedEffectivePrompt}`;
      if (routingContextPrepend) {
        composedEffectivePrompt = `${routingContextPrepend}\n\n---\n\n${composedEffectivePrompt}`;
      }
      /* @segment M2 — Transcript Path Hints */
      composedEffectivePrompt = appendTranscriptPathHints(composedEffectivePrompt, TRANSCRIPT_DIR, threadId);
      return { promptWithInvocationAdditions: composedPrompt, effectivePrompt: composedEffectivePrompt };
    };
    const applyPreparedPrompt = (attempt: ProviderPresentationAttempt<InvocationPresentationReceipt>): void => {
      const composed = composeEffectivePrompt(
        injectSystemPrompt,
        attempt.admitted.map(({ promptSegment }) => promptSegment),
      );
      if (composed.effectivePrompt !== attempt.effectivePrompt) {
        throw new Error('presentation_prompt_generation_drift');
      }
      promptWithInvocationAdditions = composed.promptWithInvocationAdditions;
      effectivePrompt = composed.effectivePrompt;
    };
    // F24-era isolated tests and legacy embedders may still provide an
    // append-only transcript facade. F299 is enabled only by the durable owner
    // capability; production wires the concrete TranscriptWriter, while a
    // partial facade must not make unrelated session tests look provider-fenced.
    const durableTranscriptWriter =
      deps.transcriptWriter &&
      typeof deps.transcriptWriter.appendDurableEvent === 'function' &&
      typeof deps.transcriptWriter.keyedContentDigest === 'function'
        ? deps.transcriptWriter
        : undefined;
    const prepareCurrentPresentationDelivery = async (): Promise<void> => {
      resetSubmittedPresentation();
      sessionFragmentsForGeneration =
        injectSystemPrompt && !nativeAuthContinuation
          ? frozenSessionFragments.filter(({ lifetime }) => !lifetime.aborted)
          : [];
      sentLifecycleFragments = nativeAuthContinuation
        ? []
        : lifecycleFragments.filter(({ binding }) => !binding.lifetime.aborted);
      const envelopes = nativeAuthContinuation
        ? []
        : [
            ...memoryCuePresentationEnvelopes,
            ...lifecycleProviderPlans.flatMap((prepared): InvocationPresentationEnvelope[] =>
              prepared.plan.offers.map(({ opaqueRef, envelope }) => {
                const receipt = { prepared, opaqueRef };
                const audit = lifecycleProviderPresentation?.describeOffer?.(receipt);
                return {
                  ...envelope,
                  receipt: { domain: 'lifecycle_presentation', receipt, audit },
                  validateCurrent: async () =>
                    !prepared.binding.lifetime.aborted &&
                    (lifecycleProviderPresentation?.validateOffer?.(receipt) ?? true),
                };
              }),
            ),
          ];
      const attempt = await prepareProviderPresentationAttempt({
        envelopes,
        ...(deps.presentationLedger ? { ledger: deps.presentationLedger } : {}),
        ...(contextEpochDecision
          ? {
              scope: {
                scopeKey: contextEpochDecision.scopeKey,
                contextEpoch: contextEpochDecision.contextEpoch,
              },
            }
          : {}),
        opportunityContext: {
          ownerUserId: userId,
          threadId,
          invocationId,
          consumerCatId: catId,
          surface: 'dynamic_context',
          now: Date.now(),
        },
        buildEffectivePrompt: (segments) => composeEffectivePrompt(injectSystemPrompt, segments).effectivePrompt,
        ...(durableTranscriptWriter
          ? { createPromptGenerationId: durableTranscriptWriter.keyedContentDigest.bind(durableTranscriptWriter) }
          : {}),
      });
      try {
        applyPreparedPrompt(attempt);
      } catch (error) {
        await attempt.release('provider_generation_replaced');
        throw error;
      }
      currentPresentationAttempt = attempt;
      const generationReadyAtMs = Date.now();
      if (contextContinuityHandshake && contextEpochDecision) {
        recordContextProjectionFinalGeneration(invocationSpan, {
          handshake: contextContinuityHandshake,
          transition: contextEpochDecision.transition,
          contextMode: contextEpochDecision.contextMode,
          contextEpoch: contextEpochDecision.contextEpoch,
          ...(projectionDeltaSize ? { deltaSize: projectionDeltaSize } : {}),
          admitted: attempt.admitted,
        });
      }
      const providerCarrier = contextContinuityHandshake?.coordinate.providerCarrier;
      presentationDelivery = createPresentationDeliveryAttempt({
        catId,
        invocationId,
        attempt,
        providerAdapterId: providerCarrier
          ? `${providerCarrier.provider}:${providerCarrier.carrier}`
          : 'unknown:unknown',
        omittedOpportunityIds: nativeAuthContinuation ? [] : omittedMemoryCueOpportunityIds,
        ...(deps.memoryCuePromptService ? { memoryCuePromptService: deps.memoryCuePromptService } : {}),
        ...(lifecycleProviderPlans.length > 0 && deps.turnLifecycleHooks && !nativeAuthContinuation
          ? {
              lifecyclePresentation: {
                hooks: deps.turnLifecycleHooks,
                plans: lifecycleProviderPlans,
                carrier: lifecycleProviderPresentation,
                signal,
              },
            }
          : {}),
        ...(contextContinuityHandshake ? { contextContinuity: contextContinuityHandshake } : {}),
        telemetry: {
          generationReadyAtMs,
          recordDeliveryLatency: (latencyMs) => recordContextProjectionDeliveryLatency(invocationSpan, latencyMs),
          recordLedgerOutcome: (outcome) => recordContextProjectionLedgerOutcome(invocationSpan, outcome),
        },
      });
    };
    /**
     * F296 B4a: construct exactly one final generation — epoch decision,
     * context prompt factory, identity injection, presentation mapper and
     * ledger reservation — from a settled continuity verdict.
     *
     * For carriers without a provider-owned pre-prompt seam this runs eagerly,
     * exactly as before. For preflight carriers it runs inside `settle`, after
     * the adapter has minted the verdict from a real provider response.
     */
    /**
     * F296 B4b: apply compactions the adapter observed for the bound runtime,
     * before this generation's prompt is built.
     *
     * Support is resolved per event source, so a carrier cannot borrow another
     * carrier's proof, and an unsupported source fails the invocation instead of
     * being silently dropped. Replay suppression lives in the epoch owner.
     */
    const currentCompactionRefs = new Set<string>();
    const applyProviderCompactions = async (
      compactions: readonly ProviderCompactionObservation[] | undefined,
    ): Promise<void> => {
      if (!compactions || compactions.length === 0) return;
      if (!contextCapability) throw new Error('authoritative_compaction_capability_unavailable');
      const support = resolveAuthoritativeCompactionSupport({
        capability: contextCapability,
        eventSource: 'codex_app_server_context_compaction',
      });
      if (support.status === 'unsupported') {
        throw new Error(`authoritative_compaction_unsupported:${support.reason}`);
      }
      if (!deps.contextEpochOwner) throw new Error('authoritative_compaction_owner_unavailable');
      for (const compaction of compactions) {
        currentCompactionRefs.add(compaction.evidenceRef);
        await deps.contextEpochOwner.observeCompaction({
          userId,
          catId,
          threadId,
          event: {
            eventId: compaction.eventId,
            runtimeSessionId: compaction.runtimeSessionId,
            evidenceRef: compaction.evidenceRef,
          },
        });
      }
    };

    const buildFinalGeneration = async (): Promise<void> => {
      await resolveContextEpoch();
      if (!nativeAuthContinuation) {
        await applyEpochScopedPrompt();
        computeIdentityInjection();
      }
      await prepareCurrentPresentationDelivery();
    };
    if (!usesProviderContinuityPreflight) await buildFinalGeneration();

    if (durableTranscriptWriter && !deps.sessionChainStore) {
      throw new Error('request_generation_transcript_owner_incomplete');
    }
    requestGenerationRecorder =
      durableTranscriptWriter && deps.sessionChainStore
        ? createRequestGenerationRecorder({
            invocationId,
            threadId,
            userId,
            catId,
            transcriptWriter: durableTranscriptWriter,
            sessionChainStore: deps.sessionChainStore,
            ...(deps.profileRepository ? { profileRepository: deps.profileRepository } : {}),
            ...(deps.memoryCuePromptService?.recordProfileOpeningObserved
              ? {
                  onProfileOpeningObserved: (delivery) =>
                    deps.memoryCuePromptService!.recordProfileOpeningObserved!(delivery),
                }
              : {}),
            snapshot: () => {
              const presentations: RequestGenerationPresentationV1[] = [
                ...requestGenerationPresentations(currentPresentationAttempt),
                ...sentLifecycleFragments.map(({ binding }) => ({
                  owner: binding.pluginId,
                  kind: 'runtime_context' as const,
                  sourceRefs: [
                    { owner: 'runtime_context' as const, ref: `plugin:${binding.pluginId}/${binding.contributionId}` },
                  ],
                  decision: 'admitted' as const,
                })),
              ];
              const messageSourceRefs = requestGenerationMessageSourceRefs({
                threadId,
                invocationId,
                promptMessageIds,
                presentations,
                injectSystemPrompt,
                hasContextHint: Boolean(contextHintPrefix),
                hasStagingPrepend: Boolean(stagingPrepend),
                hasRoutingContextProjection: Boolean(routingContextPrepend),
                hasMissionPrefix: Boolean(missionPrefix),
              });
              return {
                continuity: requestGenerationContinuity(contextContinuityHandshake, contextEpochDecision, [
                  ...currentCompactionRefs,
                ]),
                messageSourceRefs,
                nativeInstructionSourceRefs: [
                  {
                    owner: 'system_prompt',
                    ref: CAT_CAFE_SYSTEM_PROMPT_SOURCE_REF,
                  },
                ],
                presentations,
              };
            },
          })
        : undefined;

    // F089 Phase 2+3: Create tmux spawn override for agent-in-pane execution
    let spawnCliOverride: AgentServiceOptions['spawnCliOverride'];
    let agentCarrierSessionFactory: AgentServiceOptions['agentCarrierSessionFactory'];
    const providerOwnsTransport =
      service.windowsProviderHosts ||
      service.usesOwnProcessTransport ||
      (!frozenExecutionBinding.registeredAcpLaunch &&
        service.windowsProviderHostForTurn?.({
          executionPreferences: frozenExecutionBinding.executionPreferences,
          executionAccount: frozenExecutionBinding.executionAccount,
        }));
    if (deps.tmuxGateway && workingDirectory && !providerOwnsTransport) {
      const { resolveWorktreeIdByPath } = await import('../../../../workspace/workspace-security.js');
      const { createTmuxSpawnOverride } = await import('../../../../terminal/tmux-agent-spawner.js');
      const { createTmuxAgentCarrierSessionFactory } = await import(
        '../../../../terminal/tmux-agent-carrier-session.js'
      );
      try {
        const worktreeId = await resolveWorktreeIdByPath(workingDirectory);
        spawnCliOverride = createTmuxSpawnOverride(
          worktreeId,
          invocationId,
          userId,
          deps.tmuxGateway,
          deps.agentPaneRegistry,
          catId as string,
        );
        agentCarrierSessionFactory = createTmuxAgentCarrierSessionFactory({
          worktreeId,
          userId,
          tmuxGateway: deps.tmuxGateway,
          ...(deps.agentPaneRegistry ? { agentPaneRegistry: deps.agentPaneRegistry } : {}),
          catId: catId as string,
        });
      } catch {
        log.warn({ workingDirectory }, 'resolveWorktreeIdByPath failed — skipping tmux pane');
      }
    }

    const reasoningEffortOverride = frozenExecutionBinding.threadPreferences?.reasoningEffortOverride;
    if (frozenExecutionBinding.threadPreferences?.effortReadFailed) {
      yield {
        type: 'system_info' as const,
        catId,
        content: JSON.stringify({
          type: 'thread_effort_override_read_failed',
          message: 'Thread effort override could not be loaded; using the member default for this invocation.',
        }),
        timestamp: Date.now(),
      };
    }

    const threadSpeedOverride = frozenExecutionBinding.threadPreferences?.speedOverride;
    if (frozenExecutionBinding.threadPreferences?.speedReadFailed) {
      yield {
        type: 'system_info' as const,
        catId,
        content: JSON.stringify({
          type: 'thread_speed_override_read_failed',
          message: 'Thread speed override could not be loaded; using the member default for this invocation.',
        }),
        timestamp: Date.now(),
      };
    }
    const requestedServiceTier =
      provider === 'openai' && catConfig
        ? (resolveCodexSpeed({
            clientId: catConfig.clientId,
            authType: resolvedAccount?.authType,
            model: frozenExecutionBinding.executionPreferences?.model ?? catConfig.defaultModel,
            memberDefault: catConfig.cli?.serviceTier,
            threadOverride: threadSpeedOverride,
          }).requested ?? undefined)
        : undefined;

    const entrustedWorkSourceMessageId = params.a2aTriggerMessageId ?? params.executionCausal?.triggerMessageId;
    const entrustedWorkTaskStore = deps.taskStore;

    // #1542: build the managed compaction launch plan once. The SAME plan is
    // handed to the carrier (which derives the single `--settings` injection)
    // and consumed at the compaction boundary as carrier-readiness evidence —
    // readiness proves the exact carrier this invocation will launch, never a
    // guessed project root. Assets resolve from the API install root, so this
    // works for thread-workspace cwds and zero-write external projects alike.
    const compactionLaunchPlan = provider === 'anthropic' ? buildClaudeCompactionLaunchPlan() : undefined;
    if (compactionLaunchPlan?.ready && typeof deps.registry.setExpectedCompactionCarrier === 'function') {
      // #1542 guard 4: bind the carrier identity to the DURABLE callback
      // principal — survives API restarts and never evicts live authority.
      await deps.registry.setExpectedCompactionCarrier(invocationId, compactionLaunchPlan.carrierIdentity);
    }

    const codexAccountLaunch = frozenExecutionBinding.codexAccountLaunch;
    const executionAccount = frozenExecutionBinding.executionAccount;
    const requiresImportedHistory =
      activeSessionRecordForResume?.externalImport?.cliSessionId === sessionId && Boolean(sessionId);
    const savedAgyAcp =
      process.platform === 'win32' &&
      !isScopedMember &&
      service.usesSessionInstructions &&
      frozenExecutionBinding.implementation?.key === agyAdapterRef &&
      frozenExecutionBinding.registeredAcpLaunch?.agyProfile;
    const previousNativeBinding = activeSessionRecordForResume?.nativeSessionBinding;
    const legacyDirectAgyAcp =
      process.platform === 'win32' && isAgyAcp && !isScopedMember && !service.usesSessionInstructions;
    const legacyAgyDataRoot =
      sessionId &&
      previousNativeBinding?.carrier === 'agy_acp' &&
      (legacyDirectAgyAcp ||
        (savedAgyAcp &&
          !effectiveToolExecutionPolicy &&
          previousNativeBinding.cliSessionId === sessionId &&
          previousNativeBinding.agentName === `cat-cafe-${catId}`))
        ? resolveAgyAcpLegacyDataRoot()
        : undefined;
    const exactResumeId =
      requiresImportedHistory || usesRegisteredOpenCode || requiresStrictSavedResume || savedAgyAcp
        ? sessionId
        : undefined;
    const codexImportedHistory = resolveCodexImportedHistory(
      activeSessionRecordForResume,
      hostExecutionBoundary,
      exactResumeId,
    );
    const baseOptions: AgentServiceOptions = {
      ...(legacyAgyDataRoot && deps.sessionChainStore
        ? { agyAcpRecovery: { legacyDataRoot: legacyAgyDataRoot, store: deps.sessionChainStore } }
        : {}),
      ...frozenExecutionBinding.providerOptions,
      ...(frozenExecutionBinding.codexLaunchPolicy
        ? { codexLaunchPolicy: frozenExecutionBinding.codexLaunchPolicy }
        : {}),
      ...(frozenExecutionBinding.executionPreferences
        ? { executionPreferences: frozenExecutionBinding.executionPreferences }
        : {}),
      ...(frozenExecutionBinding.frozenL0Input ? { frozenL0Input: frozenExecutionBinding.frozenL0Input } : {}),
      ...(params.onRemoteExecutionDispatched
        ? { onRemoteExecutionDispatched: params.onRemoteExecutionDispatched }
        : {}),
      ...(activeSessionRecordForResume?.nativeSessionBinding
        ? { nativeSessionBinding: activeSessionRecordForResume.nativeSessionBinding }
        : {}),
      ...(exactResumeId ? { requireExactResume: true } : {}),
      ...(codexImportedHistory ? { codexImportedHistory } : {}),
      ...(params.routeIntent ? { routeIntent: params.routeIntent } : {}),
      callbackEnv,
      ...(compactionLaunchPlan ? { compactionLaunchPlan } : {}),
      ...(invocationCapacitySnapshot
        ? {
            contextCapacity: invocationCapacitySnapshot.capacity,
            // #1381: native window for provider-native injection is owned by
            // member config, captured pre-pin; may be null (no injection).
            contextNativeWindowTokens: invocationCapacitySnapshot.nativeWindowTokens,
          }
        : {}),
      ...(reasoningEffortOverride ? { reasoningEffortOverride } : {}),
      ...(requestedServiceTier ? { requestedServiceTier } : {}),
      ...(accountEnv ? { accountEnv } : {}),
      ...(resolvedAccount?.claude ? { claudeTokenAccount: true } : {}),
      ...(resolvedAccount?.agy ? { agyAccount: resolvedAccount.agy } : {}),
      ...(codexAccountLaunch ? { codexAccountLaunch } : {}),
      ...(service.usesSessionInstructions && params.systemPrompt ? { systemPrompt: params.systemPrompt } : {}),
      ...(service.usesSessionInstructions ? { executionAccountProjectRoot: frozenExecutionBinding.projectRoot } : {}),
      ...(service.usesSessionInstructions && frozenExecutionBinding.registeredAcpLaunch
        ? { registeredAcpLaunch: frozenExecutionBinding.registeredAcpLaunch }
        : {}),
      ...(codexAccountLaunch?.authMode === 'api_key' && resolvedAccount?.baseUrl && resolvedAccount.apiKey
        ? {
            codexGatewayCredentialVersion: codexGatewayCredentialVersion(
              resolvedAccount.baseUrl,
              resolvedAccount.apiKey,
            ),
          }
        : {}),
      auditContext: {
        invocationId,
        executionId: params.parentInvocationId ?? invocationId,
        threadId,
        userId,
        catId,
      },
      // A preflight carrier has no ids yet — they arrive inside `settle` — so it
      // gets the stable array rather than being denied an anchor entirely.
      // Without this, app_server model-capacity recovery could never resume the
      // exact invocation even though the final generation knows its coordinates.
      ...(usesProviderContinuityPreflight || anchorPromptMessageIds.length > 0
        ? {
            recoveryAnchor: {
              threadId,
              invocationId,
              promptMessageIds: anchorPromptMessageIds,
            },
          }
        : {}),
      ...(workingDirectory ? { workingDirectory } : {}),
      ...(params.contentBlocks ? { contentBlocks: params.contentBlocks } : {}),
      ...(params.uploadDir ? { uploadDir: params.uploadDir } : {}),
      ...(deps.resolveTrustedImagePath ? { resolveTrustedImagePath: deps.resolveTrustedImagePath } : {}),
      ...(signal ? { signal } : {}),
      ...(spawnCliOverride ? { spawnCliOverride } : {}),
      ...(agentCarrierSessionFactory ? { agentCarrierSessionFactory } : {}),
      ...(params.liveCompanion ? { liveCompanion: params.liveCompanion } : {}),
      ...(deps.runtimeInteractionPort ? { runtimeInteractionPort: deps.runtimeInteractionPort } : {}),
      ...(entrustedWorkTaskStore && entrustedWorkSourceMessageId
        ? {
            resolveEntrustedWorkTaskRef: async () =>
              resolveEntrustedWorkTaskRefFromSource(await entrustedWorkTaskStore.listByThread(threadId), {
                sourceMessageId: entrustedWorkSourceMessageId,
                threadId,
                ownerUserId: userId,
                ownerCatId: catId,
              }),
          }
        : {}),
      ...(claudeCompactionHooks ? { claudeCompactionHooks } : {}),
      ...(params.onAgentClientActiveRunReady
        ? {
            activeRunDispatch: {
              invocationId,
              register: (dispatcher) => params.onAgentClientActiveRunReady!({ catId, dispatcher }),
            },
          }
        : {}),
      invocationId,
      ...(sessionId ? { cliSessionId: sessionId } : {}),
      ...(isResume && !injectSystemPrompt && params.systemPrompt
        ? { resumeFallbackSystemPrompt: params.systemPrompt }
        : {}),
      // F118: Keep liveness warnings visible, but leave termination to explicit user cancel.
      livenessProbe: { stallAutoKill: false, stallWarningMs: CAT_INVOCATION_STALL_WARNING_MS },
      ...(catConfig?.cliConfigArgs?.length ? { cliConfigArgs: catConfig.cliConfigArgs } : {}),
      ...(executionAccount ? { executionAccount } : {}),
      parentSpan: invocationSpan,
      ...(effectiveToolExecutionPolicy ? { toolExecutionPolicy: effectiveToolExecutionPolicy } : {}),
      ...(scopedMemberLaunch ? { pluginNativeLaunch: scopedMemberLaunch } : {}),
    };

    let lastErrorMessage: string | undefined;
    const userVisibleOutputSessionIds = new Set<string>();
    const userVisibleOutputCountedSessionIds = new Set<string>();

    // clowder#915 R4 cloud P1 #3 (defer seal): when a mid-stream agent_loop
    // crosses the seal threshold (opencode step_finish ≥ 0.85 fillRatio),
    // we capture the seal intent here instead of firing requestSeal inline.
    // The actual sealer.requestSeal + sessionManager.delete + finalize is
    // executed at the `done` event boundary, so post-seal text/tool events
    // in the SAME opencode invocation (tool-loop tail) still find an active
    // SessionRecord via getActive() and write to transcript normally.
    // Cleared on done (after deferred execution) or any inline seal that
    // already fired (the active record is gone so no second seal makes sense).
    let pendingMidStreamSeal: {
      sessionId: string;
      reason: SealReason;
      policyRevision: string;
      healthSnapshot: ContextHealth;
      activeRecord: SessionRecord;
    } | null = null;

    const recordActiveSessionUserVisibleOutput = async (): Promise<void> => {
      if (!deps.sessionChainStore) return;
      try {
        // F198 Bug #3: bg looks up its record by the stable chainKey, not
        // getActive (a sealed/rotated bg record must still be found).
        const activeRec =
          isBgCarrier && bgChainKey
            ? await deps.sessionChainStore.getByChainKey(bgChainKey)
            : await deps.sessionChainStore.getActive(catId, threadId, userId);
        if (!activeRec) return;
        userVisibleOutputSessionIds.add(activeRec.id);
        if ((activeRec.messageCount ?? 0) !== 0) return;
        await deps.sessionChainStore.update(activeRec.id, {
          messageCount: 1,
          updatedAt: Date.now(),
        });
        userVisibleOutputCountedSessionIds.add(activeRec.id);
        sessionRounds.record(1, { [AGENT_ID]: catId });
      } catch {
        /* best-effort: messageCount miss won't break invocation */
      }
    };

    const keepInTranscript = createLifecycleTranscriptFilter();
    const recordTranscriptEvent = async (msg: AgentMessage) => {
      // F24 Phase C: Record event to the active session transcript (best-effort)
      if (deps.transcriptWriter && deps.sessionChainStore) {
        try {
          const activeRec = await deps.sessionChainStore.getActive(catId, threadId, userId);
          if (activeRec && keepInTranscript(msg, activeRec.id)) {
            const sessInfo: TranscriptSessionInfo = {
              sessionId: activeRec.id,
              threadId,
              catId: activeRec.catId,
              ...(activeRec.cliSessionId ? { cliSessionId: activeRec.cliSessionId } : {}),
              seq: activeRec.seq,
            };
            // Record the raw agent message as a transcript event
            deps.transcriptWriter.appendEvent(sessInfo, msg as unknown as Record<string, unknown>, invocationId);
          }
        } catch {
          /* best-effort */
        }
      }
    };

    const processMessage = async (msg: AgentMessage): Promise<AgentMessage[]> => {
      if (
        msg.type === 'done' &&
        msg.metadata?.usage &&
        hostExecutionBoundary &&
        hostExecutionBoundary.carrier !== 'undeclared'
      ) {
        msg = { ...msg, metadata: { ...msg.metadata, usageCarrier: hostExecutionBoundary.carrier } };
      }
      msg = redactClaudeLaunchToken(msg, resolvedAccount?.claude ? accountEnv?.CLAUDE_CODE_OAUTH_TOKEN : undefined);
      if (executionAccount && msg.metadata)
        msg = {
          ...msg,
          metadata: {
            ...msg.metadata,
            executionAccount,
            ...(msg.metadata.usage ? { usage: { ...msg.metadata.usage, executionAccount } } : {}),
          },
        };
      if (provider === 'anthropic')
        observeClaudeQuotaMessage(
          frozenExecutionBinding.projectRoot,
          executionAccount,
          msg.metadata?.model ?? catConfig?.defaultModel ?? '',
          msg,
          resolvedAccount?.claude
            ? undefined
            : () =>
                nativeClaudeQuotaSourceKnown(
                  frozenExecutionBinding.workspace.workingProjectRoot ?? frozenExecutionBinding.projectRoot,
                  catConfig?.cliConfigArgs ?? [],
                  accountEnv,
                ),
        );
      const outputs: AgentMessage[] = [];

      // clowder#915 (cloud P1): F8/F24 usage + context_health block extracted so
      // it can run from BOTH the `done` branch (existing behavior) AND the
      // `agent_loop` branch (NEW — opencode's step_finish event carries
      // mid-stream token usage via agent_loop). Before this extraction, the
      // agent_loop's early-return at L2322 silently dropped usage → no
      // context_health → no seal → no handoff → opencode CLI hung at context
      // limit. Closes over processMessage's lexical scope (catId, provider,
      // session store, deps, outputs, etc.). Parameter `msg` shadows the
      // outer param so all the existing `msg.metadata.usage.*` refs resolve
      // correctly to whatever message we're processing.
      //
      // clowder#915 R4 cloud P1 #3 (defer seal): callers from the agent_loop
      // branch pass `deferSealForMidStream: true` so the seal case CAPTURES
      // intent into `pendingMidStreamSeal` instead of firing `requestSeal`
      // immediately. The actual seal is executed at the `done` boundary, so
      // post-seal text/tool events from the same opencode tool loop still
      // find an active session via getActive() and write to transcript.
      const processUsageAndContextHealth = async (
        msg: AgentMessage,
        options: { deferSealForMidStream?: boolean } = {},
      ): Promise<void> => {
        if (!msg.metadata?.usage) return;
        // F152: Record OTel token usage + LLM call duration
        const modelBucket = normalizeModel(msg.metadata.model ?? '');
        const providerSystem = provider ?? 'unknown';
        const tokenAttrs = {
          [AGENT_ID]: catId,
          [GENAI_SYSTEM]: providerSystem,
          [GENAI_MODEL]: modelBucket,
          [OPERATION_NAME]: 'invoke',
        };
        lifecycleUsage = {
          inputTokens: msg.metadata.usage.inputTokens,
          outputTokens: msg.metadata.usage.outputTokens,
        };
        if (msg.metadata.usage.inputTokens) {
          tokenUsage.add(msg.metadata.usage.inputTokens, { ...tokenAttrs, [STATUS]: 'input' });
        }
        if (msg.metadata.usage.outputTokens) {
          tokenUsage.add(msg.metadata.usage.outputTokens, { ...tokenAttrs, [STATUS]: 'output' });
        }
        if (msg.metadata.usage.durationApiMs) {
          llmCallDuration.record(msg.metadata.usage.durationApiMs / 1000, tokenAttrs);
        }

        // F153 Phase B: Retrospective LLM call span (created after-the-fact from done event)
        // Only create when durationApiMs is available — providers without timing data
        // (Codex, Gemini, Kimi) would produce misleading 0-duration spans.
        if (invocationSpan && msg.metadata.usage.durationApiMs) {
          recordLlmCallSpan(
            invocationSpan,
            catId,
            providerSystem,
            modelBucket,
            {
              durationApiMs: msg.metadata.usage.durationApiMs,
              inputTokens: msg.metadata.usage.inputTokens,
              outputTokens: msg.metadata.usage.outputTokens,
              cacheReadTokens: msg.metadata.usage.cacheReadTokens,
            },
            invocationId,
          );
        }

        // F230: include model + provider so all carrier paths (PTY, bg, -p) can
        // populate bubble footer metadata from invocation_usage.
        // PTY carrier text events carry no metadata (transcriptEntriesToAgentMessages);
        // this is their only metadata source. For -p/bg the frontend handler is
        // first-write-wins → idempotent (text event writes metadata first, this is no-op).
        outputs.push({
          type: 'system_info' as const,
          catId,
          content: JSON.stringify({
            type: 'invocation_usage',
            catId,
            usage: msg.metadata.usage,
            model: msg.metadata.model,
            provider: msg.metadata.provider,
            ...(msg.metadata.executionAccount ? { executionAccount: msg.metadata.executionAccount } : {}),
            // F319 Phase E.1: served facts are only known at done; carry them on the live
            // channel so the bubble shows them without a history reload. Absent = unobserved.
            ...servedFactsPayload(msg.metadata),
          }),
          timestamp: Date.now(),
        });

        // F024/#1329: Context-health observation is carrier-owned and remains
        // available even when a test or unmanaged caller has no chain store.
        // Persistence and lifecycle actions still require managed session state.
        if (invocationCapacitySnapshot) {
          try {
            invocationCapacitySnapshot = applyUsageEvidenceToInvocationSnapshot({
              snapshot: invocationCapacitySnapshot,
              catId,
              capability: service.contextCapability?.() ?? invocationCapacitySnapshot.capability,
              reportedWindowSize: msg.metadata.usage.contextWindowSize,
              observedWindow: msg.metadata.contextWindowObservation,
            });
            if (deps.sessionChainStore) {
              invocationCapacitySnapshot = await applyActiveSessionCapacityPin({
                snapshot: invocationCapacitySnapshot,
                catId,
                threadId,
                userId,
                sessionChainStore: deps.sessionChainStore,
              });
            }
          } catch {
            /* keep the pre-provider snapshot; never rediscover config/model inputs here */
          }
        }
        const capacity = invocationCapacitySnapshot?.capacity;
        const authoritativeUsage = invocationCapacitySnapshot
          ? resolveAuthoritativeContextUsage(msg.metadata.usage, invocationCapacitySnapshot.capability)
          : undefined;
        const windowSize = capacity && capacity.source !== 'unresolved' ? capacity.windowTokens : undefined;
        if (windowSize && !authoritativeUsage && msg.metadata.usage.isCumulativeUsage === true) {
          log.warn(
            {
              catId,
              threadId,
              invocationId,
              windowSize,
            },
            'non-authoritative cumulative usage observed; skipping context_health and lifecycle actions',
          );
          geminiContextFallback.add(1, { [AGENT_ID]: catId, [TRIGGER]: 'no_per_turn_signal' });
        }
        // Usage is independently observed even when the carrier has not proved
        // a window. Keep missing capacity/binding visible without also claiming
        // the current turn's authoritative usage is absent.
        if (authoritativeUsage) {
          const previousPolicyExecution = invocationPolicySnapshot.execution;
          invocationHasAuthoritativeUsage = true;
          try {
            await refreshInvocationPolicyExecution();
          } catch {
            /* current invocation still owns the refined in-memory snapshot */
          }
          if (
            previousPolicyExecution.status !== invocationPolicySnapshot.execution.status ||
            previousPolicyExecution.missingCapabilities.join('\0') !==
              invocationPolicySnapshot.execution.missingCapabilities.join('\0')
          ) {
            outputs.push({
              type: 'system_info' as const,
              catId,
              content: JSON.stringify({
                type: 'session_policy_execution',
                invocationId,
                previousExecution: previousPolicyExecution,
                effectiveStrategy: invocationPolicySnapshot,
              }),
              timestamp: Date.now(),
            });
          }
        }
        if (capacity && windowSize && authoritativeUsage) {
          const { usedTokens, usedFrom } = authoritativeUsage;
          const source: ContextHealth['source'] = capacity.actionable ? 'exact' : 'approx';
          // #1208 denominator fix: fillRatio denominator is inputCeilingTokens
          // (effective input budget = window - output reserve), not the raw window.
          // This is the correct denominator because usedTokens measures INPUT tokens
          // consumed, and the actionable ceiling for lifecycle decisions is the input
          // ceiling, not the total window that includes output reserve.
          const inputCeiling = capacity.inputCeilingTokens;
          const health: ContextHealth = {
            usedTokens,
            windowTokens: windowSize,
            fillRatio: inputCeiling > 0 ? Math.min(usedTokens / inputCeiling, 1.0) : 0,
            source,
            usedFrom,
            measuredAt: Date.now(),
          };
          // Update SessionRecord (best-effort): persist health + usage snapshot
          if (deps.sessionChainStore) {
            try {
              const activeRecord = await deps.sessionChainStore.getActive(catId, threadId, userId);
              if (activeRecord) {
                const u = msg.metadata?.usage!;
                const cacheRuntime = sessionCacheRuntimeKey(hostExecutionBoundary);
                await deps.sessionChainStore.update(activeRecord.id, {
                  contextHealth: health,
                  lastUsage: {
                    ...(u.inputTokens != null ? { inputTokens: u.inputTokens } : {}),
                    ...(u.outputTokens != null ? { outputTokens: u.outputTokens } : {}),
                    ...(u.cacheReadTokens != null ? { cacheReadTokens: u.cacheReadTokens } : {}),
                    ...(u.cacheCreation5mTokens != null ? { cacheCreation5mTokens: u.cacheCreation5mTokens } : {}),
                    ...(u.cacheCreation1hTokens != null ? { cacheCreation1hTokens: u.cacheCreation1hTokens } : {}),
                    ...(u.costUsd != null ? { costUsd: u.costUsd } : {}),
                    cacheObservation:
                      !cacheRuntime || hadStreamError || msg.errorCode || signal?.aborted
                        ? undefined
                        : observeSessionCache({
                            record: activeRecord,
                            invocationId,
                            runtime: cacheRuntime,
                            model: msg.metadata?.model ?? frozenExecutionBinding.executionPreferences?.model ?? '',
                            requestStartedAt: executionStartedAt,
                            observedAt: health.measuredAt,
                            contextTokens: usedTokens,
                            usage: u,
                          }),
                  },
                  updatedAt: Date.now(),
                });
              }
            } catch {
              /* best-effort */
            }
          }
          // F-BLOAT: Detect context compression for re-injection on next turn.
          // When usedTokens drops >60% from previous known value, the CLI
          // auto-compacted its context. Flag for systemPrompt re-injection.
          const cKey = `${userId}:${catId as string}:${threadId}`;
          const prevFill = _prevContextFill.get(cKey);
          _prevContextFill.set(cKey, usedTokens);
          if (prevFill && usedTokens < prevFill * 0.4) {
            _needsReinjection.add(cKey);
          }
          outputs.push({
            type: 'system_info' as const,
            catId,
            content: JSON.stringify({ type: 'context_health', catId, health }),
            timestamp: Date.now(),
          });

          // F33: Strategy-driven seal decision (replaces F24 Phase B shouldSeal)
          // #1208: lifecycle actions require actionable capacity and an actual
          // carrier-authoritative usage signal; static client ids are not evidence.
          if (
            deps.sessionSealer &&
            deps.sessionChainStore &&
            invocationPolicyExecutionPersisted &&
            invocationPolicySnapshot.execution.status === 'active'
          ) {
            try {
              // F062-fix: api_key + approx health can be noisy on third-party
              // gateways. Keep context_health observability but do not act on it.
              // Policy remains immutable; missing execution evidence produces
              // degraded/unavailable status before this branch, never a fallback.
              const provider = frozenExecutionBinding.catConfig?.clientId;
              const profileMode = callbackEnv[ANTHROPIC_PROFILE_MODE_KEY];
              const strategy = invocationPolicySnapshot.config;
              const isAnthropicApiKey = provider === 'anthropic' && profileMode === ANTHROPIC_PROFILE_MODE_API_KEY;
              const skipAutoSealForApproxApiKey = isAnthropicApiKey && health.source === 'approx';
              const skipAutoSealForApiKeyCompress = isAnthropicApiKey && strategy.strategy === 'compress';
              if (!skipAutoSealForApproxApiKey && !skipAutoSealForApiKeyCompress) {
                const activeRecord = await deps.sessionChainStore.getActive(catId, threadId, userId);
                // #1208 denominator fix: pass inputCeiling (not raw windowTokens)
                // to shouldTakeAction — remaining budget is inputCeiling - usedTokens.
                const action = shouldTakeAction(
                  health.fillRatio,
                  inputCeiling,
                  health.usedTokens,
                  activeRecord?.hybridProgress?.observedCount ?? null,
                  strategy,
                );

                switch (action.type) {
                  case 'none':
                    break;
                  case 'warn': {
                    // F225 软层: queue a cat-facing hint for the NEXT prompt. A
                    // system_info output would never reach the cat (routing feeds only
                    // `text` into previousResponses; ContextAssembler drops
                    // userId='system') — so we ride the prompt-injection channel
                    // (consumed at effectivePrompt assembly, ~line 1538). Nudges the cat
                    // to run the context-self-management 3-axis self-check — NOT "handoff
                    // now" (handoff-vs-compress is the cat's judgment). cKey matches the
                    // compressionKey used there: `${userId}:${catId}:${threadId}`.
                    queueContextHint(
                      cKey,
                      buildContextManagementHint({
                        source: health.source,
                        compressionCount: activeRecord?.compressionCount ?? null,
                      }),
                    );
                    break;
                  }
                  case 'seal':
                  case 'seal_after_compress': {
                    if (activeRecord) {
                      // clowder#915 R4 cloud P1 #3: when called from agent_loop
                      // (deferSealForMidStream=true), CAPTURE the seal intent
                      // and let the `done` branch execute it. Firing inline
                      // here would clear the active session pointer and break
                      // transcript writes for the rest of the opencode
                      // tool-loop's text/tool events.
                      if (options.deferSealForMidStream) {
                        pendingMidStreamSeal = {
                          sessionId: activeRecord.id,
                          reason: action.reason,
                          policyRevision: invocationPolicySnapshot.revision,
                          healthSnapshot: health,
                          activeRecord,
                        };
                        break;
                      }
                      const sealResult = await deps.sessionSealer.requestSeal({
                        sessionId: activeRecord.id,
                        reason: action.reason,
                        expectedPolicyRevision: invocationPolicySnapshot.revision,
                      });
                      if (sealResult.accepted) {
                        // If a done-path seal just fired inline, any pending
                        // mid-stream intent is now obsolete (active record is
                        // gone). Clear so the deferred-execution block below
                        // does not double-seal.
                        pendingMidStreamSeal = null;
                        sessionManager.delete(userId, catId, threadId).catch(() => {});
                        const sealTimestamp = Date.now();
                        const continuityCapsule = params.continuityCapsule
                          ? completeCapsuleForSeal(params.continuityCapsule, {
                              invocationId,
                              createdAt: sealTimestamp,
                              seal: {
                                sessionId: activeRecord.id,
                                sessionSeq: activeRecord.seq + 1,
                                reason: action.reason,
                                healthSnapshot: health,
                              },
                            })
                          : undefined;
                        const sealInfoMessage = {
                          type: 'system_info' as const,
                          catId,
                          content: JSON.stringify({
                            type: 'session_seal_requested',
                            catId,
                            sessionId: activeRecord.id,
                            sessionSeq: activeRecord.seq + 1,
                            reason: action.reason,
                            healthSnapshot: health,
                            ...(continuityCapsule
                              ? {
                                  continuityCapsule,
                                  continuityDiagnostics: {
                                    source: 'route_state',
                                    boundary: continuityCapsule.continuationReason,
                                    generated: true,
                                    persistedVia: 'session_seal_requested',
                                    threadId,
                                    catId,
                                    invocationId,
                                    sessionId: activeRecord.id,
                                  },
                                }
                              : {}),
                          }),
                          timestamp: sealTimestamp,
                        };
                        outputs.push(sealInfoMessage);
                        if (deps.transcriptWriter) {
                          const sessInfo: TranscriptSessionInfo = {
                            sessionId: activeRecord.id,
                            threadId,
                            catId: activeRecord.catId,
                            ...(activeRecord.cliSessionId ? { cliSessionId: activeRecord.cliSessionId } : {}),
                            seq: activeRecord.seq,
                          };
                          deps.transcriptWriter.appendEvent(
                            sessInfo,
                            sealInfoMessage as unknown as Record<string, unknown>,
                            invocationId,
                          );
                        }
                        deps.sessionSealer.finalize({ sessionId: activeRecord.id }).catch(() => {});
                      }
                    }
                    break;
                  }
                  case 'allow_compress':
                    // Don't seal — let CLI compress. Log for observability.
                    outputs.push({
                      type: 'system_info' as const,
                      catId,
                      content: JSON.stringify({
                        type: 'strategy_allow_compress',
                        catId,
                        strategy: strategy.strategy,
                        compressionCount: activeRecord?.compressionCount ?? null,
                        hybridProgress: activeRecord?.hybridProgress ?? null,
                        executionStatus: invocationPolicySnapshot.execution,
                        healthSnapshot: health,
                      }),
                      timestamp: Date.now(),
                    });
                    break;
                }
              }
            } catch {
              /* best-effort: strategy failure doesn't break invocation */
            }
          }
        }
      };

      if (msg.type === 'error') {
        hadStreamError = true;
        lastErrorMessage = msg.error;
      }

      if (msg.type === 'session_init' && msg.sessionId) {
        appliedIdentityCoordinate = undefined;
        if (exactResumeId && msg.sessionId !== exactResumeId) {
          const history = requiresImportedHistory
            ? 'imported native'
            : usesRegisteredOpenCode
              ? 'saved OpenCode'
              : 'saved native';
          throw new Error(`The ${history} session was not resumed; refusing to replace its history`);
        }
        log.info(
          { cliSessionId: msg.sessionId, threadId, catId, userId, invocationId },
          'Session init: binding session',
        );
        let sessionRuntimeBindingAccepted = !deps.sessionChainStore;

        // F198 Phase C P1-1: register bg carrier daemon session for Hub observability.
        // Only fires when the provider is claude-bg; msg.sessionId is the daemon shortId.
        if (deps.agentPaneRegistry && msg.metadata?.provider === 'claude-bg') {
          deps.agentPaneRegistry.registerBgCarrier({
            invocationId,
            catId,
            daemonShortId: msg.sessionId,
            threadId,
          });
        }

        // F24 + F198 Bug #3: ensure a SessionRecord exists for this session.
        if (isBgCarrier && bgChainKey && deps.sessionChainStore) {
          // bg: look up the conversation by its stable chainKey. ACTIVE record →
          // just update cliSessionId to the current daemon shortId (NO seal+create
          // — that cascade is the multi-turn amnesia root cause). Missing (first
          // round) OR externally sealed (cloud review P1: manual/threshold/reaper)
          // → create a fresh record carrying the chainKey; the index re-points to
          // it and the sealed record is NOT revived. (done bookkeeping still uses
          // getByChainKey without a status filter for write tolerance.)
          try {
            const bgRec = await deps.sessionChainStore.getByChainKey(bgChainKey);
            if (bgRec && bgRec.status === 'active') {
              if (bgRec.cliSessionId !== msg.sessionId) {
                const bound = await requireManagedSessionRuntimeIdBinding(
                  deps.sessionChainStore,
                  bgRec.id,
                  msg.sessionId,
                );
                sessionRuntimeBindingAccepted = true;
                await deps.sessionChainStore.update(bound.id, {
                  ...(params.continuityCapsule ? { continuityCapsule: params.continuityCapsule } : {}),
                  updatedAt: Date.now(),
                });
              } else {
                sessionRuntimeBindingAccepted = true;
                if (params.continuityCapsule) {
                  await deps.sessionChainStore.update(bgRec.id, {
                    continuityCapsule: params.continuityCapsule,
                  });
                }
              }
            } else {
              const logicalRec = await getOrCreateManagedSessionRecord(deps.sessionChainStore, {
                threadId,
                catId,
                userId,
                chainKey: bgChainKey,
                compressionCount: invocationCapacitySnapshot?.capability.observesCompression ? 0 : null,
              });
              const newRec =
                logicalRec.cliSessionId === msg.sessionId
                  ? logicalRec
                  : await requireManagedSessionRuntimeIdBinding(deps.sessionChainStore, logicalRec.id, msg.sessionId);
              sessionRuntimeBindingAccepted = true;
              invocationPolicyRecordId = newRec.id;
              await refreshInvocationPolicyExecution();
              if (params.continuityCapsule) {
                await deps.sessionChainStore.update(newRec.id, {
                  continuityCapsule: params.continuityCapsule,
                });
              }
            }
          } catch (err) {
            if (err instanceof SessionRuntimeIdBindingConflictError) throw err;
            // Best-effort — don't break the invocation chain
          }
        } else if (deps.sessionChainStore) {
          try {
            const existing = await deps.sessionChainStore.getActive(catId, threadId, userId);
            if (existing) {
              if (!existing.cliSessionId) {
                const bound = await requireManagedSessionRuntimeIdBinding(
                  deps.sessionChainStore,
                  existing.id,
                  msg.sessionId,
                );
                sessionRuntimeBindingAccepted = true;
                await deps.sessionChainStore.update(bound.id, {
                  ...sessionWorkspaceBinding,
                  ...(params.continuityCapsule ? { continuityCapsule: params.continuityCapsule } : {}),
                  updatedAt: Date.now(),
                });
              } else if (existing.cliSessionId !== msg.sessionId) {
                if (msg.ephemeralSession) {
                  // ACP transport: sessionId is per-invocation (newSession() each time).
                  // This is normal — NOT a "session replaced" event. Just update the tracked ID.
                  const bound = await requireManagedSessionRuntimeIdBinding(
                    deps.sessionChainStore,
                    existing.id,
                    msg.sessionId,
                  );
                  sessionRuntimeBindingAccepted = true;
                  await deps.sessionChainStore.update(bound.id, {
                    ...sessionWorkspaceBinding,
                    ...(params.continuityCapsule ? { continuityCapsule: params.continuityCapsule } : {}),
                    updatedAt: Date.now(),
                  });
                } else {
                  // CLI session changed → old context is lost (resume failed / CLI restarted).
                  // A provider-authenticated native resume rejection is stricter than
                  // the legacy compatibility path: its replacement thread already
                  // exists, but the async generator is paused on session_init, so we
                  // must commit sealed-old + bound-new before allowing prompt.settle
                  // and turn/start to continue.
                  let sealAccepted = false;
                  const declaredReplacement = isCodexSessionReplacementProvenance(msg.sessionReplacement)
                    ? msg.sessionReplacement
                    : undefined;
                  const runtimeReplacement = matchingCodexSessionReplacement(msg, existing.cliSessionId);
                  const nativeResumeReplacement =
                    runtimeReplacement?.cause === 'native_resume_rejected' ? runtimeReplacement : undefined;
                  const staleNativeResumeReplacement =
                    declaredReplacement?.cause === 'native_resume_rejected' &&
                    declaredReplacement.previousNativeThreadId !== existing.cliSessionId
                      ? declaredReplacement
                      : undefined;
                  const rolloverId = `${invocationId}:codex-native-resume`;
                  if (staleNativeResumeReplacement) {
                    throw new SessionRolloverCommitError(
                      'Native session rollover previous runtime is no longer active',
                      [
                        buildSessionRolloverLifecycleMessage({
                          catId,
                          rolloverId,
                          status: 'failed',
                          reason: nativeResumeRolloverReason(staleNativeResumeReplacement),
                          failureStage: 'seal_request',
                        }),
                      ],
                    );
                  }
                  const sealReason = nativeResumeReplacement
                    ? nativeResumeRolloverReason(nativeResumeReplacement)
                    : antigravityReplacementSealReason(msg, existing.cliSessionId ?? existing.id);
                  const rolloverLifecycleMessages: AgentMessage[] = [];

                  if (nativeResumeReplacement) {
                    const nativeSealReason = nativeResumeRolloverReason(nativeResumeReplacement);
                    const failed = (failureStage: SessionRolloverFailureStage, message: string): never => {
                      throw new SessionRolloverCommitError(message, [
                        ...rolloverLifecycleMessages,
                        buildSessionRolloverLifecycleMessage({
                          catId,
                          rolloverId,
                          status: 'failed',
                          reason: nativeSealReason,
                          failureStage,
                        }),
                      ]);
                    };
                    const sessionSealer =
                      deps.sessionSealer ?? failed('seal_request', 'Native session rollover requires SessionSealer');
                    const sealResult = await sessionSealer
                      .requestSeal({
                        sessionId: existing.id,
                        reason: sealReason,
                      })
                      .catch((err: unknown) =>
                        failed(
                          'seal_request',
                          `Native session rollover seal request failed: ${err instanceof Error ? err.message : String(err)}`,
                        ),
                      );
                    if (!sealResult.accepted) {
                      failed('seal_request', 'Native session rollover seal request was not accepted');
                    }
                    const pendingMessage = buildSessionRolloverLifecycleMessage({
                      catId,
                      rolloverId,
                      status: 'pending',
                      reason: nativeSealReason,
                    });
                    rolloverLifecycleMessages.push(pendingMessage);
                    outputs.push(pendingMessage);
                    const finalizeResult = await sessionSealer
                      .finalize({ sessionId: existing.id })
                      .catch((err: unknown) =>
                        failed(
                          'seal_finalize',
                          `Native session rollover seal finalize failed: ${err instanceof Error ? err.message : String(err)}`,
                        ),
                      );
                    if (!finalizeResult.sealed) {
                      failed('seal_finalize', 'Native session rollover could not finalize the previous SessionRecord');
                    }
                    sealAccepted = true;
                  } else if (deps.sessionSealer) {
                    try {
                      const result = await deps.sessionSealer.requestSeal({
                        sessionId: existing.id,
                        reason: sealReason,
                      });
                      sealAccepted = result.accepted;
                      if (sealAccepted) {
                        const runtimeLifecycle = msg.sessionLifecycle;
                        if (runtimeLifecycle && deps.transcriptWriter) {
                          const sealTimestamp = Date.now();
                          deps.transcriptWriter.appendEvent(
                            {
                              sessionId: existing.id,
                              threadId,
                              catId: existing.catId,
                              ...(existing.cliSessionId ? { cliSessionId: existing.cliSessionId } : {}),
                              seq: existing.seq,
                            },
                            {
                              type: 'system_info',
                              catId,
                              content: JSON.stringify({
                                type: 'antigravity_runtime_lifecycle',
                                runtime: runtimeLifecycle.runtime,
                                runtimeSessionId: runtimeLifecycle.runtimeSessionId,
                                previousRuntimeSessionId: runtimeLifecycle.previousRuntimeSessionId,
                                sealReason,
                                drainResult: runtimeLifecycle.drainResult,
                                degraded: runtimeLifecycle.degraded === true,
                                unexpectedRuntimeSessionSwitch:
                                  sealReason === UNEXPECTED_RUNTIME_SESSION_SWITCH_SEAL_REASON,
                                ...(runtimeLifecycle.degradedReason
                                  ? { degradedReason: runtimeLifecycle.degradedReason }
                                  : {}),
                              }),
                              timestamp: sealTimestamp,
                            },
                            invocationId,
                          );
                        }
                      }
                    } catch {
                      /* best-effort seal */
                    }
                  } else {
                    // Fallback: no sealer available — bare update (legacy path)
                    const now = Date.now();
                    await deps.sessionChainStore.update(existing.id, {
                      status: 'sealed',
                      sealReason,
                      sealedAt: now,
                      updatedAt: now,
                    });
                    sealAccepted = true;
                  }

                  // Only create new active record if old one was successfully sealed.
                  // Otherwise we'd have two active records — a dirty state.
                  if (sealAccepted || !deps.sessionSealer) {
                    let logicalRecId: string | undefined;
                    try {
                      if (runtimeReplacement && params.continuityCapsule) {
                        const sealTimestamp = Date.now();
                        const continuityCapsule = completeCapsuleForRuntimeReplacement(params.continuityCapsule, {
                          invocationId,
                          createdAt: sealTimestamp,
                          seal: {
                            sessionId: existing.id,
                            sessionSeq: existing.seq + 1,
                            reason: sealReason,
                          },
                          replacement: runtimeReplacement,
                        });
                        await deps.sessionChainStore.update(existing.id, { continuityCapsule });
                        const sealInfoMessage = {
                          type: 'system_info' as const,
                          catId,
                          content: JSON.stringify({
                            type: 'session_seal_requested',
                            catId,
                            sessionId: existing.id,
                            sessionSeq: existing.seq + 1,
                            reason: sealReason,
                            continuityCapsule,
                            continuityDiagnostics: {
                              source: 'runtime_replacement',
                              boundary: 'runtime_replacement',
                              sealMechanism: sealReason,
                              replacement: runtimeReplacement,
                              generated: true,
                              persistedVia: 'session_seal_requested',
                              threadId,
                              catId,
                              invocationId,
                              sessionId: existing.id,
                            },
                          }),
                          timestamp: sealTimestamp,
                        };
                        outputs.push(sealInfoMessage);
                        if (deps.transcriptWriter) {
                          const sessInfo: TranscriptSessionInfo = {
                            sessionId: existing.id,
                            threadId,
                            catId: existing.catId,
                            ...(existing.cliSessionId ? { cliSessionId: existing.cliSessionId } : {}),
                            seq: existing.seq,
                          };
                          deps.transcriptWriter.appendEvent(
                            sessInfo,
                            sealInfoMessage as unknown as Record<string, unknown>,
                            invocationId,
                          );
                        }
                      }
                      if (!nativeResumeReplacement) {
                        deps.sessionSealer?.finalize({ sessionId: existing.id }).catch(() => {});
                      }
                      // F118 D1: Inherit failure count from the replaced session.
                      // create() doesn't accept consecutiveRestoreFailures, so use immediate update().
                      const inheritedFailures = existing.consecutiveRestoreFailures ?? 0;
                      const logicalRec = await deps.sessionChainStore.create({
                        ...sessionWorkspaceBinding,
                        threadId,
                        catId,
                        userId,
                        compressionCount: invocationCapacitySnapshot?.capability.observesCompression ? 0 : null,
                      });
                      logicalRecId = logicalRec.id;
                      let newRec;
                      try {
                        newRec = await requireManagedSessionRuntimeIdBinding(
                          deps.sessionChainStore,
                          logicalRec.id,
                          msg.sessionId,
                        );
                      } catch (err) {
                        if (nativeResumeReplacement) {
                          const now = Date.now();
                          await deps.sessionChainStore.update(logicalRec.id, {
                            status: 'sealed',
                            sealReason: 'replacement_bind_failed',
                            sealedAt: now,
                            updatedAt: now,
                          });
                        }
                        throw err;
                      }
                      sessionRuntimeBindingAccepted = true;
                      invocationPolicyRecordId = newRec.id;
                      await refreshInvocationPolicyExecution();
                      if (inheritedFailures > 0) {
                        await deps.sessionChainStore.update(newRec.id, {
                          consecutiveRestoreFailures: inheritedFailures,
                          ...sessionWorkspaceBinding,
                          ...(params.continuityCapsule ? { continuityCapsule: params.continuityCapsule } : {}),
                        });
                      } else if (params.continuityCapsule) {
                        await deps.sessionChainStore.update(newRec.id, {
                          ...sessionWorkspaceBinding,
                          continuityCapsule: params.continuityCapsule,
                        });
                      }
                      if (nativeResumeReplacement) {
                        outputs.push(
                          buildSessionRolloverLifecycleMessage({
                            catId,
                            rolloverId,
                            status: 'succeeded',
                            reason: nativeResumeRolloverReason(nativeResumeReplacement),
                          }),
                        );
                      }
                    } catch (err) {
                      if (nativeResumeReplacement) {
                        if (logicalRecId) {
                          const logicalRec = await deps.sessionChainStore.get(logicalRecId);
                          if (logicalRec?.status === 'active') {
                            const now = Date.now();
                            await deps.sessionChainStore.update(logicalRecId, {
                              status: 'sealed',
                              sealReason: 'replacement_bind_failed',
                              sealedAt: now,
                              updatedAt: now,
                            });
                          }
                        }
                        const failureStage: SessionRolloverFailureStage = logicalRecId
                          ? 'replacement_bind'
                          : 'replacement_create';
                        throw new SessionRolloverCommitError(
                          `Native session rollover ${failureStage} failed: ${err instanceof Error ? err.message : String(err)}`,
                          [
                            ...rolloverLifecycleMessages,
                            buildSessionRolloverLifecycleMessage({
                              catId,
                              rolloverId,
                              status: 'failed',
                              reason: nativeResumeRolloverReason(nativeResumeReplacement),
                              failureStage,
                            }),
                          ],
                        );
                      }
                      throw err;
                    }
                  }
                }
              } else {
                sessionRuntimeBindingAccepted = true;
                if (params.continuityCapsule || hasSessionWorkspaceBinding) {
                  await deps.sessionChainStore.update(existing.id, {
                    ...sessionWorkspaceBinding,
                    continuityCapsule: params.continuityCapsule,
                  });
                }
              }
            } else {
              // No active session (first invocation or previous was sealed)
              const logicalRec = await getOrCreateManagedSessionRecord(deps.sessionChainStore, {
                ...sessionWorkspaceBinding,
                threadId,
                catId,
                userId,
                compressionCount: invocationCapacitySnapshot?.capability.observesCompression ? 0 : null,
              });
              const newRec =
                logicalRec.cliSessionId === msg.sessionId
                  ? logicalRec
                  : await requireManagedSessionRuntimeIdBinding(deps.sessionChainStore, logicalRec.id, msg.sessionId);
              sessionRuntimeBindingAccepted = true;
              invocationPolicyRecordId = newRec.id;
              await refreshInvocationPolicyExecution();
              if (params.continuityCapsule) {
                await deps.sessionChainStore.update(newRec.id, {
                  continuityCapsule: params.continuityCapsule,
                });
              }
            }
          } catch (err) {
            if (err instanceof SessionRuntimeIdBindingConflictError || err instanceof SessionRolloverCommitError) {
              throw err;
            }
            // Best-effort — don't break the invocation chain
          }
        }

        if (msg.nativeSessionBinding && deps.sessionChainStore) {
          const record = await deps.sessionChainStore.getActive(catId, threadId, userId);
          if (
            !sessionRuntimeBindingAccepted ||
            record?.cliSessionId !== msg.sessionId ||
            msg.nativeSessionBinding.cliSessionId !== msg.sessionId
          ) {
            throw new Error('Native continuity binding could not be committed to the active session');
          }
          const committed = await deps.sessionChainStore.update(record.id, {
            nativeSessionBinding: msg.nativeSessionBinding,
          });
          if (!committed?.nativeSessionBinding || committed.nativeSessionBinding.cliSessionId !== msg.sessionId) {
            throw new Error('Native continuity persistence failed before stream advancement');
          }
        }

        if (invocationCapacitySnapshot && msg.nativeSessionBinding) {
          invocationCapacitySnapshot = applyVerifiedNativeModelToInvocationSnapshot(
            invocationCapacitySnapshot,
            msg.nativeSessionBinding,
            msg.sessionId,
          );
        }

        if (sessionRuntimeBindingAccepted) {
          appliedIdentityCoordinate = isBgCarrier ? (invocationPolicyRecordId ?? bgChainKey) : msg.sessionId;
          try {
            await sessionManager.store(userId, catId, threadId, msg.sessionId);
          } catch {
            // Redis write failure — session won't persist, but chain continues
          }
        }

        if (invocationCapacitySnapshot && deps.sessionChainStore) {
          try {
            invocationCapacitySnapshot = await applyActiveSessionCapacityPin({
              snapshot: invocationCapacitySnapshot,
              catId,
              threadId,
              userId,
              sessionChainStore: deps.sessionChainStore,
            });
          } catch {
            /* best-effort persistence; the current invocation already owns its snapshot */
          }
        }

        if (deps.runtimeSessionStore && deps.sessionChainStore) {
          try {
            const activeRec = await deps.sessionChainStore.getActive(catId, threadId, userId);
            if (activeRec) {
              await syncAntigravityRuntimeMetadata({
                runtimeSessionStore: deps.runtimeSessionStore,
                sessionChainStore: deps.sessionChainStore,
                activeRec,
                msg,
                userVisibleOutputSessionIds,
                threadId,
                catId,
                userId,
              });
            }
          } catch (err) {
            log.warn({ threadId, catId, err }, 'Antigravity runtime metadata sync failed');
          }
        }

        // Push session info as system_info for frontend status panel
        // Include sessionSeq if SessionChainStore is available
        let sessionSeq: number | undefined;
        if (deps.sessionChainStore) {
          try {
            const activeRec = await deps.sessionChainStore.getActive(catId, threadId, userId);
            sessionSeq = activeRec != null ? activeRec.seq + 1 : undefined;
          } catch {
            /* best-effort */
          }
        }
        outputs.push({
          type: 'system_info' as const,
          catId,
          content: JSON.stringify({
            type: 'invocation_metrics',
            kind: 'session_started',
            sessionId: msg.sessionId,
            invocationId,
            ...(sessionSeq !== undefined ? { sessionSeq } : {}),
          }),
          timestamp: Date.now(),
        });
      }

      if (msg.type === 'done') {
        // === CAT_RESPONDED / CAT_ERROR 审计 (fire-and-forget) ===
        // P1 fix: when error was yielded during stream, emit CAT_ERROR instead of CAT_RESPONDED
        const durationMs = Date.now() - startTime;
        const auditType = hadStreamError ? AuditEventTypes.CAT_ERROR : AuditEventTypes.CAT_RESPONDED;
        auditLog
          .append({
            type: auditType,
            threadId,
            data: {
              catId,
              userId,
              invocationId,
              durationMs,
              ...(hadStreamError ? { error: lastErrorMessage ?? 'unknown stream error' } : {}),
              isFinal: isLastCat,
              metadata: msg.metadata,
            },
          })
          .catch((err) => {
            log.warn({ threadId, invocationId, err }, `${auditType} audit write failed`);
          });

        // Increment session messageCount (best-effort).
        // This counter is critical for unseal safety: empty sessions (0 messages)
        // can be displaced, but sessions with user-visible output must not be
        // silently sealed or folded away before a final done event arrives.
        if (isBgCarrier && bgChainKey && deps.sessionChainStore) {
          // F198 Bug #3: bg updates its chainKey record — messageCount (unless
          // already counted this turn via recordActiveSessionUserVisibleOutput)
          // + latestResumeSessionId (the daemon's new fork UUID from done
          // metadata = the NEXT round's `--resume` target).
          try {
            const bgRec = await deps.sessionChainStore.getByChainKey(bgChainKey);
            if (bgRec) {
              const countThisTurn = !userVisibleOutputCountedSessionIds.has(bgRec.id);
              const newCount = (bgRec.messageCount ?? 0) + 1;
              const resumeSessionId = msg.metadata?.resumeSessionId;
              const updateResume =
                typeof resumeSessionId === 'string' && resumeSessionId !== bgRec.latestResumeSessionId;
              await deps.sessionChainStore.update(bgRec.id, {
                updatedAt: Date.now(),
                ...(countThisTurn ? { messageCount: newCount } : {}),
                ...(updateResume ? { latestResumeSessionId: resumeSessionId } : {}),
              });
              if (countThisTurn) {
                sessionRounds.record(newCount, { [AGENT_ID]: catId });
              }
            }
          } catch {
            /* best-effort: messageCount miss won't break invocation */
          }
        } else if (deps.sessionChainStore) {
          try {
            const activeRec = await deps.sessionChainStore.getActive(catId, threadId, userId);
            if (activeRec) {
              if (!userVisibleOutputCountedSessionIds.has(activeRec.id)) {
                const newCount = (activeRec.messageCount ?? 0) + 1;
                await deps.sessionChainStore.update(activeRec.id, {
                  messageCount: newCount,
                  updatedAt: Date.now(),
                });
                sessionRounds.record(newCount, { [AGENT_ID]: catId });
              }
            }
          } catch {
            /* best-effort: messageCount miss won't break invocation */
          }
        }

        // Push completion metrics for frontend status panel
        outputs.push({
          type: 'system_info' as const,
          catId,
          content: JSON.stringify({
            type: 'invocation_metrics',
            kind: 'invocation_complete',
            invocationId,
            durationMs,
            sessionId: msg.metadata?.sessionId,
          }),
          timestamp: Date.now(),
        });

        // F070 Phase 3a: Capture execution digest for external project dispatch (best-effort)
        if (capturedMissionPack && workingDirectory && deps.executionDigestStore) {
          try {
            const { captureExecutionDigest } = await import(
              '../../../../../config/governance/execution-digest-capture.js'
            );
            const digestInput = captureExecutionDigest(
              capturedMissionPack,
              {
                summary: '', // Visible invocation metadata is populated by the running member.
                filesChanged: [],
                blocked: false,
                hadError: hadStreamError,
              },
              { projectPath: workingDirectory, threadId, catId: catId as string, userId },
            );
            deps.executionDigestStore.create(digestInput);
          } catch {
            /* best-effort: digest capture failure doesn't break invocation */
          }
        }

        // F8/F24 usage + context_health (extracted to helper for clowder#915
        // — see processUsageAndContextHealth declaration at top of processMessage).
        // #1580: seal clears the active pointer and flushes the transcript.
        // Record the real done in its current session before either can happen.
        await recordTranscriptEvent(msg);
        await processUsageAndContextHealth(msg);

        // clowder#915 R4 cloud P1 #3 (defer seal execution): if an earlier
        // agent_loop captured a pending seal intent and the done-branch
        // helper above didn't already fire its own seal (which would have
        // cleared pendingMidStreamSeal), execute the deferred seal NOW at
        // this clean boundary. Built from the snapshot captured at agent_loop
        // time, so health/reason/continuity reflect the moment the threshold
        // was actually crossed (not whatever done's metadata.usage happens
        // to carry, which is often empty for opencode).
        if (pendingMidStreamSeal && deps.sessionSealer && deps.sessionChainStore) {
          const pending = pendingMidStreamSeal;
          pendingMidStreamSeal = null;
          try {
            const sealResult = await deps.sessionSealer.requestSeal({
              sessionId: pending.sessionId,
              reason: pending.reason,
              expectedPolicyRevision: pending.policyRevision,
            });
            if (sealResult.accepted) {
              sessionManager.delete(userId, catId, threadId).catch(() => {});
              const sealTimestamp = Date.now();
              const continuityCapsule = params.continuityCapsule
                ? completeCapsuleForSeal(params.continuityCapsule, {
                    invocationId,
                    createdAt: sealTimestamp,
                    seal: {
                      sessionId: pending.sessionId,
                      sessionSeq: pending.activeRecord.seq + 1,
                      reason: pending.reason,
                      healthSnapshot: pending.healthSnapshot,
                    },
                  })
                : undefined;
              const sealInfoMessage = {
                type: 'system_info' as const,
                catId,
                content: JSON.stringify({
                  type: 'session_seal_requested',
                  catId,
                  sessionId: pending.sessionId,
                  sessionSeq: pending.activeRecord.seq + 1,
                  reason: pending.reason,
                  healthSnapshot: pending.healthSnapshot,
                  // Mark as deferred so downstream observers can distinguish
                  // mid-stream-captured seals from synchronous done-time seals.
                  deferredFrom: 'mid_stream_agent_loop',
                  ...(continuityCapsule
                    ? {
                        continuityCapsule,
                        continuityDiagnostics: {
                          source: 'route_state',
                          boundary: continuityCapsule.continuationReason,
                          generated: true,
                          persistedVia: 'session_seal_requested',
                          threadId,
                          catId,
                          invocationId,
                          sessionId: pending.sessionId,
                        },
                      }
                    : {}),
                }),
                timestamp: sealTimestamp,
              };
              outputs.push(sealInfoMessage);
              if (deps.transcriptWriter) {
                const sessInfo: TranscriptSessionInfo = {
                  sessionId: pending.activeRecord.id,
                  threadId,
                  catId: pending.activeRecord.catId,
                  ...(pending.activeRecord.cliSessionId ? { cliSessionId: pending.activeRecord.cliSessionId } : {}),
                  seq: pending.activeRecord.seq,
                };
                deps.transcriptWriter.appendEvent(
                  sessInfo,
                  sealInfoMessage as unknown as Record<string, unknown>,
                  invocationId,
                );
              }
              deps.sessionSealer.finalize({ sessionId: pending.sessionId }).catch(() => {});
            }
          } catch {
            /* best-effort: deferred seal failure doesn't break invocation */
          }
        }

        // A carrier may report failure only on its terminal frame. Both routes settle the
        // original response from error events, including when there is no assistant text.
        if (
          msg.errorCode &&
          !hadError &&
          !signal?.aborted &&
          msg.providerOutcome !== 'cancelled' &&
          (msg.providerOutcome === 'failed' ||
            (msg.errorCode !== 'INVOCATION_CANCELLED' && msg.errorCode !== 'cancelled'))
        ) {
          outputs.push({
            type: 'error',
            catId,
            errorCode: msg.errorCode,
            error: '执行客户端报告本次请求失败，未返回具体说明。',
            timestamp: msg.timestamp,
          });
        }
        // A provider's generic cancellation cannot erase a Stop reason already known by the Host.
        const localStopReason = signal.aborted ? signal.reason : undefined;
        const useHostStopReason =
          msg.providerOutcome === 'cancelled' &&
          msg.errorCode === 'cancelled' &&
          (localStopReason === MEMBER_TIMEOUT_REASON ||
            localStopReason === 'user_cancel' ||
            localStopReason === 'cancel_all');
        outputs.push({ ...msg, ...(useHostStopReason ? { errorCode: localStopReason } : {}), isFinal: isLastCat });
      } else {
        // F153 Phase I: agent_loop is telemetry-only — record marker, never push to outputs
        // (no user-visible signal, no transcript write, no downstream forwarding).
        // processMessage is an arrow function (not a loop), so `return outputs` (empty here)
        // is the correct way to skip the remaining branches and transcript writer below.
        if (msg.type === 'agent_loop') {
          if (invocationSpan) recordAgentLoop(invocationSpan);
          // clowder#915: opencode emits step_finish (mid-stream LLM-call boundary)
          // as agent_loop carrying token usage. Route through F8/F24 so
          // context_health computes + seal can fire BEFORE the CLI hits its context
          // window. For agent_loop messages without usage (other producers under
          // F153 Phase I semantics), the helper returns early — no behavior change.
          //
          // clowder#915 R4 cloud P1 #3: deferSealForMidStream=true so the helper
          // CAPTURES seal intent into pendingMidStreamSeal instead of firing
          // requestSeal inline. The actual seal executes at the `done` boundary
          // below — preserving transcript writes for the rest of the opencode
          // tool-loop's text/tool events.
          await processUsageAndContextHealth(msg, { deferSealForMidStream: true });
          return outputs;
        }
        // Main-merge: record user-visible session output (independent of toolTracing — uses raw msg).
        if (isUserVisibleSessionOutput(msg)) {
          await recordActiveSessionUserVisibleOutput();
        }

        // F153 Phase J AC-J2/J3 + J-B AC-J7: real-duration MCP tool spans when provider
        // injects toolUseId, legacy zero-duration fallback otherwise (provider not yet
        // wired per KD-41). For Slice J-B: enrich the AgentMessage with `toolTracing` so
        // downstream `toStoredToolEvent` carries the tool span pointer into persistence
        // (enabling AC-J8 hydrate-side real-duration restore). Push happens after enrichment
        // (see line below) so outputs carry the enriched form, not the raw msg.
        let enrichedMsg = msg;
        if (msg.type === 'tool_use' && msg.toolName && invocationSpan) {
          if (msg.toolUseId) {
            const span = toolSpanTracker.start(msg.toolName, msg.toolUseId, msg.toolInput as Record<string, unknown>);
            if (span) {
              const sc = span.spanContext();
              enrichedMsg = {
                ...msg,
                toolTracing: {
                  traceId: sc.traceId,
                  spanId: sc.spanId,
                  parentSpanId: invocationSpan.spanContext().spanId,
                },
              };
            }
          } else {
            recordToolUseSpan(invocationSpan, catId, msg.toolName, msg.toolInput as Record<string, unknown>);
          }
        }
        // F153 Phase J AC-J2 + J-B AC-J7: pair tool_result with matching tool_use span,
        // stamp `toolTracing` BEFORE closing the span (getContext peeks without removing),
        // then close with status.
        if (msg.type === 'tool_result' && msg.toolUseId) {
          const ctx = toolSpanTracker.getContext(msg.toolUseId);
          if (ctx && invocationSpan) {
            enrichedMsg = {
              ...msg,
              toolTracing: {
                traceId: ctx.traceId,
                spanId: ctx.spanId,
                parentSpanId: invocationSpan.spanContext().spanId,
              },
            };
          }
          toolSpanTracker.end(msg.toolUseId, msg.toolResultStatus ?? 'unknown');
        }

        outputs.push(attachInvocationIdToTaskProgress(enrichedMsg));

        // F26: Detect task management tools and emit task_progress for frontend
        if (msg.type === 'tool_use' && msg.toolName) {
          const progress = extractTaskProgress(msg.toolName, msg.toolInput);
          if (progress) {
            outputs.push({
              type: 'system_info' as const,
              catId,
              content: JSON.stringify({ type: 'task_progress', catId, invocationId, ...progress }),
              timestamp: Date.now(),
            });
          }
        }
      }

      if (msg.type !== 'done') await recordTranscriptEvent(msg);

      return outputs;
    };

    const streamProcessedOutputs = async function* (sourceMsg: AgentMessage | undefined): AsyncIterable<AgentMessage> {
      if (!sourceMsg) return;
      const messageObservedAt = Date.now();
      for (const out of await processMessage(sourceMsg)) {
        if (!hostCut)
          routingDispatchFailureClass ??= classifyRoutingDispatchFailure({
            ...(out.metadata?.cliDiagnostics?.reasonCode
              ? { cliReasonCode: out.metadata.cliDiagnostics.reasonCode }
              : {}),
            ...(out.errorCode ? { providerErrorCode: out.errorCode } : {}),
          });
        if (routingDispatchFailureClass !== undefined) routingFailureObservedAt ??= messageObservedAt;
        if (out.type === 'error') {
          hadError = true;
          const cancelled = out.errorCode === 'INVOCATION_CANCELLED';
          hadProviderCancellation ||= cancelled;
          if (!cancelled) await noteProviderFailure(out);
          terminalTaskProgressStatus = 'interrupted';
          terminalInterruptReason = cancelled ? 'aborted' : 'error';
        }
        if (out.type === 'done' && out.errorCode !== undefined) {
          if (out.errorCode === 'INVOCATION_CANCELLED') {
            hadProviderCancellation = true;
            terminalTaskProgressStatus = 'interrupted';
            terminalInterruptReason = 'aborted';
          } else await noteProviderFailure(out);
        }
        await maybePersistTaskProgress(out);
        if (out.type === 'done' && terminalTaskProgressStatus === null) {
          if (hadError) {
            terminalTaskProgressStatus = 'interrupted';
            terminalInterruptReason = 'error';
          } else if (signal?.aborted) {
            terminalTaskProgressStatus = 'interrupted';
            terminalInterruptReason = 'aborted';
          } else {
            terminalTaskProgressStatus = 'completed';
            terminalInterruptReason = null;
          }
        }
        if (out.type === 'done') {
          if (hadError && out.errorCode === undefined) {
            const cut = hostCut ? HOST_CUT[hostCut.kind] : undefined;
            out.errorCode = cut ? (hostCutRepeat ? cut.repeatErrorCode : cut.errorCode) : 'PROVIDER_EXECUTION_FAILED';
          }
          await finalizeTaskProgress();
          if (!out.tracing) {
            const sc = invocationSpan.spanContext();
            const parentSid = params.routeSpan?.spanContext().spanId;
            out.tracing = {
              traceId: sc.traceId,
              spanId: sc.spanId,
              ...(parentSid ? { parentSpanId: parentSid } : {}),
            };
          }
          // A consumer may stop as soon as it receives the terminal `done`.
          // Record success before yielding that boundary so iterator.return()
          // cannot turn a completed provider execution into `interrupted`.
          if (!hadError && out.errorCode === undefined && !signal?.aborted) {
            turnExecutionCompletedSuccessfully = true;
          }
        }
        yield out;
      }
    };

    // Self-heal policy (at most one retry total):
    // 1) stale --resume session: "No conversation found with session ID ..."
    // 2) poisoned --resume session: "prompt token count ... exceeds the limit ..."
    // 3) transient CLI bootstrap exit: "CLI 异常退出 (code: 1, signal: none)"
    const initialResumeSessionId = sessionId;
    const shouldTrackGeminiResumeFailures = catId === 'gemini' && Boolean(initialResumeSessionId);
    const resumeFailureCounts: Partial<Record<ResumeFailureKind, number>> = {};
    const maxAttempts = isScopedMember ? 1 : 2;

    // Universal debug log: capture everything needed to diagnose invocation issues.
    // This is provider-agnostic — every cat (Claude, Codex, Gemini, OpenCode, etc.)
    // passes through here before service.invoke() is called.
    {
      const maskEnv = (env: Record<string, string>): Record<string, string> => {
        const masked: Record<string, string> = {};
        for (const k of Object.keys(env)) {
          masked[k] = '***';
        }
        return masked;
      };
      log.debug(
        {
          invocationId,
          catId,
          threadId,
          userId,
          provider: provider ?? 'unknown',
          protocol: effectiveProtocol ?? 'default',
          model: defaultModel ?? 'default',
          accountId: resolvedAccount?.id ?? null,
          accountAuthType: resolvedAccount?.authType ?? null,
          sessionId: sessionId ?? null,
          isResume,
          injectSystemPrompt,
          forceReinjection,
          workingDirectory: workingDirectory ?? null,
          promptLength: effectivePrompt.length,
          systemPromptLength: params.systemPrompt?.length ?? 0,
          callbackEnv: maskEnv(callbackEnv),
          ...(accountEnv ? { accountEnv: maskEnv(accountEnv) } : {}),
        },
        '[invocation] service.invoke() — full context before subprocess launch',
      );
    }

    let allowSessionRetry = !isScopedMember && Boolean(sessionId) && !exactResumeId && !isAgyAcp;
    let allowTransientRetry = !isScopedMember && !isAgyAcp;
    let nextRequestGenerationReason: RequestGenerationRetryReason | undefined;
    let retryFreshReason: 'resume_rejected' | 'resume_failed' | undefined;
    let consumedClaudeCompactionObservation: string | undefined;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await scopedMemberLaunch?.assertCurrent();
      const attemptStartedAt = Date.now();
      let launchCountThisAttempt = 0;
      // In preflight mode the generation does not exist yet — it is built inside
      // `settle`, after the provider verdict. Demanding it here would recreate
      // exactly the ordering this slice removes.
      if (!usesProviderContinuityPreflight && !presentationDelivery) {
        throw new Error('presentation_delivery_attempt_unavailable');
      }
      const continuityInfoMessage = (): AgentMessage => ({
        type: 'system_info',
        catId,
        content: JSON.stringify({
          type: 'context_continuity',
          v: 1,
          invocationId,
          ...contextContinuityHandshake,
          ...(contextEpochDecision
            ? {
                contextEpoch: contextEpochDecision.contextEpoch,
                contextMode: contextEpochDecision.contextMode,
                transition: contextEpochDecision.transition,
              }
            : {}),
        }),
        timestamp: Date.now(),
      });
      /** Emitted once the provider verdict has settled, so it reports the real epoch. */
      let pendingContinuityInfo: AgentMessage | undefined;
      if (!usesProviderContinuityPreflight && contextContinuityHandshake && hasTargetContinuityHandshake) {
        yield continuityInfoMessage();
      }
      const generationRecorder = requestGenerationRecorder;
      const toolEventLog = params.toolEventLog;
      const onRecallInputUpdate = toolEventLog
        ? async (message: AgentMessage): Promise<void> => {
            const safe = await protectNativeProviderResult(message, options);
            if (!safe.toolUseId || !safe.toolName) return;
            // The ledger serializes this update with the original append and later result.
            toolEventLog
              .updateRecallInput(
                threadId,
                { catId, invocationId, toolUseId: safe.toolUseId, toolName: safe.toolName },
                safe.toolInput,
              )
              .catch(() => {});
          }
        : undefined;
      const providerSessionStore = deps.sessionChainStore;
      const logicalSessionId = invocationPolicyRecordId;
      const targetSession = activeSessionRecordForResume;
      const expectedCliSessionId = targetSession?.id === logicalSessionId ? targetSession?.cliSessionId : undefined;
      const assertSessionBindingCurrent =
        providerSessionStore && logicalSessionId
          ? async () => {
              signal.throwIfAborted();
              const identityHolds = await preflightRace(
                Promise.resolve().then(() =>
                  providerSessionStore.isActiveOwnerSession(logicalSessionId, expectedCliSessionId),
                ),
                'sessionIdentity.providerEntry',
                signal,
              );
              if (!identityHolds)
                throw new HostProviderLaunchRejected('session_identity_changed_before_provider_entry');
            }
          : undefined;
      const confirmPresentationColdConsumed = async () => {
        if (!contextEpochDecision || !deps.contextEpochOwner?.confirmColdConsumed) return;
        await deps.contextEpochOwner
          .confirmColdConsumed({
            userId,
            catId,
            threadId,
            contextEpoch: contextEpochDecision.contextEpoch,
          })
          .catch(() => undefined);
      };
      const options: AgentServiceOptions = {
        hostSessionId: activeSessionRecordForResume?.id,
        ...(sessionId ? { sessionId } : {}),
        ...baseOptions,
        ...(requiresStrictSavedResume && assertSessionBindingCurrent ? { assertSessionBindingCurrent } : {}),
        onRecallInputUpdate,
        onAcpCarrierLateExit: (exit) => lateAcpExits.set(serviceIter, exit),
        ...(deps.turnLifecycleHooks
          ? {
              onProviderInputDelivered: async ({ request, body, deliveryId }) => {
                if (
                  signal.aborted ||
                  (requestGenerationRecorder &&
                    currentRequestGenerationCommit?.requestGenerationId !== request.requestGenerationId)
                )
                  return;
                const lifecycle = submittedLifecycle;
                const presentation = submittedPresentation;
                const hasLifecycle =
                  lifecycle?.needsTransportAck &&
                  lifecycle.wireBody === body &&
                  lifecycle.generationId === request.requestGenerationId;
                const hasPresentation =
                  presentation?.wireBody === body &&
                  presentation.delivery === presentationDelivery &&
                  presentation.generationId === request.requestGenerationId;
                if (!hasLifecycle && !hasPresentation) return;
                const evidenceRef = `provider_input:${invocationId}:${request.generationOrdinal}:${deliveryId}`;
                const generationCurrent = () =>
                  !signal.aborted &&
                  (!requestGenerationRecorder ||
                    currentRequestGenerationCommit?.requestGenerationId === request.requestGenerationId);
                try {
                  await requestGenerationRecorder?.recordObserved(request, { evidenceRef });
                  if (!generationCurrent()) return;
                  if (hasLifecycle && submittedLifecycle === lifecycle)
                    confirmedLifecycleFragments = lifecycle.fragments;
                  if (hasPresentation && submittedPresentation === presentation) {
                    presentation.confirmation ??= (async () => {
                      await confirmPresentationColdConsumed();
                      if (!generationCurrent() || submittedPresentation !== presentation) return [];
                      const messages = await presentation.delivery.confirm(`provider_input:${deliveryId}`);
                      presentation.hold?.settle(
                        generationCurrent() &&
                          submittedPresentation === presentation &&
                          presentation.delivery.providerPresentationSettled(),
                      );
                      return messages;
                    })().catch((error: unknown) => {
                      presentation.hold?.settle(false);
                      log.error({ invocationId, error }, 'Failed to persist provider-confirmed presentation');
                      return [];
                    });
                    await presentation.confirmation;
                  }
                } catch (error) {
                  if (hasPresentation) presentation.hold?.settle(false);
                  log.error({ invocationId, error }, 'Failed to persist provider input observation');
                }
              },
            }
          : {}),
        ...(params.liveCompanion
          ? {
              onLiveInputOutcome: async (receipt: import('../../types.js').LiveProviderInputOutcome) => {
                // Preserve the accepted output fence; a rejected follow-up never owns ongoing output.
                if (currentRequestGenerationCommit?.requestGenerationId === receipt.request.requestGenerationId) {
                  if (receipt.outcome !== 'accepted') currentRequestGenerationCommit = previousLiveGeneration?.commit;
                  currentRequestGenerationSettled =
                    receipt.outcome === 'accepted' || (previousLiveGeneration?.settled ?? false);
                  previousLiveGeneration = undefined;
                }
                try {
                  if (receipt.nativeTurnId)
                    await generationRecorder?.recordObserved(receipt.request, {
                      evidenceRef: `codex_live_input:${receipt.nativeTurnId}`,
                    });
                  await generationRecorder?.recordTerminal(receipt.request, receipt.outcome, 'live_native_input');
                } catch (error) {
                  log.error({ invocationId, error }, 'Failed to record Live input outcome');
                }
              },
            }
          : {}),
        ...(generationRecorder ||
        entityNudgePromptPresentation ||
        deps.turnLifecycleHooks ||
        deps.memoryCuePromptService ||
        deferKimiPromptCoverage
          ? {
              beforeProviderLaunch: async (prepared) => {
                signal?.throwIfAborted();
                resetSubmittedPresentation();
                if (
                  nativeAuthContinuation &&
                  (!('body' in prepared.message) || prepared.message.body !== NATIVE_AUTH_CONTINUATION_PROMPT)
                ) {
                  throw new Error('native_auth_continuation_body_mismatch');
                }
                launchCountThisAttempt += 1;
                const liveFollowup =
                  Boolean(params.liveCompanion) &&
                  ['app_server_live_typed_input', 'app_server_live_context_input'].includes(
                    prepared.message.injectionDecision ?? '',
                  );
                let committed: ProviderRequestGenerationCommitV1;
                if (generationRecorder) {
                  const reason =
                    nextRequestGenerationReason ??
                    prepared.boundaryReason ??
                    (launchCountThisAttempt > 1 ? ('provider_continuation' as const) : undefined);
                  if (currentRequestGenerationCommit && !currentRequestGenerationSettled) {
                    const previousOutcome =
                      reason === 'provider_continuation'
                        ? 'accepted'
                        : reason === 'provider_busy'
                          ? 'rejected'
                          : 'replaced';
                    await generationRecorder.recordTerminal(
                      currentRequestGenerationCommit,
                      previousOutcome,
                      reason ?? 'provider_generation_replaced',
                    );
                    currentRequestGenerationSettled = true;
                  }
                  if (liveFollowup)
                    previousLiveGeneration = {
                      commit: currentRequestGenerationCommit,
                      settled: currentRequestGenerationSettled,
                    };
                  const recorded = nativeAuthContinuation
                    ? {
                        ...prepared,
                        message: {
                          ...prepared.message,
                          injectionDecision: 'native_auth_continuation',
                          sourceRefs: [
                            {
                              owner: 'runtime_context' as const,
                              ref: `auth-continuation:${invocationId}:${nativeAuthContinuation.sourceGenerationId}`,
                            },
                          ],
                        },
                      }
                    : prepared;
                  committed = await generationRecorder.recordPrepared(recorded, {
                    attempt: attempt + 1,
                    ...(reason ? { reason } : {}),
                  });
                  currentRequestGenerationCommit = committed;
                  currentRequestGenerationSettled = false;
                  nextRequestGenerationReason = undefined;
                } else {
                  // Test/legacy embedders still need the adapter's exact boundary
                  // to confirm an entity prompt, but have no durable transcript owner.
                  committed = {
                    requestGenerationId: `ephemeral:${invocationId}:${attempt + 1}:${launchCountThisAttempt}`,
                    generationOrdinal: launchCountThisAttempt,
                    sessionId: sessionId ?? `ephemeral:${invocationId}`,
                  };
                }

                const presentation = entityNudgePromptPresentation;
                // These continuations carry only recovery context; the original
                // prompt already delivered and confirmed its nudges. Requiring
                // or confirming them again either blocks recovery or double-writes
                // delivery. Arbitrary fallback/continuation bodies stay strict.
                const isContextContinuation =
                  (prepared.boundaryReason === 'provider_capacity_recovery' &&
                    'body' in prepared.message &&
                    prepared.message.body === '') ||
                  isCodexCompactionContinuation(prepared);
                if (!liveFollowup && !isContextContinuation && !nativeAuthContinuation && presentation) {
                  if (!('body' in prepared.message)) throw new Error('entity_nudge_prepared_prompt_unavailable');
                  if (presentation?.promptContext && !prepared.message.body.includes(presentation.promptContext)) {
                    throw new Error('entity_nudge_prepared_prompt_not_exact');
                  }
                }
                if (
                  !liveFollowup &&
                  !isContextContinuation &&
                  !nativeAuthContinuation &&
                  currentPresentationAttempt &&
                  !(await currentPresentationAttempt.revalidate())
                ) {
                  await currentPresentationAttempt.release('source_changed_before_provider');
                  sourceRefreshRequired = true;
                  throw new Error('memory_cue_source_changed_before_provider');
                }
                if (!liveFollowup && !isContextContinuation && !nativeAuthContinuation) {
                  // The asynchronous cue revalidation above may race an Entity
                  // correction/retirement. Keep this check and confirmation in
                  // the same synchronous turn so the main reply can rebuild.
                  if (presentation && !presentation.isCurrent()) {
                    sourceRefreshRequired = true;
                    throw new Error('entity_source_changed_before_provider');
                  }
                  confirmEntityNudgePresentation('body' in prepared.message ? prepared.message.body : undefined);
                }
                if (deferKimiPromptCoverage) await bindCurrentPromptCoverage();
                if (
                  !liveFollowup &&
                  !isContextContinuation &&
                  !nativeAuthContinuation &&
                  sessionFragmentsForGeneration.some(({ lifetime }) => lifetime.aborted)
                ) {
                  sourceRefreshRequired = true;
                  throw new Error('session_contribution_withdrawn_before_provider');
                }
                if (
                  !liveFollowup &&
                  !isContextContinuation &&
                  !nativeAuthContinuation &&
                  lifecyclePayload &&
                  deps.turnLifecycleHooks &&
                  sentLifecycleFragments.length > 0
                ) {
                  const remaining = Math.ceil(lifecycleDeadlineAt - performance.now());
                  const sourceSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, remaining))]);
                  const current =
                    remaining <= 0
                      ? []
                      : await preflightRace(
                          deps.turnLifecycleHooks.revalidateTurnFragments(
                            lifecyclePayload,
                            sentLifecycleFragments,
                            sourceSignal,
                            lifecycleDeadlineAt,
                          ),
                          'turn-lifecycle-source-freshness',
                          sourceSignal,
                        ).catch(() => []);
                  if (current.length !== sentLifecycleFragments.length) {
                    lifecycleSourceWithdrawn = true;
                    lifecycleFragments = current;
                    sourceRefreshRequired = true;
                    throw new Error('lifecycle_contribution_withdrawn_before_provider');
                  }
                }
                const submittedMessage =
                  !liveFollowup && !isContextContinuation && !nativeAuthContinuation && 'body' in prepared.message
                    ? prepared.message
                    : undefined;
                const exactBody =
                  submittedMessage && submittedMessage.body === (submittedMessage.carrierPrefix ?? '') + effectivePrompt
                    ? submittedMessage.body
                    : undefined;
                submittedLifecycle =
                  exactBody !== undefined && sentLifecycleFragments.length > 0
                    ? {
                        generationId: committed.requestGenerationId,
                        wireBody: exactBody,
                        needsTransportAck: prepared.inputDeliveryEvidence === 'transport_ack',
                        fragments: sentLifecycleFragments,
                      }
                    : undefined;
                if (
                  !liveFollowup &&
                  !isContextContinuation &&
                  !nativeAuthContinuation &&
                  prepared.inputDeliveryEvidence === 'transport_ack' &&
                  lifecycleProviderPlans.length > 0 &&
                  presentationDelivery
                ) {
                  const offered = (currentPresentationAttempt?.admitted ?? []).flatMap(({ envelope }) =>
                    envelope.receipt.domain === 'lifecycle_presentation' ? [envelope.receipt.receipt] : [],
                  );
                  if (offered.length > 0) {
                    if (exactBody === undefined) throw new Error('provider_presentation_prepared_prompt_not_exact');
                    submittedPresentation = {
                      generationId: committed.requestGenerationId,
                      wireBody: exactBody,
                      delivery: presentationDelivery,
                      hold: lifecycleProviderPresentation?.holdDelivery?.(offered, signal),
                    };
                  }
                }
                return committed;
              },
            }
          : {}),
      };
      let suppressedNativeAuthError: AgentMessage | undefined;
      let suppressedMissingSessionError: AgentMessage | undefined;
      let suppressedPromptLimitError: AgentMessage | undefined;
      let suppressedContextOverflowError: AgentMessage | undefined;
      let suppressedTransientCliError: AgentMessage | undefined;
      let suppressedTimeoutError: AgentMessage | undefined;
      // F215: Suppress malformed tool-call error for seal+fresh-retry (AC-C1/C2).
      // Also suppress the system_info malformed_toolcall_detected signal that precedes the error.
      let suppressedMalformedError: AgentMessage | undefined;
      let shouldRetryWithoutSession = false;
      let shouldRetryOnTransientCliExit = false;
      let attemptHasContentOutput = false;
      // Substantive = real model output (text/tool), excludes system_info/session_init/error/done.
      // Used for timeout-retry: system_info (e.g. timeout_diagnostics) must NOT block retry.
      let attemptHasSubstantiveOutput = false;

      // F089: Use abortableNext instead of `for await` so the invocation timeout
      // can break out even when the service generator is stuck on an unresolvable await.
      let settleCount = 0;
      /**
       * F296 B4a preflight fence. `settle` is the only place the final bytes
       * come into existence, and it can only be reached from an adapter that
       * already holds a real provider verdict.
       */
      const continuityPreflight: ProviderContinuityPreflight = {
        ...(sessionId ? { requestedRuntimeSessionId: sessionId } : {}),
        settle: async ({ evidence, compactions }) => {
          if (
            nativeAuthContinuation &&
            (evidence.kind !== 'resumed' ||
              evidence.runtimeSessionId !== nativeAuthContinuation.binding.cliSessionId ||
              evidence.requestedRuntimeSessionId !== nativeAuthContinuation.binding.cliSessionId)
          ) {
            throw new Error('native_auth_continuation_resume_unconfirmed');
          }
          settleCount += 1;
          if (settleCount > 1) {
            // A second verdict in one attempt means the previous generation was
            // never handed to a runtime. Release it rather than leaving a
            // reservation that no prompt will ever claim.
            await presentationDelivery?.release('provider_generation_replaced');
            presentationDelivery = undefined;
            preserveUnsentOpening = true;
          }
          if (!contextContinuityHandshake) throw new Error('context_continuity_handshake_unavailable');
          contextContinuityHandshake = {
            ...contextContinuityHandshake,
            disposition: continuityDispositionFromProviderEvidence({
              evidence,
              coordinate: contextContinuityHandshake.coordinate,
              invocationId,
              ...(retryFreshReason ? { freshReason: retryFreshReason } : {}),
            }),
          };
          await applyProviderCompactions(compactions);
          await buildFinalGeneration();
          preserveUnsentOpening = false;
          if (!presentationDelivery) throw new Error('presentation_delivery_attempt_unavailable');
          pendingContinuityInfo = continuityInfoMessage();
          return { prompt: effectivePrompt, promptGenerationId: promptGenerationId(effectivePrompt) };
        },
      };
      if (ordinaryTaskExecutionId && unclosedServiceIterators.size > 0)
        throw new Error('task_provider_teardown_unconfirmed');
      if (deps.sessionChainStore && invocationPolicyRecordId && hostExecutionBoundary) {
        const currentImplementation = service.implementationSnapshot?.();
        const currentCarrier = service.freshnessCarrierCapability?.();
        const providerEntryBoundary = captureHostExecutionBoundary(
          {
            ...frozenExecutionBinding,
            ...(currentImplementation ? { implementation: currentImplementation } : {}),
          },
          currentCarrier?.carrier ?? hostExecutionBoundary.carrier,
          currentImplementation
            ? { clientId: currentImplementation.clientId, implementation: currentImplementation }
            : undefined,
        );
        const entryChanges = changedHostExecutionBoundary(hostExecutionBoundary, providerEntryBoundary);
        if (entryChanges.length > 0)
          throw new Error(`execution_boundary_changed_before_provider_entry:${entryChanges.join(',')}`);
        // Session identity fence (read-only, atomic in the store): the logical session must still be the
        // active owner and carry the native ID this turn resumes. A concurrent bind/restore/registration
        // during prompt preparation would otherwise send the task to a stale native session.
        await assertSessionBindingCurrent?.();
      }
      // #1838: a covered Windows provider runs in hosts whose own kernel jobs own its tree; the API
      // stays outside every job. The first host is owned and linked to this exact execution BEFORE
      // the provider is marked started, so an API killed from here on leaves a stop proof the next
      // instance can join. A host that cannot be owned fails this turn before any provider exists,
      // while its record can still settle; nothing is launched until the seam takes the host.
      // An opt-in tmux carrier launches the provider in a pane, never in a host: no link for it.
      if (
        (service.windowsProviderHosts || service.windowsProviderHostForTurn?.(options)) &&
        !spawnCliOverride &&
        !agentCarrierSessionFactory &&
        deps.turnExecutionStore?.markProviderStarted
      )
        windowsHostScope =
          process.platform === 'win32'
            ? await createWindowsProviderHostScope({
                execution: { executionId: executionParentInvocationId, invocationId, threadId, catId, userId },
              })
            : createUnixProviderHostScope({
                execution: { executionId: executionParentInvocationId, invocationId, threadId, catId, userId },
              });
      if (
        deps.turnExecutionStore?.markProviderStarted &&
        !(await deps.turnExecutionStore.markProviderStarted(invocationId, Date.now()))
      )
        throw new Error('provider_entry_fence_rejected');
      const localPluginMcpView = await deps.resolveInvocationPluginMcpView?.();
      // Durable compatibility permits a newly captured turn after rebuild; this frozen turn still needs its live generation.
      const currentImplementation = service.implementationSnapshot?.();
      const frozenImplementation = frozenExecutionBinding.implementation;
      if (
        frozenImplementation &&
        ((currentImplementation?.key ?? frozenImplementation.key) !== frozenImplementation.key ||
          (currentImplementation?.generation ?? agentServiceGeneration(service)) !== frozenImplementation.generation)
      )
        throw new Error('execution_boundary_changed_before_provider_entry:implementation');
      const exposureProject = pluginMcpExposureProject(
        threadProjectPath,
        frozenExecutionBinding.workspace.usesDefaultWorkspace && catConfig?.carrier === 'app_server'
          ? undefined
          : workingDirectory,
      );
      if (injectSystemPrompt && !nativeAuthContinuation) _staticIdentityDigest.delete(identityKey);
      const serviceIter = bindWindowsProviderHostScope(
        () =>
          bindInvocationPluginMcpView(
            () =>
              (usesProviderContinuityPreflight && service.invokeWithContinuityPreflight
                ? service.invokeWithContinuityPreflight(continuityPreflight, options)
                : service.invoke(effectivePrompt, options))[Symbol.asyncIterator](),
            localPluginMcpView,
            params.ownerAuthProvenance === 'strict' && exposureProject
              ? { kind: 'member', projectRoot: exposureProject, memberCatId: catId }
              : undefined,
          ),
        windowsHostScope,
      );
      activeServiceIterator = serviceIter;
      unclosedServiceIterators.add(serviceIter);
      for (;;) {
        let iterResult: IteratorResult<AgentMessage>;
        try {
          iterResult = await (service.cancellationMode === 'drain'
            ? serviceIter.next()
            : abortableNext(serviceIter, signal));
        } catch (error) {
          if (!sourceRefreshRequired) throw error;
          break;
        }
        if (sourceRefreshRequired) break;
        if (pendingContinuityInfo) {
          const settledInfo = pendingContinuityInfo;
          pendingContinuityInfo = undefined;
          yield settledInfo;
        }
        if (iterResult.done) {
          activeServiceIterator = null;
          unclosedServiceIterators.delete(serviceIter);
          break;
        }
        if (iterResult.value.type === 'recall_input_update') {
          await onRecallInputUpdate?.(iterResult.value);
          continue;
        }
        let msg = await protectNativeProviderResult(iterResult.value, options);
        if (
          msg.providerTeardown === 'unconfirmed' &&
          msg.type === 'done' &&
          msg.errorCode === 'session_contract_failed' &&
          windowsHostScope &&
          !signal.aborted
        ) {
          // A closed Worker stream cannot start another provider. Let the normal
          // finalizer verify this execution's Job before routing commits the failure.
          await closeActiveServiceIterator();
          if (unclosedServiceIterators.size === 0) msg = { ...msg, providerTeardown: undefined };
        }
        if (msg.providerTeardown === 'unconfirmed') {
          providerTeardownUnconfirmed = true;
          await closeActiveServiceIterator();
          yield unconfirmedTeardownMessage();
          return;
        }
        if (msg.nativeGoalObservation) {
          if (!threadStore || !deps.sessionChainStore) continue;
          const projected = await projectNativeGoalMessage({
            threadStore,
            sessionChainStore: deps.sessionChainStore,
            threadId,
            userId,
            catId,
            message: msg,
          });
          if (!projected) continue;
          msg = projected;
        }
        if (currentRequestGenerationCommit || submittedLifecycle) {
          const observed = await observeCurrentRequestGeneration(msg);
          if (
            observed &&
            submittedLifecycle &&
            !submittedLifecycle.needsTransportAck &&
            (!requestGenerationRecorder ||
              submittedLifecycle.generationId === currentRequestGenerationCommit?.requestGenerationId)
          ) {
            confirmedLifecycleFragments = submittedLifecycle.fragments;
          }
        }
        if (awaitingKimiPromptExposure && isUserVisibleSessionOutput(msg)) {
          await exposeCurrentPromptMessages();
          await acknowledgeProjectedSeenCursor?.();
          awaitingKimiPromptExposure = false;
        }
        if (suppressedNativeAuthError && msg.type === 'done') break;
        if (
          retryPolicy?.allowNativeAuthContinuation &&
          usesProviderContinuityPreflight &&
          !nativeAuthContinuation &&
          !requiresImportedHistory &&
          attempt + 1 < maxAttempts &&
          attemptHasContentOutput &&
          !signal?.aborted &&
          requestGenerationRecorder &&
          currentRequestGenerationCommit &&
          isConfirmedNativeAuthFailure(msg)
        ) {
          // Persist the failed generation before any continuation is admitted. This write is not best-effort.
          await requestGenerationRecorder.recordTerminal(currentRequestGenerationCommit, 'error', 'auth_failed');
          currentRequestGenerationSettled = true;
          suppressedNativeAuthError = msg;
          continue;
        }
        // F117 KD-22: only member output restarts the timeout; signals, status and diagnostics
        // never do (F149, F198 Phase C), so a member cannot keep itself alive without working.
        memberTimeout?.observe(msg);
        if (msg.contextCompaction) {
          // F117 K2: in-process hooks are authenticated by construction and registered by the
          // carrier itself; only a project hook depends on callback auth and the workspace files.
          const hookAuthenticationReady =
            claudeCompactionHooks !== undefined ||
            (typeof deps.hookAuthenticationReady === 'function'
              ? deps.hookAuthenticationReady()
              : (deps.hookAuthenticationReady ?? false));
          // In-process hooks prove their own carrier registration. Project hooks
          // require the plan actually passed to this invocation's launch.
          const hookCarrierReady = claudeCompactionHooks !== undefined || compactionLaunchPlan?.ready === true;
          // Ask the state machine with no attestation first. Only its specific
          // "attestation unavailable" edge authorizes the session read below;
          // auth/carrier/capability failures stop before sequence state.
          let support = contextCapability
            ? resolveAuthoritativeCompactionSupport({
                capability: contextCapability,
                eventSource: msg.contextCompaction.eventSource,
                hookAuthenticationReady,
                hookCarrierReady,
                hookInvocationAttested: false,
              })
            : { status: 'unsupported' as const, reason: 'typed_event_unroutable' as const };
          let activeClaudeRecord: Awaited<ReturnType<ISessionChainStore['getActive']>> = null;
          let claudeObservationKey: string | undefined;
          if (
            support.status === 'unsupported' &&
            support.reason === 'hook_invocation_attestation_unavailable' &&
            !('event' in msg.contextCompaction)
          ) {
            if (!deps.sessionChainStore) throw new Error('authoritative_compaction_owner_unavailable');
            activeClaudeRecord = await deps.sessionChainStore.getActive(catId as CatId, threadId, userId);
            const sequence = activeClaudeRecord
              ? authenticatedCompactionSequenceForInvocation(activeClaudeRecord, invocationId)
              : null;
            claudeObservationKey =
              activeClaudeRecord && sequence !== null ? `${activeClaudeRecord.id}:${sequence}` : undefined;
            support = resolveAuthoritativeCompactionSupport({
              capability: contextCapability!,
              eventSource: msg.contextCompaction.eventSource,
              hookAuthenticationReady,
              hookCarrierReady,
              hookInvocationAttested:
                claudeObservationKey !== undefined && claudeObservationKey !== consumedClaudeCompactionObservation,
            });
          }
          if (support.status === 'unsupported') {
            throw new Error(`authoritative_compaction_unsupported:${support.reason}`);
          }
          if (!deps.contextEpochOwner) throw new Error('authoritative_compaction_owner_unavailable');
          // F296 B4b: the app-server carries the event identity on the wire, so
          // it supplies the minted event directly. Claude has no such identity
          // and must still derive one from its session record.
          let compactionEvent: AuthoritativeCompactionEvent;
          if ('event' in msg.contextCompaction) {
            compactionEvent = msg.contextCompaction.event;
          } else {
            if (!activeClaudeRecord || !claudeObservationKey) {
              throw new Error('authoritative_compaction_scope_unavailable');
            }
            compactionEvent = authoritativeCompactionEventFromSession(
              activeClaudeRecord,
              msg.contextCompaction.eventSource,
            );
            consumedClaudeCompactionObservation = claudeObservationKey;
          }
          await deps.contextEpochOwner.observeCompaction({
            userId,
            catId,
            threadId,
            event: compactionEvent,
          });
        }
        if (shouldTrackGeminiResumeFailures && options.sessionId && msg.type === 'error') {
          const failureKind = classifyResumeFailure(msg.error);
          if (failureKind) {
            resumeFailureCounts[failureKind] = (resumeFailureCounts[failureKind] ?? 0) + 1;
          }
        }

        if (
          allowSessionRetry &&
          msg.type === 'error' &&
          (isMissingClaudeSessionError(msg.error) ||
            isSessionNotFoundDiagnostic(msg.metadata) ||
            (((msg.errorCode !== undefined && msg.errorCode === retryPolicy?.nativeResumeMismatchCode) ||
              (restoresRegisteredIdentityHistory && msg.errorCode === 'resume_requires_history')) &&
              !attemptHasContentOutput &&
              deps.sessionChainStore &&
              deps.sessionSealer &&
              (params.contextPromptFactory || params.rebuildPromptAfterSessionSeal)))
        ) {
          suppressedMissingSessionError = msg;
          continue;
        }
        if (
          allowSessionRetry &&
          !attemptHasContentOutput &&
          msg.type === 'error' &&
          isPromptTokenLimitExceededError(msg.error)
        ) {
          suppressedPromptLimitError = msg;
          continue;
        }
        if (
          allowSessionRetry &&
          !attemptHasContentOutput &&
          msg.type === 'error' &&
          isContextWindowOverflowError(msg.error)
        ) {
          suppressedContextOverflowError = msg;
          continue;
        }
        if (
          allowTransientRetry &&
          !attemptHasContentOutput &&
          msg.type === 'error' &&
          (retryPolicy?.canRetryStartupFailure?.(msg) ??
            (isTransientCliExitCode1(msg.error) || isTransientAcpPromptFailure(msg.error)))
        ) {
          suppressedTransientCliError = msg;
          continue;
        }
        // #774 self-heal: a resumed session whose CLI never produced its first event (startup
        // watchdog) → likely stale/unreachable session. Suppress and retry without session.
        // F117 KD-22: silence after the member started is not retried — its output timeout stops
        // the member as an ordinary, resendable failure.
        // Uses attemptHasSubstantiveOutput (not attemptHasContentOutput) because
        // timeout_diagnostics (system_info) must NOT block the retry path.
        if (
          allowSessionRetry &&
          options.sessionId &&
          !attemptHasSubstantiveOutput &&
          msg.type === 'error' &&
          isCliStartupTimeoutError(msg.error)
        ) {
          suppressedTimeoutError = msg;
          continue;
        }
        // F215 AC-C1/C2: Suppress malformed tool-call error + preceding system_info signal
        // → seal session + fresh-context retry (sessionId=undefined).
        // Applies on all attempts (even without session) so a retried invocation that still
        // produces malformed output also enters the fallback chain.
        //
        // BLOCKING 2 fix: malformed_toolcall_detected is emitted BEFORE the error, so we
        // must suppress it unconditionally (not gated on suppressedMalformedError being set).
        if (
          msg.type === 'system_info' &&
          (() => {
            try {
              return JSON.parse(msg.content ?? '{}').type === 'malformed_toolcall_detected';
            } catch {
              return false;
            }
          })()
        ) {
          // Internal detection signal — always suppress; never reaches user.
          continue;
        }
        // P1 7th fix: only suppress malformed error (and retry) when NO content was emitted yet.
        // Other self-heal paths (prompt limit, context overflow) all guard on !attemptHasContentOutput.
        // Without this guard, a multi-step run that used a tool then ended with a malformed turn
        // would re-run the original prompt from scratch — duplicating tool actions.
        if (!isScopedMember && exactResumeId && msg.type === 'error' && isMalformedToolCallError(msg.error)) {
          for await (const out of streamProcessedOutputs({
            ...msg,
            error: 'malformed_toolcall: 原会话本轮工具调用未完成，原会话仍保留；请重试。',
          }))
            yield out;
          continue;
        }
        if (
          !isScopedMember &&
          !nativeAuthContinuation &&
          msg.type === 'error' &&
          isMalformedToolCallError(msg.error) &&
          !attemptHasContentOutput
        ) {
          suppressedMalformedError = msg;
          continue;
        }
        // F215 AC-B6 UX fix: when content was already emitted, the malformed error must NOT reach
        // the user with "系统已触发恢复流程" (a lie — no retry fires when attemptHasContentOutput=true).
        // Replace the raw error with an honest partial-output text notice.
        if (!isScopedMember && msg.type === 'error' && isMalformedToolCallError(msg.error) && attemptHasContentOutput) {
          log.warn(
            { catId, error: msg.error },
            '[F215] Malformed after content output — replacing misleading error with partial-output notice',
          );
          const notice: AgentMessage = {
            type: 'text',
            catId: catId as CatId,
            content: `\n\n🐾 手抖了——最后一步没完成。上面的内容已经送到了，可以追问或让其他猫猫接着做。`,
            timestamp: Date.now(),
          };
          for await (const out of streamProcessedOutputs(notice)) {
            yield out;
          }
          continue;
        }

        if (
          suppressedMissingSessionError ||
          suppressedPromptLimitError ||
          suppressedContextOverflowError ||
          suppressedTransientCliError ||
          suppressedTimeoutError ||
          suppressedMalformedError
        ) {
          if (msg.type === 'done') {
            // F215 AC-C1: Seal malformed session before fresh retry.
            if (suppressedMalformedError && deps.sessionSealer && deps.sessionChainStore) {
              try {
                const activeRec = await deps.sessionChainStore.getActive(catId as CatId, threadId, userId);
                if (activeRec) {
                  const sealResult = await deps.sessionSealer.requestSeal({
                    sessionId: activeRec.id,
                    reason: 'malformed_toolcall',
                  });
                  if (sealResult.accepted) {
                    sessionManager.delete(userId, catId, threadId).catch(() => {});
                    deps.sessionSealer.finalize({ sessionId: activeRec.id }).catch(() => {});
                    log.info(
                      { catId, threadId, invocationId, sessionId: activeRec.id },
                      '[F215] Sealed malformed session for fresh-context retry',
                    );
                  }
                }
              } catch {
                /* best-effort seal */
              }
            }
            shouldRetryWithoutSession = Boolean(
              suppressedMissingSessionError ||
                suppressedPromptLimitError ||
                suppressedContextOverflowError ||
                suppressedTimeoutError ||
                suppressedMalformedError,
            );
            shouldRetryOnTransientCliExit = Boolean(suppressedTransientCliError);
            break;
          }

          if (suppressedMissingSessionError) {
            for await (const out of streamProcessedOutputs(suppressedMissingSessionError)) {
              yield out;
            }
            suppressedMissingSessionError = undefined;
          }
          if (suppressedPromptLimitError) {
            for await (const out of streamProcessedOutputs(suppressedPromptLimitError)) {
              yield out;
            }
            suppressedPromptLimitError = undefined;
          }
          if (suppressedContextOverflowError) {
            for await (const out of streamProcessedOutputs(suppressedContextOverflowError)) {
              yield out;
            }
            suppressedContextOverflowError = undefined;
          }
          if (suppressedTransientCliError) {
            for await (const out of streamProcessedOutputs(suppressedTransientCliError)) {
              yield out;
            }
            suppressedTransientCliError = undefined;
          }
          if (suppressedTimeoutError) {
            for await (const out of streamProcessedOutputs(suppressedTimeoutError)) {
              yield out;
            }
            suppressedTimeoutError = undefined;
          }
          // F215: Clear malformed error — will be re-evaluated on retry.
          if (suppressedMalformedError) {
            suppressedMalformedError = undefined;
          }
        }

        const ackPresentation =
          submittedPresentation?.delivery === presentationDelivery ? submittedPresentation : undefined;
        if (ackPresentation?.confirmation && !ackPresentation.drained) {
          ackPresentation.drained = true;
          for (const receipt of await ackPresentation.confirmation) {
            for await (const out of streamProcessedOutputs(receipt)) yield out;
          }
        }
        if (isSubstantiveProviderOutput(msg)) {
          // Substantive output means the provider accepted a generation, so one
          // must exist. If it does not, the fence was bypassed — fail rather
          // than let output flow with no reserved generation behind it.
          if (requestGenerationRecorder && !currentRequestGenerationCommit) {
            throw new Error('request_generation_commit_unavailable');
          }
          if (!presentationDelivery) throw new Error('presentation_delivery_attempt_unavailable');
          // F296 B4 (Sol review): the cold is consumed here — after the provider
          // accepted the generation — not at resolve time. Failure and release
          // paths must leave it unconsumed so the next projection is cold again.
          if (!ackPresentation) {
            await confirmPresentationColdConsumed();
            const confirmed = await presentationDelivery.confirm();
            for (const receipt of confirmed) {
              for await (const out of streamProcessedOutputs(receipt)) yield out;
            }
          }
        }

        // F149: Map provider_signal / liveness_signal → system_info for frontend delivery
        const deliveryMsg =
          msg.type === 'provider_signal' || msg.type === 'liveness_signal'
            ? { ...msg, type: 'system_info' as const }
            : msg;
        const providerCancelled = msg.errorCode === 'INVOCATION_CANCELLED';
        // Adapter-owned cancellation still needs its source's teardown verdict.
        if (msg.type === 'error' && signal.aborted && service.cancellationMode === 'drain') continue;
        if (msg.type === 'error')
          await terminateCurrentRequestGeneration(
            providerCancelled ? 'cancelled' : 'error',
            msg.errorCode ?? 'provider_error',
          );
        if (msg.type === 'done') {
          if (service.cancellationMode === 'drain') await closeActiveServiceIterator();
          await terminateCurrentRequestGeneration(
            providerCancelled
              ? 'cancelled'
              : hadError || msg.errorCode !== undefined
                ? 'error'
                : signal?.aborted
                  ? 'cancelled'
                  : 'accepted',
            msg.errorCode,
          );
        }
        for await (const out of streamProcessedOutputs(deliveryMsg)) {
          yield out;
        }
        if (
          msg.type !== 'error' &&
          msg.type !== 'done' &&
          msg.type !== 'session_init' &&
          msg.type !== 'provider_signal' &&
          msg.type !== 'liveness_signal' &&
          msg.type !== 'status'
        ) {
          // F215 hotfix: attemptHasContentOutput must only be set by replay-sensitive types
          // (text / tool_use / tool_result). system_info (rate_limit_event / agent_loop /
          // timeout_diagnostics) and other metadata MUST NOT prevent malformed recovery —
          // they carry no model output that would be duplicated on retry.
          // Bug: system_info from rate_limit_event precedes malformed turn → sets
          // attemptHasContentOutput=true → malformed suppress guard !attemptHasContentOutput
          // fails → seal/fresh-retry/46接力 all skipped → bare malformed error leaks to user.
          if (isUserVisibleSessionOutput(msg)) {
            attemptHasContentOutput = true;
          }
          // Substantive = real model output, excludes system_info (e.g. timeout_diagnostics).
          if (msg.type !== 'system_info') {
            attemptHasSubstantiveOutput = true;
          }
          // F118 AC-C6: Reset consecutive restore failure counter on successful content
          if (deps.sessionChainStore && !didResetRestoreFailures) {
            didResetRestoreFailures = true; // only reset once per invocation
            try {
              const activeRec = await deps.sessionChainStore.getActive(catId as CatId, threadId, userId);
              if (activeRec && (activeRec.consecutiveRestoreFailures ?? 0) > 0) {
                await deps.sessionChainStore.update(activeRec.id, {
                  consecutiveRestoreFailures: 0,
                  updatedAt: Date.now(),
                });
              }
            } catch {
              /* best-effort reset */
            }
          }
        }
      }
      if (activeServiceIterator === serviceIter) await closeActiveServiceIterator();

      if (sourceRefreshRequired) {
        sourceRefreshRequired = false;
        await terminateCurrentRequestGeneration('replaced', 'source_changed_before_provider');
        await presentationDelivery?.release('source_changed_before_provider');
        // Both projections belong to the same entity revision. Re-resolve before
        // rebuilding so a retired entity cannot retain a previously resolved
        // private-person handle. This rejected attempt made no provider request.
        entityNudgePromptPresentation = undefined;
        preserveUnsentOpening = true;
        await resolveInvocationMemoryCues();
        resolveEntityNudgePresentation();
        if (!usesProviderContinuityPreflight) await prepareCurrentPresentationDelivery();
        preserveUnsentOpening = usesProviderContinuityPreflight;
        attempt -= 1;
        continue;
      }

      if (suppressedNativeAuthError) {
        signal?.throwIfAborted();
        const record = await deps.sessionChainStore?.getActive(catId, threadId, userId);
        const binding = record?.nativeSessionBinding;
        if (
          !record ||
          record.status !== 'active' ||
          !binding ||
          !currentRequestGenerationCommit ||
          record.id !== currentRequestGenerationCommit.sessionId ||
          record.cliSessionId !== binding.cliSessionId ||
          binding.cliSessionId !== suppressedNativeAuthError.metadata?.sessionId
        ) {
          for await (const out of streamProcessedOutputs(suppressedNativeAuthError)) yield out;
          for await (const out of streamProcessedOutputs({ ...suppressedNativeAuthError, type: 'done' })) yield out;
          break;
        }
        nativeAuthContinuation = { binding, sourceGenerationId: currentRequestGenerationCommit.requestGenerationId };
        await presentationDelivery?.release('native_auth_continuation');
        presentationDelivery = undefined;
        sessionId = binding.cliSessionId;
        baseOptions.nativeSessionBinding = binding;
        baseOptions.requireExactResume = true;
        delete baseOptions.contentBlocks;
        // No fallback is allowed after this strictly bound continuation.
        allowSessionRetry = false;
        allowTransientRetry = false;
        nextRequestGenerationReason = 'provider_continuation';
        const notice: AgentMessage = {
          type: 'system_info',
          catId,
          timestamp: Date.now(),
          semanticEvent: {
            v: 1,
            id: `${invocationId}:native-auth-continuation`,
            kind: 'warning',
            occurredAt: Date.now(),
            provenance: { provider: 'google', carrier: 'native', nativeType: 'auth_continuation' },
            category: 'warning',
            severity: 'warning',
            message: '认证中断；已保留失败与工具结果，正在原会话中尝试继续一次。',
          },
          content: JSON.stringify({
            type: 'native_auth_continuation',
            reason: 'auth_failed',
            previousRequestGenerationId: nativeAuthContinuation.sourceGenerationId,
            message: '认证中断；已保留失败与工具结果，正在原会话中尝试继续一次。',
          }),
        };
        for await (const out of streamProcessedOutputs(notice)) yield out;
        continue;
      }

      if (shouldRetryWithoutSession && !exactResumeId && attempt + 1 < maxAttempts) {
        await presentationDelivery?.release('provider_generation_replaced');
        const nativeBindingChanged =
          suppressedMissingSessionError?.errorCode === 'AGY_NATIVE_RESUME_MISMATCH' ||
          suppressedMissingSessionError?.errorCode === 'resume_requires_history';
        const currentRetryFreshReason: 'resume_rejected' | 'resume_failed' = nativeBindingChanged
          ? 'resume_rejected'
          : 'resume_failed';
        retryFreshReason = currentRetryFreshReason;
        const retryReason = nativeBindingChanged
          ? 'native_binding_changed'
          : suppressedPromptLimitError
            ? 'prompt_token_limit'
            : suppressedContextOverflowError
              ? 'context_window_overflow'
              : suppressedTimeoutError
                ? 'cli_timeout'
                : suppressedMalformedError
                  ? 'malformed_toolcall'
                  : 'missing_session';
        nextRequestGenerationReason = retryReason;
        log.info(
          {
            catId,
            threadId,
            invocationId,
            reason: retryReason,
            retryReason,
            attempt: attempt + 1,
            retryAttempt: attempt + 2,
            elapsedMs: Date.now() - attemptStartedAt,
            hadSessionId: Boolean(options.sessionId),
          },
          'cat retrying invoke (session self-heal)',
        );
        if (nativeBindingChanged) {
          // The Native adapter refuses this binding before spawning. Commit the
          // history boundary before rebuilding or submitting any replacement.
          const store = deps.sessionChainStore;
          const prior = await store?.getActive(catId, threadId, userId);
          if (!store || !prior || prior.cliSessionId !== sessionId || !deps.sessionSealer) {
            throw new Error('native_resume_boundary_source_unavailable');
          }
          const seal = await deps.sessionSealer.requestSeal({ sessionId: prior.id, reason: retryReason });
          if (!seal.accepted) throw new Error('native_resume_boundary_seal_rejected');
          const finalized = await deps.sessionSealer.finalize({ sessionId: prior.id });
          if (!finalized.sealed) throw new Error('native_resume_boundary_finalize_failed');
          replayNativeReplacementHistory = suppressedMissingSessionError?.errorCode === 'resume_requires_history';
          const notice: AgentMessage = {
            type: 'system_info',
            catId,
            timestamp: Date.now(),
            content: JSON.stringify({
              type: 'session_seal_requested',
              catId,
              sessionId: prior.id,
              sessionSeq: prior.seq + 1,
              reason: retryReason,
              ...(replayNativeReplacementHistory ? { identityChanged: true } : {}),
            }),
          };
          for await (const out of streamProcessedOutputs(notice)) yield out;
          delete baseOptions.nativeSessionBinding;
          // Native records the prepared request before yielding session_init.
          // Establish its replacement logical owner under the existing policy
          // custody before the next attempt can submit any user input.
          const replacement = await preflightRace(
            Promise.resolve(
              getOrCreateManagedSessionRecord(store, {
                threadId,
                catId,
                userId,
                compressionCount: invocationCapacitySnapshot?.capability.observesCompression === true ? 0 : null,
              }),
            ),
            'getOrCreateActiveAfterNativeBindingChange',
            signal,
          );
          activeSessionRecordForResume = replacement;
          invocationPolicyRecordId = replacement.id;
          invocationHasAuthoritativeUsage = false;
          await refreshInvocationPolicyExecution();
        }
        try {
          await sessionManager.delete(userId, catId, threadId);
        } catch {
          // Redis delete failure — best-effort only
        }
        // F118 AC-C6: Increment consecutive restore failure counter
        if (deps.sessionChainStore) {
          try {
            const activeRec = await deps.sessionChainStore.getActive(catId as CatId, threadId, userId);
            if (activeRec) {
              await deps.sessionChainStore.update(activeRec.id, {
                consecutiveRestoreFailures: (activeRec.consecutiveRestoreFailures ?? 0) + 1,
                updatedAt: Date.now(),
              });
            }
          } catch {
            /* best-effort counter update */
          }
        }
        sessionId = undefined;
        // F118 P2-fix: Clear stale cliSessionId so retry diagnostics don't mis-attribute
        delete baseOptions.cliSessionId;
        // F-BLOAT P1: self-heal drops session → retry is now a fresh session.
        // Must re-inject systemPrompt since baseOptions may have omitted it
        // when the original attempt was a resume (injectSystemPrompt=false).
        //
        // F296 B4 (kimi review P2): carriers with a target continuity handshake
        // rebuild the prompt below with injectSystemPrompt=true, so the identity
        // is already inside the bytes. Putting it in baseOptions as well makes
        // the provider prepend it a second time. This predates B4 — it already
        // affected codex/exec_json — but B4 widens it to app_server, so fix it
        // here rather than leave a known double-injection behind a new carrier.
        if (params.systemPrompt && !baseOptions.systemPrompt && !hasTargetContinuityHandshake) {
          baseOptions.systemPrompt = params.systemPrompt;
        }
        if (nativeBindingChanged && !hasTargetContinuityHandshake) {
          // Non-handshake embedders must also supply the sealed history, never
          // replay only the latest user message into an empty conversation.
          if (!params.rebuildPromptAfterSessionSeal) throw new Error('native_resume_cold_rebuild_unavailable');
          prompt = await params.rebuildPromptAfterSessionSeal();
        }
        if (hasTargetContinuityHandshake) {
          // The identity belongs to exactly one channel. The rebuild below owns
          // it, so make sure no earlier attempt left it on the options channel.
          delete baseOptions.systemPrompt;
          if (!params.contextPromptFactory && !params.rebuildPromptAfterSessionSeal) {
            throw new Error('context_continuity_cold_rebuild_unavailable');
          }
          if (params.rebuildPromptAfterSessionSeal) {
            prompt = await params.rebuildPromptAfterSessionSeal();
          }
          await resolveInvocationMemoryCues();
          resolveEntityNudgePresentation();
          injectSystemPrompt = true;
          contextContinuityHandshake = contextCapability
            ? resolveContextContinuity({
                capability: contextCapability,
                invocationId,
                freshReason: currentRetryFreshReason,
                invocationOrigin: params.invocationOrigin ?? 'unknown',
                routeTopology: params.routeTopology ?? 'independent',
                // F296 B4 (kimi review): without this the retry silently
                // downgraded a preflight carrier to carrier_unsupported, while
                // `usesProviderContinuityPreflight` (computed once) still routed
                // through the preflight seam — an inconsistent pair.
                providerPreflightAvailable,
              })
            : undefined;
          // F296 B4 (kimi review P2-3): a preflight carrier must NOT build a
          // generation here. The next attempt's `settle` rebuilds everything
          // from the provider verdict, so doing it eagerly would advance the
          // epoch twice for one retry, leave an ownerless reservation behind,
          // and double-count every projection metric.
          if (!usesProviderContinuityPreflight) {
            await resolveContextEpoch();
            await applyContextPromptFactory();
            await collectLifecycleForGeneration();
          }
        }
        if (!usesProviderContinuityPreflight) await prepareCurrentPresentationDelivery();
        allowSessionRetry = false;
        continue;
      }
      if (shouldRetryOnTransientCliExit && attempt + 1 < maxAttempts) {
        await presentationDelivery?.release('provider_transient_retry');
        nextRequestGenerationReason = 'transient_cli_exit';
        log.info(
          {
            catId,
            threadId,
            invocationId,
            reason: 'transient_cli_exit',
            retryReason: 'transient_cli_exit',
            attempt: attempt + 1,
            retryAttempt: attempt + 2,
            elapsedMs: Date.now() - attemptStartedAt,
            hadSessionId: Boolean(options.sessionId),
          },
          'cat retrying invoke (transient CLI exit)',
        );
        allowTransientRetry = false;
        if (!usesProviderContinuityPreflight) await prepareCurrentPresentationDelivery();
        continue;
      }

      if (suppressedMissingSessionError) {
        for await (const out of streamProcessedOutputs(suppressedMissingSessionError)) {
          yield out;
        }
      }
      if (suppressedPromptLimitError) {
        for await (const out of streamProcessedOutputs(suppressedPromptLimitError)) {
          yield out;
        }
      }
      if (suppressedContextOverflowError) {
        for await (const out of streamProcessedOutputs(suppressedContextOverflowError)) {
          yield out;
        }
      }
      if (suppressedTransientCliError) {
        for await (const out of streamProcessedOutputs(suppressedTransientCliError)) {
          yield out;
        }
      }
      // F215 AC-C3/AC-D1: All retries exhausted with malformed result.
      // BLOCKING 1 fix: emit the relay card as a `text` message (user-visible) THEN emit
      // the `system_info` signal so route-serial can detect and push opus-4.6 to worklist.
      // This keeps the user-visible card decoupled from the routing signal.
      if (suppressedMalformedError) {
        log.warn(
          { catId, threadId, invocationId },
          '[F215] Malformed tool-call recovery exhausted — emitting 46接力 card (AC-C3)',
        );
        // 1. User-visible relay card (text type — front-end renders naturally)
        // BLOCKING 4 fix: removed "请重新发送请求" — relay is automatic.
        // P2 fix: neutral wording — don't promise relay success before route-serial verifies availability.
        const cardText = [
          '🙀 **Opus 4.8 炸毛了** —— 他这次手抖，工具调用格式写歪了，系统读不出来。',
          '放心，**不是猫咖的问题**，是这只猫在长对话里偶尔会犯的毛病；系统已触发自动恢复，将尝试切换到备用上下文重试（如可用）。',
          '',
          '`[展开技术细节 ▾]` 发生了什么：claude-opus-4-8 在长对话后段，偶尔把"工具调用"写成 AI 内部旧格式，Claude Code 识别不了 | 根因：Anthropic 模型的已知问题（#49747），与猫咖无关 | 猫咖怎么兜底：自动检测异常 → 隔离问题对话 → 触发备用恢复路径（如 Opus 4.6 可用则接力）',
        ].join('\n');
        for await (const out of streamProcessedOutputs({
          type: 'text' as const,
          catId,
          content: cardText,
          timestamp: Date.now(),
        })) {
          yield out;
        }
        // 2. Internal routing signal — route-serial consumes this to push opus-4.6 to worklist.
        // route-helpers.ts USER_FACING_SYSTEM_INFO_TYPES includes this type so route-serial
        // won't append a silent_completion after seeing it.
        for await (const out of streamProcessedOutputs({
          type: 'system_info' as const,
          catId,
          content: JSON.stringify({
            type: 'malformed_toolcall_relay_46',
            invocationId,
          }),
          timestamp: Date.now(),
        })) {
          yield out;
        }
        // AC-D1: Explicit final error (not silent empty return)
        for await (const out of streamProcessedOutputs({
          type: 'error' as const,
          catId,
          error: 'malformed_toolcall: Opus 4.8 炸毛，fresh-context 重试仍失败。系统将用 Opus 4.6 接班（AC-D1）',
          timestamp: Date.now(),
        })) {
          yield out;
        }
        // P1 #2 fix: synthesize terminal done — provider's done was consumed by the suppression
        // path (continue). Without this, route-serial's doneMsg stays null and direct
        // invokeSingleCat consumers never receive the terminal done/isFinal signal.
        for await (const out of streamProcessedOutputs({
          type: 'done' as const,
          catId,
          isFinal: isLastCat,
          timestamp: Date.now(),
        })) {
          yield out;
        }
      }
      resetSubmittedPresentation();
      await presentationDelivery?.release('provider_attempt_ended_without_delivery');
      break;
    }

    if (shouldTrackGeminiResumeFailures && Object.keys(resumeFailureCounts).length > 0) {
      const total = Object.values(resumeFailureCounts).reduce((sum, count) => sum + (count ?? 0), 0);
      for (const out of await processMessage({
        type: 'system_info' as const,
        catId,
        content: JSON.stringify({
          type: 'resume_failure_stats',
          catId,
          invocationId,
          sessionId: initialResumeSessionId,
          counts: resumeFailureCounts,
          total,
        }),
        timestamp: Date.now(),
      })) {
        await maybePersistTaskProgress(out);
        yield out;
      }
    }
    // Natural iterator exhaustion is not itself a successful child terminal.
    // Only the typed provider `done` boundary above can establish success; an
    // iterator that vanishes after partial output is an interrupted execution.
    turnExecutionCompletedSuccessfully =
      turnExecutionCompletedSuccessfully &&
      !hadError &&
      turnExecutionFailureReason === undefined &&
      signal?.aborted !== true;
    if (
      turnExecutionCompletedSuccessfully &&
      injectSystemPrompt &&
      !nativeAuthContinuation &&
      appliedIdentityCoordinate
    )
      _staticIdentityDigest.set(identityKey, { coordinate: appliedIdentityCoordinate, digest: staticIdentityDigest });
    if (
      !turnExecutionCompletedSuccessfully &&
      !hadError &&
      turnExecutionFailureReason === undefined &&
      signal?.aborted !== true
    ) {
      if (await deps.isRuntimeShuttingDown?.()) {
        // F337: a provider the runtime's stop took down may just close its stream. End the turn the way
        // its own failure would, so the reply and the caller's receipt say why (the same pipeline decides).
        for await (const out of streamProcessedOutputs({
          type: 'error' as const,
          catId,
          error: 'provider 在 runtime 停服时退出了',
          timestamp: Date.now(),
        })) {
          yield out;
        }
        for await (const out of streamProcessedOutputs({
          type: 'done' as const,
          catId,
          isFinal: isLastCat,
          timestamp: Date.now(),
        })) {
          yield out;
        }
      } else {
        turnExecutionInterruptionReason = 'provider_ended_without_terminal_done';
      }
    }
    didComplete = true; // F118 AC-C5: Normal completion reached
  } catch (err) {
    if (service.cancellationMode === 'drain' && unclosedServiceIterators.size > 0) providerTeardownUnconfirmed = true;
    // Preserve the execution failure; the owner records any additional teardown failure.
    await closeActiveServiceIterator().catch(() => {});
    if (providerTeardownUnconfirmed) {
      await terminateCurrentRequestGeneration('unknown', 'provider_teardown_unconfirmed');
      yield unconfirmedTeardownMessage();
      return;
    }
    // F117 KD-22: a member stopped by its output timeout failed; any other stop cancelled it.
    await terminateCurrentRequestGeneration(
      signal.aborted && signal.reason !== MEMBER_TIMEOUT_REASON ? 'cancelled' : 'error',
      err instanceof Error ? err.message : String(err),
    );
    // F152: Record error on invocation span + OTel log
    invocationSpan.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
    emitOtelLog('ERROR', 'invocation_error', { [AGENT_ID]: catId, [STATUS]: 'error' }, invocationSpan);

    // === CAT_ERROR 审计 (fire-and-forget, 缅因猫 review P2-3) ===
    const durationMs = Date.now() - startTime;
    auditLog
      .append({
        type: AuditEventTypes.CAT_ERROR,
        threadId,
        data: {
          catId,
          userId,
          invocationId,
          durationMs,
          error: err instanceof Error ? err.message : String(err),
        },
      })
      .catch((auditErr) => {
        log.warn({ threadId, invocationId, err: auditErr }, 'CAT_ERROR audit write failed');
      });

    hadError = true;
    turnExecutionFailureReason ??= 'invocation_exception';
    // F337: an exception once the runtime's stop began (or after a cut seen earlier) is that cut; the
    // reply and the receipt carry it. A user stop or timeout stays what it is.
    const cut = signal.aborted ? undefined : await cutAtStop();
    didWriteAudit = true; // F118 AC-C5: Catch block wrote audit, don't double-write in finally
    if (err instanceof SessionRolloverCommitError) {
      for (const lifecycleMessage of err.lifecycleMessages) {
        yield lifecycleMessage;
      }
    }
    yield {
      type: 'error' as const,
      catId,
      error: `${err instanceof Error ? err.message : String(err)}${cut ? (hostCutRepeat ? cut.repeatNote : cut.note) : ''}`,
      timestamp: Date.now(),
    };
    await finalizeTaskProgress();
    const sc = invocationSpan.spanContext();
    const parentSid = params.routeSpan?.spanContext().spanId;
    yield {
      type: 'done' as const,
      catId,
      isFinal: isLastCat,
      timestamp: Date.now(),
      ...(cut ? { errorCode: hostCutRepeat ? cut.repeatErrorCode : cut.errorCode } : {}),
      tracing: { traceId: sc.traceId, spanId: sc.spanId, ...(parentSid ? { parentSpanId: parentSid } : {}) },
    };
  } finally {
    memberTimeout?.close();
    // F117 KD-22: a member stopped by its output timeout failed; any other stop cancelled it.
    const timedOut = callerSignal?.aborted === true && callerSignal.reason === MEMBER_TIMEOUT_REASON;
    let teardownFailure: unknown;
    await closeActiveServiceIterator().catch((error: unknown) => {
      teardownFailure = error;
    });
    if (invocationMcpCredentialFile) releaseInvocationCredentialFile(invocationMcpCredentialFile);
    await terminateCurrentRequestGeneration(
      providerTeardownUnconfirmed
        ? 'unknown'
        : turnExecutionCompletedSuccessfully
          ? 'accepted'
          : (callerSignal?.aborted || hadProviderCancellation) && !timedOut
            ? 'cancelled'
            : timedOut || hadError || turnExecutionFailureReason !== undefined
              ? 'error'
              : 'unknown',
      timedOut ? MEMBER_TIMEOUT_REASON : (turnExecutionFailureReason ?? turnExecutionInterruptionReason),
    );
    resetSubmittedPresentation();
    await presentationDelivery?.release('invocation_finalized_without_delivery');
    if (providerTeardownUnconfirmed) void settleLateAcpCarrier();
    if (deps.turnExecutionStore && ownsTurnExecution && (!providerTeardownUnconfirmed || windowsHostScope)) {
      let terminal: TurnExecutionTerminalInput;
      if (turnExecutionCompletedSuccessfully) {
        terminal = { status: 'succeeded', endedAt: Date.now() };
      } else if (timedOut) {
        terminal = { status: 'failed', endedAt: Date.now(), terminalReason: MEMBER_TIMEOUT_REASON };
      } else if (callerSignal?.aborted || hadProviderCancellation) {
        terminal = { status: 'canceled', endedAt: Date.now(), terminalReason: 'user_cancel' };
      } else {
        // F337: the stream and exception paths already said why; this covers a consumer that stopped
        // reading after the runtime's stop began, which has no reply left to carry it.
        if (turnExecutionFailureReason === undefined && !hadError && hostCut === undefined) await cutAtStop();
        terminal =
          turnExecutionFailureReason !== undefined || hadError
            ? {
                status: 'failed',
                endedAt: Date.now(),
                terminalReason: turnExecutionFailureReason ?? 'provider_execution_failed',
              }
            : {
                status: 'interrupted',
                endedAt: Date.now(),
                terminalReason: turnExecutionInterruptionReason ?? 'generator_returned_without_completion',
              };
      }
      const scope = windowsHostScope;
      const canConfirmWindowsExit = !providerTeardownUnconfirmed && unclosedServiceIterators.size === 0;
      reportUnconfirmedWindowsExit = scope !== undefined && !providerTeardownUnconfirmed;
      if (scope) providerTeardownUnconfirmed = true;
      try {
        // #1838: a host exit is not a stopped tree. A provider in host jobs is torn down only once
        // every one of them is verifiably closed; otherwise the turn keeps its stop protection.
        const turnStore = deps.turnExecutionStore;
        let unconfirmedStopAt: number | undefined;
        let successWriteSubmitted = false;
        const commitTerminal = async (providerTeardownAt?: number) => {
          if (providerTeardownAt === undefined) return turnStore.transitionTerminal(invocationId, terminal);
          await turnStore.recordProviderTeardown?.(invocationId, providerTeardownAt);
          // Stop and success serialize at the durable terminal write, including a Stop
          // accepted while the proof or its terminal update is being persisted.
          const settledTerminal =
            terminal.status === 'succeeded' && unconfirmedStopAt !== undefined
              ? {
                  status: 'canceled' as const,
                  endedAt: Math.max(terminal.endedAt, unconfirmedStopAt),
                  terminalReason: 'user_cancel',
                }
              : terminal;
          if (settledTerminal.status === 'succeeded') successWriteSubmitted = true;
          return turnStore.transitionTerminal(invocationId, {
            ...settledTerminal,
            providerTeardownAt,
            ...(scope && settledTerminal.status === 'succeeded' ? { respectRecordedUserStop: true } : {}),
          });
        };
        let result: Awaited<ReturnType<typeof commitTerminal>> | undefined;
        // An unconfirmed provider status alone does not establish a turn outcome.
        const hasKnownInterruption = canConfirmWindowsExit || turnExecutionInterruptionReason !== undefined;
        if (
          !scope ||
          (terminal.status !== 'succeeded' && (terminal.status !== 'interrupted' || hasKnownInterruption))
        ) {
          result = await commitTerminal(!scope && unclosedServiceIterators.size === 0 ? terminal.endedAt : undefined);
        }
        if (scope && canConfirmWindowsExit) {
          let loggedPendingExit = false;
          let pendingVerification: (() => Promise<number | undefined>) | undefined;
          const confirmed = await waitForWindowsProviderFinalization(
            scope.execution,
            () =>
              scope.close(({ durationMs, evidence }) => {
                if (loggedPendingExit) return;
                loggedPendingExit = true;
                log.warn(
                  {
                    invocationId,
                    durationMs,
                    stopEvidence: evidence.map(({ verdict, reason, activeProcesses }) => ({
                      verdict,
                      reason: reason.split(':', 2).join(':'),
                      activeProcesses,
                    })),
                  },
                  'Windows provider exit proof pending; retrying online',
                );
              }),
            {
              isShuttingDown: deps.isRuntimeShuttingDown,
              signal: callerSignal,
              acceptUnconfirmedStop: () => {
                // A submitted success can only be arbitrated by the durable Stop record.
                if (successWriteSubmitted || terminal.status !== 'succeeded') return false;
                unconfirmedStopAt ??= Date.now();
                return true;
              },
              onPendingVerification: (pending) => {
                pendingVerification = pending;
              },
              onConfirmed: async () => {
                const verifiedAt = Date.now();
                // If persistence fails, hand the existing proof to the same Queue consumer
                // used after the deadline. Never start another Job query to repair a write.
                const persistence = commitTerminal(verifiedAt).catch((err) => {
                  log.warn({ invocationId, err }, 'Verified Windows provider stop will be settled by the Queue');
                  return undefined;
                });
                pendingVerification = async () => {
                  await persistence;
                  return verifiedAt;
                };
                result = await persistence;
              },
            },
          );
          windowsStopNeedsResponseSettlement =
            terminal.status === 'succeeded' &&
            result?.record?.status === 'canceled' &&
            result.record.providerTeardownAt !== undefined;
          providerTeardownUnconfirmed =
            !confirmed || result?.record?.providerTeardownAt === undefined || windowsStopNeedsResponseSettlement;
          if (!confirmed && terminal.status === 'succeeded' && callerSignal?.aborted) {
            terminal =
              callerSignal.reason === MEMBER_TIMEOUT_REASON
                ? { status: 'failed', endedAt: Date.now(), terminalReason: MEMBER_TIMEOUT_REASON }
                : { status: 'canceled', endedAt: Date.now(), terminalReason: 'user_cancel' };
            result = await commitTerminal();
          }
          if (providerTeardownUnconfirmed && pendingVerification) {
            pendingProviderStop = {
              invocationId,
              confirmation: pendingVerification,
              settle: async (verifiedAt) => {
                const current = await turnStore.get(invocationId);
                if (
                  !current ||
                  current.parentInvocationId !== scope.execution.executionId ||
                  current.threadId !== threadId ||
                  current.userId !== userId ||
                  current.catId !== catId
                )
                  return undefined;
                const settled = (await commitTerminal(verifiedAt)).record;
                if (!settled || settled.status === 'running' || settled.providerTeardownAt === undefined)
                  return undefined;
                scope.clearEvidence();
                await releaseStoppedProviderResources();
                return settled;
              },
            };
          }
        }
        // A restart's cut turns are owed in the store and continued by the next boot.
        if (
          hostCut?.kind === 'host_sleep' &&
          hostCut.sleptAt !== undefined &&
          result?.record?.status === 'failed' &&
          result.record.terminalReason === HOST_SLEEP_TERMINAL_REASON
        ) {
          deps.hostSleep?.scheduleContinuation({ invocationId, sleptAt: hostCut.sleptAt });
        }
        if (result?.outcome === 'not_found' || result?.record === null) {
          log.error({ invocationId, terminal }, 'Turn execution disappeared before terminal transition');
        } else if (
          deps.routingDispatchSignalObserver &&
          params.routingDispatchPreflightDecision &&
          result?.record &&
          result.record.status !== 'running' &&
          result.record.endedAt !== undefined
        ) {
          const failureClass =
            routingDispatchFailureClass ??
            classifyRoutingDispatchFailure({ terminalReason: result.record.terminalReason });
          try {
            await deps.routingDispatchSignalObserver.observeTerminal({
              ownerId: userId,
              observationId: invocationId,
              observedAt: result.record.endedAt,
              evidenceRef: `turn-execution:${invocationId}`,
              catId,
              status: result.record.status,
              ...(result.record.status === 'failed' && failureClass ? { failureClass } : {}),
              ...(result.record.status === 'failed' && routingFailureObservedAt !== undefined
                ? { failureObservedAt: routingFailureObservedAt }
                : {}),
              preflightDecision: params.routingDispatchPreflightDecision,
            });
          } catch (err) {
            // Durable lifecycle truth and delivery already committed. Routing observation
            // is advisory and must never rewrite or suppress that canonical terminal.
            log.warn({ invocationId, err }, 'F293 durable dispatch signal observation failed');
          }
        }
        // #1838: a durable terminal with confirmed teardown needs no stop proof; any other state keeps it.
        if (scope && result?.record?.status !== 'running' && result?.record?.providerTeardownAt !== undefined)
          scope.clearEvidence();
      } catch (err) {
        // A running record is deliberately left for startup reconciliation;
        // never manufacture lifecycle truth from logs or the auth registry.
        log.error({ invocationId, terminal, err }, 'Turn execution terminal transition failed');
      }
    }

    // F153 Phase J AC-J4: drain any open tool spans whose tool_result never arrived.
    toolSpanTracker.endAllOrphans('aborted');
    if (!providerTeardownUnconfirmed) await releaseStoppedProviderResources();

    // F118 AC-C5: Fallback audit for generator .return() path (#99)
    // If generator was force-returned (e.g. AbortController, client disconnect)
    // and the catch block didn't fire, write a fallback CAT_ERROR audit entry.
    if (!didWriteAudit && !hadError && !didComplete) {
      const durationMs = Date.now() - startTime;
      auditLog
        .append({
          type: AuditEventTypes.CAT_ERROR,
          threadId,
          data: {
            catId,
            userId,
            invocationId,
            durationMs,
            error: 'generator_returned_without_completion',
          },
        })
        .catch((auditErr) => {
          log.warn({ threadId, invocationId, err: auditErr }, 'Finally fallback CAT_ERROR audit write failed');
        });
    }

    await finalizeTaskProgress();

    // F152: Record invocation duration and decrement active count
    const finalDurationMs = Date.now() - startTime;
    if (!isScopedMember && originTriggerMessageId && !providerTeardownUnconfirmed) {
      deps.turnLifecycleHooks?.emitTurnEnded(
        {
          invocationId,
          ownerUserId: userId,
          catId,
          threadId,
          status:
            (callerSignal?.aborted || hadProviderCancellation) && !timedOut
              ? 'cancelled'
              : turnExecutionCompletedSuccessfully
                ? 'completed'
                : 'failed',
          userMessageRef: originTriggerMessageId,
          ...(turnExecutionCompletedSuccessfully && lifecycleAssistantMessageRef
            ? { assistantMessageRef: lifecycleAssistantMessageRef }
            : {}),
          ...(lifecycleUsage ? { usage: lifecycleUsage } : {}),
          durationMs: finalDurationMs,
        },
        confirmedLifecycleFragments,
      );
    }
    const wasAbortedWithoutError = !didWriteAudit && !hadError && !didComplete;
    const otelStatus = hadError || wasAbortedWithoutError ? 'error' : 'ok';
    const otelAttrs = { [AGENT_ID]: catId, [OPERATION_NAME]: 'invoke', [STATUS]: otelStatus };
    invocationDuration.record(finalDurationMs / 1000, otelAttrs);
    activeInvocations.add(-1, { [AGENT_ID]: catId, [OPERATION_NAME]: 'invoke' });

    // F153: Product-level instruments
    invocationCompleted.add(1, { [AGENT_ID]: catId, [STATUS]: otelStatus });
    catResponseDuration.record(finalDurationMs / 1000, { [AGENT_ID]: catId, [STATUS]: otelStatus });
    if (threadCreatedAt) {
      threadDuration.record((Date.now() - threadCreatedAt) / 1000, { [AGENT_ID]: catId, [STATUS]: otelStatus });
    }

    // F089: Mark agent pane status when invocation completes
    if (deps.agentPaneRegistry?.getByInvocation(invocationId)) {
      if (hadError || wasAbortedWithoutError) {
        deps.agentPaneRegistry.markCrashed(invocationId, null);
      } else {
        deps.agentPaneRegistry.markDone(invocationId, 0);
      }
    }
    // F198 Phase C P1-1: mark bg carrier done (always, on any terminal state)
    deps.agentPaneRegistry?.markBgCarrierDone(invocationId);

    // F152: End invocation span + emit completion/error log through OTel
    // Three paths: (1) catch already handled, (2) yielded-error, (3) abort, (4) ok
    if (hadError && !didWriteAudit) {
      // Yielded-error path — catch didn't fire, so emit error here
      invocationSpan.setStatus({ code: SpanStatusCode.ERROR, message: 'invocation completed with error' });
      emitOtelLog('ERROR', 'invocation_error', { [AGENT_ID]: catId, [STATUS]: 'error' }, invocationSpan);
    } else if (wasAbortedWithoutError) {
      // Abort path — generator .return()'d without completion, consistent with audit CAT_ERROR
      invocationSpan.setStatus({ code: SpanStatusCode.ERROR, message: 'generator_returned_without_completion' });
      emitOtelLog('ERROR', 'invocation_aborted', { [AGENT_ID]: catId, [STATUS]: 'error' }, invocationSpan);
    } else if (didComplete) {
      invocationSpan.setStatus({ code: SpanStatusCode.OK });
      emitOtelLog('INFO', 'invocation_completed', { [AGENT_ID]: catId, [STATUS]: 'ok' }, invocationSpan);
    }
    invocationSpan.end();
    // biome-ignore lint/correctness/noUnsafeFinally: explicit consumer return must report failed teardown after local cleanup.
    if (teardownFailure !== undefined) throw teardownFailure;
    if (reportUnconfirmedWindowsExit && providerTeardownUnconfirmed) {
      const status = unconfirmedTeardownMessage();
      if (windowsStopNeedsResponseSettlement) status.content = '正在收尾，等待结算本轮回复';
      yield status;
    }
  }
}
