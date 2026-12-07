import { randomUUID } from 'node:crypto';
import { type RichMediaGalleryBlock, resolveCliEffortOverride } from '@cat-cafe/shared';
import { agentAdapterContinuitySchema, agentAdapterInputInspectionSchema } from '@clowder-ai/agent-contract';
import type {
  AgentSessionEvent,
  AgentSessionProvider,
  OpenSessionInput,
  TurnInput,
  TurnRef,
} from '../../../cats/services/agents/session-contract/types.js';
import type { LocalSessionReadInput } from '../../../cats/services/types.js';
import { ExternalPluginRuntimeError } from '../../external-runtime/types.js';
import { agentAdapterDescription } from './agent-adapter-contract.js';
import {
  agentAdapterCancelResultSchema,
  agentAdapterEventSchema,
  agentAdapterInputResultSchema,
  agentAdapterOpenResultSchema,
  agentAdapterReleaseResultSchema,
} from './agent-adapter-session-wire.js';
import { projectNativeLaunch } from './project-agent-native-launch.js';

type SessionOperation =
  | 'describe'
  | 'openSession'
  | 'startTurn'
  | 'input'
  | 'inspectInput'
  | 'inspectSessionContinuity'
  | 'cancel'
  | 'release';
type HostOptions = NonNullable<OpenSessionInput['hostOptions']>;
type NativeServedModel = NonNullable<AgentSessionEvent['nativeServedModel']>;
/** Launch inputs for the trusted Host resolver. These never become module invocation parameters. */
export type AgentAdapterV2HostContext = Pick<HostOptions, 'executionAccount' | 'accountEnv' | 'toolExecutionPolicy'> & {
  nativeLaunch?: ReturnType<typeof projectNativeLaunch>;
  roleId?: string;
} & (
    | {
        action: 'openSession';
        cwd: OpenSessionInput['cwd'];
        invocationId?: HostOptions['invocationId'];
        requestedNativeSessionId?: string;
      }
    | {
        action: 'startTurn';
        cwd?: HostOptions['workingDirectory'];
        invocationId: TurnInput['invocation']['invocationId'];
        prepareWorkerTurn?: () => Promise<unknown>;
        beforeRemoteLaunch?: HostOptions['beforeProviderLaunch'];
        onRemoteExecutionDispatched?: HostOptions['onRemoteExecutionDispatched'];
        recordNativeExitDetail?: (detail: { code?: string; message: string }) => void;
        recordNativeServedModel?: (facts: NativeServedModel) => void;
        recordNativeGeneratedImage?: (block: RichMediaGalleryBlock) => void;
        generatedImageUploadDir?: string;
      }
    | {
        action: 'catalog';
        cwd: string;
        command: string;
        invocationId?: never;
        requestedNativeSessionId?: never;
      }
    | {
        action: 'listLocalSessions' | 'inspectLocalSession';
        cwd: string;
        localSession: LocalSessionReadInput & ({ limit: number } | { sessionId: string });
        invocationId?: never;
        requestedNativeSessionId?: never;
      }
  );
type Invoke = (
  action: SessionOperation,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  hostContext?: AgentAdapterV2HostContext,
) => Promise<unknown>;

