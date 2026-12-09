import { randomUUID } from 'node:crypto';
import type {
  CatId,
  RequestGenerationEnvelopeV1,
  RequestGenerationPresentationV1,
  RequestGenerationRetryReason,
  RequestGenerationSourceRef,
  RequestGenerationTerminalEvent,
  SessionRecord,
  ToolSurfaceMeasuredTelemetryV1,
  ToolSurfaceTelemetryV1,
  ToolSurfaceUsageV1,
} from '@cat-cafe/shared';
import {
  canonicalJson,
  requestGenerationEnvelopeV1Schema,
  requestGenerationObservedEventSchema,
  requestGenerationTerminalEventSchema,
  toolSurfaceTelemetryEventSchema,
} from '@cat-cafe/shared';
import { createModuleLogger } from '../../../../../infrastructure/logger.js';
import type { TranscriptSessionInfo, TranscriptWriter } from '../../session/TranscriptWriter.js';
import type { ISessionChainStore } from '../../stores/ports/SessionChainStore.js';
import type { PreparedProviderRequestV1, ProviderRequestGenerationCommitV1 } from '../../types.js';
import type { AdmittedSessionFragment, ObservedSessionFragment } from './lifecycle/turn-lifecycle-hooks.js';
import { requestGenerationCapsuleSourceRefs } from './request-generation-capsule-source.js';
import {
  buildDeclaredToolSurfaceTelemetry,
  buildProviderSentToolSurfaceTelemetry,
  withInvokedUsage,
} from './tool-surface-telemetry.js';

const log = createModuleLogger('request-generation-recorder');

export interface RequestGenerationRecorderSnapshot {
  readonly continuity: RequestGenerationEnvelopeV1['continuity'];
  readonly messageSourceRefs: readonly RequestGenerationSourceRef[];
  readonly nativeInstructionSourceRefs: readonly RequestGenerationSourceRef[];
  readonly presentations: readonly RequestGenerationPresentationV1[];
}

export interface RequestGenerationRecordBoundary {
  readonly attempt: number;
  readonly reason?: RequestGenerationRetryReason;
}

export interface RequestGenerationRecorder {
  recordPrepared(
    prepared: PreparedProviderRequestV1,
    boundary: RequestGenerationRecordBoundary,
  ): Promise<ProviderRequestGenerationCommitV1>;
  recordObserved(
    commit: ProviderRequestGenerationCommitV1,
    evidence: {
      readonly evidenceRef: string;
      readonly runtimeSessionId?: string;
      readonly model?: string;
      /** Provider-reported token usage; absent means unobserved, never invented. */
      readonly usage?: ToolSurfaceUsageV1;
    },
  ): Promise<void>;
  /**
   * Update provider-reported usage without claiming the request was observed.
   * Usage often rides on a later message that is not by itself provider
   * evidence (e.g. a synthetic end event); it still belongs on `invoked`.
   */
  recordUsage(commit: ProviderRequestGenerationCommitV1, usage: ToolSurfaceUsageV1): void;
  recordTerminal(
    commit: ProviderRequestGenerationCommitV1,
    outcome: RequestGenerationTerminalEvent['outcome'],
    reason?: string,
  ): Promise<void>;
}

interface GenerationState {
  readonly session: TranscriptSessionInfo;
  readonly runtime: PreparedProviderRequestV1['runtime'];
  /** Measured at the launch boundary from ephemeral schemas, then the schemas are dropped. */
  readonly declaredTelemetry?: ToolSurfaceMeasuredTelemetryV1;
  /** Measured/unknown at the launch boundary; reported once the provider responds. */
  readonly providerSentTelemetry?: ToolSurfaceTelemetryV1;
  observed: boolean;
  terminal: boolean;
  /** Latest provider-reported usage; absent means unobserved, never invented. */
  usage?: ToolSurfaceUsageV1;
  readonly sessionFragments?: readonly Pick<AdmittedSessionFragment, 'id' | 'fingerprint' | 'lifetime'>[];
}