export function createAgentAdapterV2SessionProvider(
  invoke: Invoke,
  lifetime: AbortSignal,
  declaresInput: boolean,
  catId: string,
  portableRef?: string,
  {
    declaresRemoteHttp = false,
    declaresProviderSummary = false,
    declaresInspectInput = false,
    negotiatesInitialReadReceipt = false,
    declaresContinuityPreflight = false,
    declaresRequiredToolsPreflight = false,
    declaresResumeFallbackInstructions = false,
    acceptsNativeFileEvidence = false,
    acceptsNativeImages = false,
  } = {},
): AgentSessionProvider {
  const bindings = new Map<
    string,
    { nativeId?: string; instructions: string; model?: string; effort?: string; inputAvailable?: boolean }
  >();
  const supportsInput = (sessionId: string) => declaresInput && bindings.get(sessionId)?.inputAvailable !== false;
  let description: ReturnType<typeof agentAdapterDescription.parse> | undefined;
  async function* readEvents(
    stream: AsyncIterable<unknown>,
    sessionId: string,
    turn: TurnRef,
    readNativeExitDetail: () => { code?: string; message: string } | undefined,
    readNativeServedModel: () => NativeServedModel | undefined,
    readNativeGeneratedImages: () => Iterable<RichMediaGalleryBlock>,
    initialReceipt?: { deliveryId: string; acknowledge: () => void },
  ): AsyncIterable<AgentSessionEvent> {
    let seq = 0;
    let emittedTerminalError = false;
    for await (const raw of stream) {
      lifetime.throwIfAborted();
      const event = agentAdapterEventSchema.parse(raw);
      if (event.type === 'provider_summary' && !declaresProviderSummary)
        throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', 'Agent adapter did not declare provider summaries');
      if (event.type === 'input_read' && !(supportsInput(sessionId) && description?.input?.readReceipt))
        throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', 'Agent adapter did not declare input receipts');
      if (event.type === 'input_completion' && !(supportsInput(sessionId) && description?.input?.completionReceipt))
        throw new ExternalPluginRuntimeError(
          'PROTOCOL_VIOLATION',
          'Agent adapter did not declare input completion receipts',
        );
      if (event.type === 'input_read' && initialReceipt && event.deliveryId === initialReceipt.deliveryId) {
        initialReceipt.acknowledge();
        continue;
      }
      if (event.type === 'file_result_evidence' && !acceptsNativeFileEvidence)
        throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', 'Agent adapter cannot report native file evidence');
      if (event.type === 'native_bound') {
        const existing = bindings.get(sessionId);
        if (!existing || (existing.nativeId !== undefined && existing.nativeId !== event.nativeSessionId))
          throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', 'Agent adapter changed its native session');
        existing.nativeId = event.nativeSessionId;
        yield { ...event, scope: 'session', sessionId, seq: ++seq };
      } else if (event.type === 'compaction_observed') {
        yield { ...event, scope: 'session', sessionId, nativeTurnRef: turn.nativeTurnId, seq: ++seq };
      } else {
        if (event.type === 'done' && event.outcome === 'failed' && !emittedTerminalError) {
          const detail = readNativeExitDetail();
          if (detail?.message) {
            yield {
              type: 'error',
              scope: 'turn',
              sessionId,
              turn,
              seq: ++seq,
              code: detail.code ?? event.errorCode ?? 'cli_failed',
              disposition: 'terminal',
              message: detail.message,
            };
          }
        }
        if (event.type === 'error' && event.disposition === 'terminal') emittedTerminalError = true;
        if (event.type === 'done' && event.outcome === 'completed') {
          for (const block of readNativeGeneratedImages())
            yield { type: 'native_generated_image', block, scope: 'turn', sessionId, turn, seq: ++seq };
        }
        const nativeServedModel =
          event.type === 'done' && event.outcome === 'completed' ? readNativeServedModel() : undefined;
        yield {
          ...event,
          ...(nativeServedModel ? { nativeServedModel } : {}),
          scope: 'turn',
          sessionId,
          turn,
          seq: ++seq,
        };
        if (event.type === 'done') return;
      }
    }
  }
  return {
    // The V2 wire always sends onUnavailable=fail. Keep the same rule in the Host's retry policy.
    requiresExactSavedResume: () => true,
    usesExecutionPreferences: true,
    requiresReopenForExecutionPreferences(previous, next) {
      return (
        (previous?.model !== next?.model && description?.applies?.model !== 'live') ||
        (previous?.effort !== next?.effort && description?.applies?.options !== 'live')
      );
    },
    async openSession({ sessionId, cwd, instructions, model, config, resume, executionAccount, hostOptions }, signal) {
      description ??= agentAdapterDescription.parse(await invoke('describe', {}, signal));
      const nativeLaunch = projectNativeLaunch(catId, hostOptions, declaresRequiredToolsPreflight, acceptsNativeImages);
      const result = agentAdapterOpenResultSchema.parse(
        await invoke(
          'openSession',
          {
            sessionId,
            cwd,
            instructions,
            model,
            effort: config?.effort,
            ...(resume ? { resume: { ...resume, onUnavailable: 'fail' } } : {}),
            ...(resume && declaresResumeFallbackInstructions && hostOptions?.resumeFallbackSystemPrompt !== undefined
              ? { resumeFallbackSystemPrompt: hostOptions.resumeFallbackSystemPrompt }
              : {}),
          },
          signal,
          {
            action: 'openSession',
            ...(declaresRemoteHttp ? { roleId: catId } : {}),
            cwd,
            invocationId: hostOptions?.invocationId,
            ...(resume ? { requestedNativeSessionId: resume.nativeSessionId } : {}),
            executionAccount: executionAccount ?? hostOptions?.executionAccount,
            accountEnv: hostOptions?.accountEnv,
            toolExecutionPolicy: hostOptions?.toolExecutionPolicy,
            ...(nativeLaunch ? { nativeLaunch } : {}),
          },
        ),
      );
      if (!result.ok) return result;
      const nativeId = result.binding.state === 'bound' ? result.binding.nativeSessionId : undefined;
      if (resume && nativeId !== resume.nativeSessionId)
        return { ok: false, code: 'resume_unavailable', reason: 'Agent adapter returned an unexpected session' };
      bindings.set(sessionId, {
        nativeId,
        instructions,
        model,
        effort: typeof config?.effort === 'string' ? config.effort : undefined,
        inputAvailable: result.inputAvailable,
      });
      return result;
    },
    async startTurn(sessionId, input, signal) {
      const opened = bindings.get(sessionId);
      if (!opened) return { ok: false, code: 'session_unavailable' };
      const turn = { invocationId: input.invocation.invocationId };
      const { hostOptions } = input;
      const nativeLaunch = projectNativeLaunch(catId, hostOptions, declaresRequiredToolsPreflight, acceptsNativeImages);
      const preferences = hostOptions?.executionPreferences;
      const liveEffort = description?.applies?.options === 'live';
      const effort =
        liveEffort && preferences
          ? resolveCliEffortOverride(
              preferences.clientId,
              preferences.model,
              preferences.effort,
              hostOptions?.reasoningEffortOverride,
            ).effective
          : undefined;
      let body: string;
      if (input.prompt.kind === 'frozen') body = input.prompt.text;
      else {
        if (!declaresContinuityPreflight)
          return { ok: false, code: 'failed', reason: 'continuity_preflight_unsupported' };
        const continuity = agentAdapterContinuitySchema.parse(
          await invoke(
            'inspectSessionContinuity',
            {
              sessionId,
              invocationId: turn.invocationId,
              ...(input.prompt.requestedRuntimeSessionId
                ? { requestedRuntimeSessionId: input.prompt.requestedRuntimeSessionId }
                : {}),
            },
            signal,
          ),
        );
        signal.throwIfAborted();
        body = (await input.prompt.settle(continuity)).prompt;
        signal.throwIfAborted();
      }
      const prepare = hostOptions?.beforeProviderLaunch;
      let nativeExitDetail: { code?: string; message: string } | undefined;
      let nativeServedModel: NativeServedModel | undefined;
      const nativeGeneratedImages = new Map<string, RichMediaGalleryBlock>();
      const initialDeliveryId =
        negotiatesInitialReadReceipt &&
        supportsInput(sessionId) &&
        description?.input?.readReceipt &&
        description.input.initialReadReceipt
          ? randomUUID()
          : undefined;
      let acknowledgeInitialRead!: (at: number) => void;
      const initialInputRead = initialDeliveryId
        ? new Promise<number>((resolve) => {
            acknowledgeInitialRead = resolve;
          })
        : undefined;
      const stream = (await invoke(
        'startTurn',
        {
          sessionId,
          invocationId: turn.invocationId,
          prompt: body,
          ...(declaresRequiredToolsPreflight && input.invocation.requiredTools
            ? { requiredTools: input.invocation.requiredTools }
            : {}),
          ...(initialDeliveryId ? { initialDeliveryId } : {}),
          ...(description?.applies?.model === 'live' ? { model: preferences?.model } : {}),
          ...(liveEffort ? { effort } : {}),
        },
        signal,
        {
          action: 'startTurn',
          ...(declaresRemoteHttp
            ? {
                roleId: catId,
                beforeRemoteLaunch: hostOptions?.beforeProviderLaunch,
                onRemoteExecutionDispatched: hostOptions?.onRemoteExecutionDispatched,
              }
            : {}),
          ...(portableRef && prepare
            ? {
                prepareWorkerTurn: () =>
                  prepare({
                    v: 1,
                    message: { body },
                    nativeInstructions: opened.instructions ? [{ body: opened.instructions }] : [],
                    runtime: {
                      provider: portableRef,
                      carrier: 'worker',
                      protocol: 'agent-adapter-v2',
                      model: (description?.applies?.model === 'live' ? preferences?.model : opened.model) || undefined,
                      reasoningEffort: (liveEffort ? effort : opened.effort) || undefined,
                    },
                    tools: { finalSurface: 'unknown' },
                    providerNativeVisibility: 'unsupported',
                  }),
              }
            : {}),
          cwd: hostOptions?.workingDirectory,
          invocationId: turn.invocationId,
          executionAccount: hostOptions?.executionAccount,
          accountEnv: hostOptions?.accountEnv,
          toolExecutionPolicy: input.invocation.toolExecutionPolicy,
          recordNativeServedModel(facts) {
            nativeServedModel = facts;
          },
          recordNativeGeneratedImage(block) {
            nativeGeneratedImages.set(block.id, block);
          },
          generatedImageUploadDir: hostOptions?.uploadDir,
          recordNativeExitDetail(detail) {
            nativeExitDetail = detail;
          },
          ...(nativeLaunch ? { nativeLaunch } : {}),
        },
      )) as AsyncIterable<unknown> | undefined;
      if (typeof stream?.[Symbol.asyncIterator] !== 'function')
        throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', 'Agent adapter must return an event stream');
      return {
        ok: true,
        turn,
        events: readEvents(
          stream,
          sessionId,
          turn,
          () => (signal?.aborted ? undefined : nativeExitDetail),
          () => (signal?.aborted ? undefined : nativeServedModel),
          () => (signal?.aborted ? [] : nativeGeneratedImages.values()),
          initialDeliveryId
            ? {
                deliveryId: initialDeliveryId,
                acknowledge: () => {
                  if (!signal?.aborted) acknowledgeInitialRead(Date.now());
                },
              }
            : undefined,
        ),
        ...(initialInputRead ? { initialInputRead } : {}),
      };
    },
    async cancelTurn(sessionId, expected, reason) {
      return agentAdapterCancelResultSchema.parse(
        await invoke('cancel', { sessionId, invocationId: expected.invocationId, reason }),
      );
    },
    async release(sessionId, reason) {
      const result = agentAdapterReleaseResultSchema.parse(await invoke('release', { sessionId, reason }));
      if (result.ok) bindings.delete(sessionId);
      return result;
    },
    async input(sessionId, expected, { deliveryId, text, images, messageIds, force }) {
      if (!supportsInput(sessionId) || (force && description?.input?.steer !== true)) return { status: 'unsupported' };
      if (!bindings.has(sessionId)) return { status: 'turn_ended' };
      return agentAdapterInputResultSchema.parse(
        await invoke('input', {
          sessionId,
          invocationId: expected.invocationId,
          deliveryId,
          text,
          ...(images ? { images } : {}),
          messageIds,
          ...(force ? { force } : {}),
        }),
      );
    },
    async inspectInput(sessionId, expected, deliveryId) {
      if (
        !supportsInput(sessionId) ||
        !declaresInspectInput ||
        !description?.input?.inspect ||
        !bindings.has(sessionId)
      )
        return 'unknown';
      return agentAdapterInputInspectionSchema.parse(
        await invoke('inspectInput', { sessionId, invocationId: expected.invocationId, deliveryId }),
      );
    },
    capabilities(sessionId) {
      const input = supportsInput(sessionId);
      return {
        input: input ? 'supported' : 'unsupported',
        ...(input && description?.input?.steer ? { steer: 'supported' as const } : {}),
        inputReadReceipt: input && description?.input?.readReceipt ? 'supported' : 'unsupported',
        ...(input && description?.input?.completionReceipt ? { inputCompletionReceipt: 'supported' as const } : {}),
        inspectInput: input && declaresInspectInput && description?.input?.inspect ? 'supported' : 'unsupported',
        cancelTurn: 'supported',
        compact: 'unsupported',
        observesCompaction: false,
        continuityEvidence: declaresContinuityPreflight ? 'pre_send' : 'none',
      };
    },
  };
}