function transcriptSession(record: {
  id: string;
  threadId: string;
  catId: string;
  cliSessionId?: string;
  seq: number;
}): TranscriptSessionInfo {
  return {
    sessionId: record.id,
    threadId: record.threadId,
    catId: record.catId,
    ...(record.cliSessionId ? { cliSessionId: record.cliSessionId } : {}),
    seq: record.seq,
  };
}

/** Pure construction of the observed lifecycle event, kept out of the recorder's control flow. */
function buildObservedEvent(
  commit: ProviderRequestGenerationCommitV1,
  state: Pick<GenerationState, 'runtime'>,
  evidence: {
    readonly evidenceRef: string;
    readonly runtimeSessionId?: string;
    readonly model?: string;
  },
  observedAt: number,
) {
  const model = evidence.model ?? state.runtime.model;
  return requestGenerationObservedEventSchema.parse({
    type: 'request_generation_observed',
    requestGenerationId: commit.requestGenerationId,
    generationOrdinal: commit.generationOrdinal,
    observedAt,
    evidence: {
      provider: state.runtime.provider,
      carrier: state.runtime.carrier,
      ...(model ? { model } : {}),
      ...(evidence.runtimeSessionId ? { runtimeSessionId: evidence.runtimeSessionId } : {}),
      evidenceRef: evidence.evidenceRef,
    },
  });
}

// canonicalJson comes from @cat-cafe/shared (types/tool-surface-telemetry.ts) —
// the single shared implementation, so digests cannot drift across consumers.
function canonicalSet(values: readonly unknown[]): string {
  return `[${values.map(canonicalJson).sort().join(',')}]`;
}

function uniqueSourceRefs(sourceRefs: readonly RequestGenerationSourceRef[]): RequestGenerationSourceRef[] {
  const seen = new Set<string>();
  return sourceRefs.filter((sourceRef) => {
    const key = `${sourceRef.owner}\0${sourceRef.ref}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function persistedToolSurface(
  prepared: PreparedProviderRequestV1['tools'],
  digest: (value: string) => Promise<string>,
): Promise<RequestGenerationEnvelopeV1['tools']> {
  const declaredServerSetHash = prepared.declaredServerNames
    ? await digest(canonicalSet([...new Set(prepared.declaredServerNames)]))
    : undefined;
  const catCafeSchemaSetHash = prepared.catCafeSchemas
    ? await digest(canonicalSet(prepared.catCafeSchemas))
    : undefined;
  const providerObservedSchemaSetHash = prepared.providerObservedSchemas
    ? await digest(canonicalSet(prepared.providerObservedSchemas))
    : undefined;
  return {
    finalSurface: prepared.finalSurface,
    ...(declaredServerSetHash ? { declaredServerSetHash } : {}),
    ...(catCafeSchemaSetHash ? { catCafeSchemaSetHash } : {}),
    ...(providerObservedSchemaSetHash ? { providerObservedSchemaSetHash } : {}),
    ...(prepared.schemaDelivery ? { schemaDelivery: prepared.schemaDelivery } : {}),
  };
}

async function persistedMessageChannel(input: {
  readonly message: PreparedProviderRequestV1['message'];
  readonly fallbackSourceRefs: readonly RequestGenerationSourceRef[];
  readonly requestGenerationId: string;
  readonly digest: (value: string) => Promise<string>;
}): Promise<{
  readonly channel: RequestGenerationEnvelopeV1['channels'][number];
  readonly messageDigest: string;
}> {
  const body = 'body' in input.message ? input.message.body : undefined;
  const accuracy = body === undefined ? input.message.accuracy : 'exact';
  if (!accuracy) throw new Error('request_generation_message_accuracy_unavailable');
  const messageDigest = await input.digest(body ?? `request-generation:${input.requestGenerationId}:${accuracy}`);
  return {
    messageDigest,
    channel: {
      channel: 'message',
      accuracy,
      ...(body === undefined
        ? {}
        : {
            keyedContentDigest: messageDigest,
            byteLength: Buffer.byteLength(body, 'utf8'),
            body,
          }),
      sourceRefs: [...(input.message.sourceRefs ?? input.fallbackSourceRefs)],
      ...(input.message.injectionDecision ? { injectionDecision: input.message.injectionDecision } : {}),
    },
  };
}

function persistedRetryBoundary(
  generationOrdinal: number,
  boundary: RequestGenerationRecordBoundary,
): RequestGenerationEnvelopeV1['retryBoundary'] {
  if (generationOrdinal === 1) return { attempt: boundary.attempt };
  return {
    attempt: boundary.attempt,
    previousGenerationOrdinal: generationOrdinal - 1,
    ...(boundary.reason ? { reason: boundary.reason } : {}),
  };
}

export function createRequestGenerationRecorder(input: {
  readonly invocationId: string;
  readonly threadId: string;
  readonly userId: string;
  readonly catId: CatId;
  readonly transcriptWriter: Pick<TranscriptWriter, 'appendDurableEvent' | 'keyedContentDigest'>;
  readonly sessionChainStore: Pick<ISessionChainStore, 'getActive'>;
  /** Scoped one-shot nodes have an explicit owner and never enter the home active index. */
  readonly resolveSession?: () => SessionRecord | null | Promise<SessionRecord | null>;
  readonly sessionFragments?: readonly AdmittedSessionFragment[];
  readonly onSessionFragmentsObserved?: (fragments: readonly ObservedSessionFragment[]) => void;
  readonly snapshot: () => RequestGenerationRecorderSnapshot;
  readonly now?: () => number;
  readonly createId?: () => string;
}): RequestGenerationRecorder {
  let generationOrdinal = 0;
  const generations = new Map<string, GenerationState>();

  const resolveState = (commit: ProviderRequestGenerationCommitV1): GenerationState => {
    const state = generations.get(commit.requestGenerationId);
    if (!state || state.session.sessionId !== commit.sessionId) {
      throw new Error('request_generation_commit_unknown');
    }
    return state;
  };

  /**
   * Observability must never break the invocation it observes. Each telemetry
   * stage is validated and persisted best-effort: a schema rejection or a
   * transient transcript write failure is logged and skipped, while the
   * request-generation lifecycle events keep their existing durability contract.
   */
  const appendTelemetry = async (
    session: TranscriptSessionInfo,
    stage: {
      readonly requestGenerationId: string;
      readonly generationOrdinal: number;
      readonly surfaceStage: 'declared' | 'provider_sent' | 'invoked';
      readonly telemetry: ToolSurfaceTelemetryV1;
    },
  ): Promise<void> => {
    try {
      const event = toolSurfaceTelemetryEventSchema.parse({
        type: 'tool_surface_telemetry',
        requestGenerationId: stage.requestGenerationId,
        generationOrdinal: stage.generationOrdinal,
        surfaceStage: stage.surfaceStage,
        telemetry: stage.telemetry,
        recordedAt: (input.now ?? Date.now)(),
      });
      // The transcript envelope appends session.cliSessionId when present. Raw
      // provider session ids are outside the telemetry contract, so telemetry
      // events are written under the Host session identity only.
      await input.transcriptWriter.appendDurableEvent(
        {
          sessionId: session.sessionId,
          threadId: session.threadId,
          catId: session.catId,
          seq: session.seq,
        },
        event,
        input.invocationId,
      );
    } catch (error) {
      log.warn(
        {
          invocationId: input.invocationId,
          requestGenerationId: stage.requestGenerationId,
          generationOrdinal: stage.generationOrdinal,
          surfaceStage: stage.surfaceStage,
          error,
        },
        'Failed to persist tool-surface telemetry; invocation continues',
      );
    }
  };

  const lifecycleSession = async (state: GenerationState): Promise<TranscriptSessionInfo> => {
    const active = await (input.resolveSession
      ? input.resolveSession()
      : input.sessionChainStore.getActive(input.catId, input.threadId, input.userId));
    return active ? transcriptSession(active) : state.session;
  };

  /**
   * Measure the ephemeral tool surface once per generation. Measurement is
   * best-effort observability: a failure must not block the launch, and no raw
   * schema is retained — only the sanitized telemetry snapshot.
   */
  const measureToolSurface = (
    prepared: PreparedProviderRequestV1,
    boundary: RequestGenerationRecordBoundary,
    requestGenerationId: string,
  ): {
    declared?: ToolSurfaceMeasuredTelemetryV1;
    providerSent?: ToolSurfaceTelemetryV1;
  } => {
    try {
      return {
        declared: buildDeclaredToolSurfaceTelemetry(prepared, boundary),
        providerSent: buildProviderSentToolSurfaceTelemetry(prepared, boundary),
      };
    } catch (error) {
      log.warn({ invocationId: input.invocationId, requestGenerationId, error }, 'Failed to measure tool surface');
      return {};
    }
  };

  const profileSourceRefs = (body: string) =>
    requestGenerationCapsuleSourceRefs({
      body,
      sessionFragments: input.sessionFragments,
      digest: input.transcriptWriter.keyedContentDigest.bind(input.transcriptWriter),
    });

  const persistedNativeChannels = async (
    prepared: PreparedProviderRequestV1,
    snapshot: RequestGenerationRecorderSnapshot,
  ): Promise<RequestGenerationEnvelopeV1['channels']> =>
    Promise.all(
      prepared.nativeInstructions.map(async (instruction) => ({
        channel: 'native_instruction' as const,
        accuracy: 'exact' as const,
        keyedContentDigest: await input.transcriptWriter.keyedContentDigest(instruction.body),
        byteLength: Buffer.byteLength(instruction.body, 'utf8'),
        body: instruction.body,
        sourceRefs: uniqueSourceRefs([
          ...(instruction.sourceRefs ?? snapshot.nativeInstructionSourceRefs),
          ...(await profileSourceRefs(instruction.body)),
        ]),
        ...(instruction.injectionDecision ? { injectionDecision: instruction.injectionDecision } : {}),
      })),
    );

  /** Assemble the durable request-generation envelope. */
  const assembleEnvelope = async (
    prepared: PreparedProviderRequestV1,
    boundary: RequestGenerationRecordBoundary,
    frame: {
      readonly sessionId: string;
      readonly generationOrdinal: number;
      readonly requestGenerationId: string;
    },
  ): Promise<RequestGenerationEnvelopeV1> => {
    const snapshot = input.snapshot();
    const digest = input.transcriptWriter.keyedContentDigest.bind(input.transcriptWriter);
    const { channel: messageChannel, messageDigest } = await persistedMessageChannel({
      message: {
        ...prepared.message,
        sourceRefs: [
          ...(prepared.message.sourceRefs ?? snapshot.messageSourceRefs),
          ...('body' in prepared.message ? await profileSourceRefs(prepared.message.body) : []),
        ],
      },
      fallbackSourceRefs: snapshot.messageSourceRefs,
      requestGenerationId: frame.requestGenerationId,
      digest,
    });
    const nativeChannels = await persistedNativeChannels(prepared, snapshot);
    const tools = await persistedToolSurface(prepared.tools, digest);
    return requestGenerationEnvelopeV1Schema.parse({
      v: 1,
      invocationId: input.invocationId,
      sessionId: frame.sessionId,
      generationOrdinal: frame.generationOrdinal,
      requestGenerationId: frame.requestGenerationId,
      promptGenerationId: messageDigest,
      assembledAt: (input.now ?? Date.now)(),
      continuity: snapshot.continuity,
      channels: [
        messageChannel,
        ...nativeChannels,
        {
          channel: 'provider_native_hidden',
          accuracy: prepared.providerNativeVisibility,
          sourceRefs: [],
        },
      ],
      presentations: [...snapshot.presentations],
      runtime: {
        requested: prepared.runtime,
        providerNativeVisibility: prepared.providerNativeVisibility,
      },
      tools,
      retryBoundary: persistedRetryBoundary(frame.generationOrdinal, boundary),
    });
  };

  return {
    async recordPrepared(prepared, boundary) {
      const active = await (input.resolveSession
        ? input.resolveSession()
        : input.sessionChainStore.getActive(input.catId, input.threadId, input.userId));
      if (!active) throw new Error('request_generation_active_session_unavailable');
      generationOrdinal += 1;
      const requestGenerationId = (input.createId ?? randomUUID)();
      const envelope = await assembleEnvelope(prepared, boundary, {
        sessionId: active.id,
        generationOrdinal,
        requestGenerationId,
      });
      const session = transcriptSession(active);
      await input.transcriptWriter.appendDurableEvent(
        session,
        { type: 'request_generation_assembled', envelope },
        input.invocationId,
      );
      // Measure the ephemeral tool surface once, keep only sanitized metadata,
      // and let the raw schemas become collectable with `prepared`.
      const { declared, providerSent } = measureToolSurface(prepared, boundary, requestGenerationId);
      if (declared) {
        await appendTelemetry(session, {
          requestGenerationId,
          generationOrdinal,
          surfaceStage: 'declared',
          telemetry: declared,
        });
      }
      const sessionFragments =
        envelope.continuity.mode === 'cold'
          ? input.sessionFragments?.flatMap(({ id, fingerprint, lifetime, complete, text }) =>
              complete &&
              !lifetime.aborted &&
              prepared.nativeInstructions.some(
                ({ body, injectionDecision }) =>
                  (injectionDecision === 'native_l0_compiled' ||
                    injectionDecision === 'native_l0_compiled_with_signature_boundary' ||
                    injectionDecision === 'native_agent_file_compiled') &&
                  `\n${body}\n`.includes(`\n${text}\n`),
              )
                ? [{ id, fingerprint, lifetime }]
                : [],
            )
          : undefined;
      generations.set(requestGenerationId, {
        session,
        runtime: prepared.runtime,
        ...(declared ? { declaredTelemetry: declared } : {}),
        ...(providerSent ? { providerSentTelemetry: providerSent } : {}),
        observed: false,
        terminal: false,
        ...(sessionFragments?.length && { sessionFragments }),
      });
      return { requestGenerationId, generationOrdinal, sessionId: active.id };
    },
    async recordObserved(commit, evidence) {
      const state = resolveState(commit);
      // Usage often arrives on a later stream event than the first observation;
      // keep the freshest provider-reported values without inventing any.
      if (evidence.usage) state.usage = evidence.usage;
      if (state.observed) return;
      if (state.terminal) throw new Error('request_generation_observed_after_terminal');
      const event = buildObservedEvent(commit, state, evidence, (input.now ?? Date.now)());
      const observedSession = await lifecycleSession(state);
      // Lifecycle evidence stays durable and authoritative; telemetry is additive.
      await input.transcriptWriter.appendDurableEvent(observedSession, event, input.invocationId);
      if (state.providerSentTelemetry) {
        await appendTelemetry(observedSession, {
          requestGenerationId: commit.requestGenerationId,
          generationOrdinal: commit.generationOrdinal,
          surfaceStage: 'provider_sent',
          telemetry: state.providerSentTelemetry,
        });
      }
      if (state.sessionFragments) {
        input.onSessionFragmentsObserved?.(
          state.sessionFragments
            .filter(({ lifetime }) => !lifetime.aborted)
            .map((fragment) => ({
              ...fragment,
              requestGenerationId: commit.requestGenerationId,
              observedAt: event.observedAt,
            })),
        );
      }
      state.observed = true;
    },
    recordUsage(commit, usage) {
      const state = resolveState(commit);
      if (state.terminal) return;
      state.usage = usage;
    },
    async recordTerminal(commit, outcome, reason) {
      const state = resolveState(commit);
      if (state.terminal) return;
      const event = requestGenerationTerminalEventSchema.parse({
        type: 'request_generation_terminal',
        requestGenerationId: commit.requestGenerationId,
        generationOrdinal: commit.generationOrdinal,
        terminalAt: (input.now ?? Date.now)(),
        outcome,
        ...(reason ? { reason: reason.slice(0, 160) } : {}),
      });
      const terminalSession = await lifecycleSession(state);
      // `invoked` describes a generation the provider actually answered; a launch
      // that never produced provider evidence stays declared/provider_sent only.
      if (state.observed && state.declaredTelemetry) {
        await appendTelemetry(terminalSession, {
          requestGenerationId: commit.requestGenerationId,
          generationOrdinal: commit.generationOrdinal,
          surfaceStage: 'invoked',
          telemetry: withInvokedUsage(state.declaredTelemetry, state.usage),
        });
      }
      await input.transcriptWriter.appendDurableEvent(terminalSession, event, input.invocationId);
      state.terminal = true;
    },
  };
}
