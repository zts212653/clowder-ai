import type { NativeSessionBinding } from '@cat-cafe/shared';
import {
  agentAdapterCancelResultSchema,
  agentAdapterContinuitySchema,
  agentAdapterInputInspectionSchema,
  agentAdapterInputResultSchema,
  agentAdapterOpenResultSchema,
  agentAdapterReleaseResultSchema,
  agentAdapterV2EventSchema,
} from '@clowder-ai/agent-contract';
import type { NativeExitDiagnostic } from '../../../utils/cli-types.js';
import type { LivenessWarningEvent } from '../../../utils/ProcessLivenessProbe.js';
import type {
  AgentSessionEvent,
  AgentSessionProvider,
  OpenSessionInput,
  TurnRef,
} from '../../cats/services/agents/session-contract/types.js';
import { HostProviderLaunchRejected } from '../../cats/services/agents/session-contract/types.js';
import { ExternalPluginRuntimeError } from '../external-runtime/types.js';
import { agentAdapterDescription } from './agent-adapter/agent-adapter-contract.js';
import { createNativeLivenessStream, nativeLivenessSignal } from './agent-adapter-native-liveness.js';

type SessionAction =
  | 'describe'
  | 'openSession'
  | 'startTurn'
  | 'input'
  | 'inspectInput'
  | 'inspectSessionContinuity'
  | 'cancel'
  | 'release';
type NativeContextUsage = { contextWindowSize: number; contextUsedTokens: number };
type NativeServedModel = NonNullable<AgentSessionEvent['nativeServedModel']>;
/** Host-only launch facts. This scope, including hostOptions, must never be serialized to the Worker. */
export type AgentAdapterSessionScope = Readonly<
  Pick<
    OpenSessionInput,
    'sessionId' | 'cwd' | 'config' | 'executionAccount' | 'instructions' | 'model' | 'hostOptions'
  > & {
    recordNativeBinding?(binding: NativeSessionBinding): void;
    recordNativeLaunchRejected?(reason: string): void;
    recordNativeExitDiagnostic?(code: NativeExitDiagnostic): void;
    recordNativeExitDetail?(detail: { code?: string; message: string }): void;
    recordNativeUsage?(usage: NativeContextUsage): void;
    recordNativeServedModel?(facts: NativeServedModel): void;
    recordNativeLivenessWarning?(warning: LivenessWarningEvent): void;
    resumeNativeSessionId?: string;
    resumePolicy?: NonNullable<OpenSessionInput['resume']>['onUnavailable'];
    nativeSessionId?: string;
    prompt?: string;
  }
>;
export type AgentAdapterSessionInvocation = (
  action: SessionAction,
  params: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
  hostSession?: AgentAdapterSessionScope,
) => Promise<unknown>;

function protocolError(): never {
  throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', 'Invalid Agent adapter session data');
}

function isEventStream(value: unknown): value is AsyncIterable<unknown> {
  return typeof (value as AsyncIterable<unknown> | undefined)?.[Symbol.asyncIterator] === 'function';
}

export function createAgentAdapterSessionProvider(
  invoke: AgentAdapterSessionInvocation,
  lifetime: AbortSignal,
  options: {
    readonly requireExactSavedResume?: 'registered-acp' | 'always';
    readonly restoreHistoryOnIdentityChange?: boolean;
    readonly requiresReopenForExecutionPreferences?: AgentSessionProvider['requiresReopenForExecutionPreferences'];
    readonly declaresProviderSummary?: boolean;
    readonly nativeLivenessWarnings?: boolean;
    readonly nativeContextUsage?: boolean;
    readonly declaresInput?: boolean;
    readonly declaresInspectInput?: boolean;
    readonly continuityPreflight?: boolean;
    readonly requiredToolsPreflight?: boolean;
  } = {},
): AgentSessionProvider {
  const bindings = new Map<
    string,
    {
      nativeId: string | undefined;
      scope: AgentAdapterSessionScope;
      inputAvailable?: boolean;
      rejectedNativeId?: string;
      hostBinding?: NativeSessionBinding;
    }
  >();
  let description: ReturnType<typeof agentAdapterDescription.parse> | undefined;
  const supportsInput = (sessionId: string) =>
    Boolean(options.declaresInput) && bindings.get(sessionId)?.inputAvailable !== false;
  async function* readEvents(
    stream: AsyncIterable<unknown>,
    sessionId: string,
    turn: TurnRef,
    readVerifiedBinding: () => NativeSessionBinding | undefined,
    readNativeExitDiagnostic: () => NativeExitDiagnostic | undefined,
    readNativeExitDetail: () => { code?: string; message: string } | undefined,
    readNativeUsage?: () => NativeContextUsage | undefined,
    readNativeServedModel?: () => NativeServedModel | undefined,
  ): AsyncIterable<AgentSessionEvent> {
    let seq = 0;
    const admitted = bindings.get(sessionId)?.hostBinding;
    let publishedTurnBinding = false;
    let emittedTerminalError = false;
    if (admitted)
      yield {
        type: 'native_bound',
        nativeSessionId: admitted.cliSessionId,
        nativeSessionBinding: admitted,
        scope: 'session',
        sessionId,
        seq: ++seq,
      };
    for await (const value of stream) {
      lifetime.throwIfAborted();
      if (value && typeof value === 'object' && nativeLivenessSignal in value) {
        const content = value[nativeLivenessSignal];
        if (typeof content !== 'string') protocolError();
        yield { type: 'liveness_signal', content, scope: 'turn', sessionId, turn, seq: ++seq };
        continue;
      }
      const result = agentAdapterV2EventSchema.safeParse(value);
      if (!result.success) protocolError();
      let event = result.data;
      if (event.type === 'provider_summary' && !options.declaresProviderSummary) protocolError();
      if (event.type === 'input_read' && !(supportsInput(sessionId) && description?.input?.readReceipt))
        protocolError();
      if (event.type === 'input_completion' && !(supportsInput(sessionId) && description?.input?.completionReceipt))
        protocolError();
      const verified = readVerifiedBinding();
      const prior = bindings.get(sessionId);
      if (event.type === 'native_bound') {
        if (
          !prior ||
          prior.rejectedNativeId === event.nativeSessionId ||
          (prior.nativeId !== undefined && prior.nativeId !== event.nativeSessionId) ||
          (verified && verified.cliSessionId !== event.nativeSessionId)
        )
          protocolError();
        prior.nativeId = event.nativeSessionId;
        yield {
          ...event,
          ...(verified ? { nativeSessionBinding: verified } : {}),
          scope: 'session',
          sessionId,
          seq: ++seq,
        };
        if (verified) publishedTurnBinding = true;
        continue;
      }
      // Warm/resumed adapters can omit a redundant native_bound Worker event.
      if (verified && !publishedTurnBinding) {
        if (prior?.nativeId !== verified.cliSessionId) protocolError();
        yield {
          type: 'native_bound',
          nativeSessionId: verified.cliSessionId,
          nativeSessionBinding: verified,
          scope: 'session',
          sessionId,
          seq: ++seq,
        };
        publishedTurnBinding = true;
      }
      if (event.type === 'compaction_observed') {
        yield { ...event, scope: 'session', sessionId, nativeTurnRef: turn.nativeTurnId, seq: ++seq };
        continue;
      }
      const code = event.type === 'done' && event.outcome === 'failed' ? readNativeExitDiagnostic() : undefined;
      if (event.type === 'done' && code === 'kimi_session_updated') {
        yield {
          type: 'error',
          scope: 'turn',
          sessionId,
          turn,
          seq: ++seq,
          code,
          disposition: 'terminal',
          message:
            'Kimi 原生会话已被另一个客户端更新。请确认其他客户端已退出该会话，再在当前会话重试，以重新加载状态。',
        };
        yield { ...event, errorCode: code, scope: 'turn', sessionId, turn, seq: ++seq };
        return;
      }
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
          if (!event.errorCode && detail.code) event = { ...event, errorCode: detail.code };
        }
      }
      if (event.type === 'error' && event.disposition === 'terminal') emittedTerminalError = true;
      if (event.type === 'done' && readNativeUsage) {
        const { contextWindowSize: _window, contextUsedTokens: _used, ...usage } = event.messageUsage ?? {};
        const verified = event.outcome === 'completed' ? readNativeUsage() : undefined;
        const nativeServedModel = event.outcome === 'completed' ? readNativeServedModel?.() : undefined;
        yield {
          ...event,
          ...(event.messageUsage || verified ? { messageUsage: { ...usage, ...verified } } : {}),
          ...(nativeServedModel ? { nativeServedModel } : {}),
          scope: 'turn',
          sessionId,
          turn,
          seq: ++seq,
        };
        return;
      }
      yield { ...event, scope: 'turn', sessionId, turn, seq: ++seq };
      if (event.type === 'done') return;
    }
  }
  const requiresExactSavedResume = options.requireExactSavedResume
    ? (hostOptions: OpenSessionInput['hostOptions']) =>
        options.requireExactSavedResume === 'always' || Boolean(hostOptions?.registeredAcpLaunch)
    : undefined;
  return {
    revalidateInstructions: true,
    restoresHistoryOnIdentityChange: options.restoreHistoryOnIdentityChange === true,
    requiresReopenForExecutionPreferences: options.requiresReopenForExecutionPreferences,
    usesSessionInstructions: true,
    requiresExactSavedResume,
    async openSession(input, signal) {
      if (options.declaresInput) description ??= agentAdapterDescription.parse(await invoke('describe', {}, signal));
      const {
        sessionId,
        instructions,
        model,
        resume: requestedResume,
        cwd,
        config,
        executionAccount,
        hostOptions,
      } = input;
      const resume =
        requestedResume && requiresExactSavedResume?.(hostOptions)
          ? { ...requestedResume, onUnavailable: 'fail' as const }
          : requestedResume;
      const scope: AgentAdapterSessionScope = {
        sessionId,
        cwd,
        instructions,
        ...(model === undefined ? {} : { model }),
        ...(config === undefined ? {} : { config }),
        ...(executionAccount === undefined ? {} : { executionAccount }),
      };
      const publicInput = { sessionId, instructions, ...(model === undefined ? {} : { model }) };
      let hostBinding: NativeSessionBinding | undefined;
      const open = async (request: OpenSessionInput['resume'], fallbackInstructions?: string) => {
        hostBinding = undefined;
        const effectiveInstructions = fallbackInstructions ?? instructions;
        const result = agentAdapterOpenResultSchema.safeParse(
          await invoke(
            'openSession',
            {
              ...publicInput,
              instructions: effectiveInstructions,
              ...(request === undefined ? {} : { resume: request }),
            },
            signal,
            {
              ...scope,
              instructions: effectiveInstructions,
              recordNativeBinding(binding) {
                hostBinding = binding;
              },
              ...(hostOptions === undefined ? {} : { hostOptions }),
              ...(request === undefined
                ? {}
                : { resumeNativeSessionId: request.nativeSessionId, resumePolicy: request.onUnavailable }),
            },
          ),
        );
        if (!result.success) protocolError();
        return result.data;
      };
      const first = await open(resume);
      if (
        options.restoreHistoryOnIdentityChange &&
        resume?.onUnavailable === 'start_new' &&
        !hostOptions?.registeredAcpLaunch &&
        !first.ok &&
        first.code === 'resume_unavailable'
      ) {
        // The caller must rebuild the existing history before opening a replacement.
        return first.identityStatus === 'stale' ? { ...first, code: 'resume_requires_history' } : first;
      }
      const fallback =
        resume?.onUnavailable === 'start_new' && !first.ok && first.code === 'resume_unavailable'
          ? { previousSessionId: resume.nativeSessionId, reason: first.identityStatus ?? ('unavailable' as const) }
          : undefined;
      const fallbackInstructions = fallback ? hostOptions?.resumeFallbackSystemPrompt : undefined;
      const result = fallback ? await open(undefined, fallbackInstructions) : first;
      if (!result.ok) return result;
      const nativeId = result.binding.state === 'bound' ? result.binding.nativeSessionId : undefined;
      if (fallback ? nativeId === fallback.previousSessionId : resume && nativeId !== resume.nativeSessionId)
        return { ok: false, code: 'resume_unavailable', reason: 'Agent adapter returned an unexpected session' };
      if (hostBinding && hostBinding.cliSessionId !== nativeId) protocolError();
      bindings.set(sessionId, {
        nativeId,
        hostBinding,
        scope: fallbackInstructions === undefined ? scope : { ...scope, instructions: fallbackInstructions },
        inputAvailable: result.inputAvailable,
        ...(fallback ? { rejectedNativeId: fallback.previousSessionId } : {}),
      });
      return { ...result, ...(fallback ? { resumeFallback: fallback } : {}) };
    },
    async startTurn(sessionId, input, signal) {
      const binding = bindings.get(sessionId);
      if (!binding) return { ok: false, code: 'session_unavailable' };
      if (input.hostOptions?.workingDirectory && input.hostOptions.workingDirectory !== binding.scope.cwd)
        return { ok: false, code: 'session_unavailable', reason: 'Agent session working directory changed' };
      const previousAccount = binding.scope.executionAccount;
      const currentAccount = input.hostOptions?.executionAccount;
      if (
        previousAccount?.accountRef !== currentAccount?.accountRef ||
        previousAccount?.authType !== currentAccount?.authType ||
        previousAccount?.accountRevision !== currentAccount?.accountRevision ||
        previousAccount?.credentialVersion !== currentAccount?.credentialVersion
      )
        return { ok: false, code: 'session_unavailable', reason: 'Agent session execution account changed' };
      const turn = { invocationId: input.invocation.invocationId };
      let prompt: string;
      if (input.prompt.kind === 'frozen') prompt = input.prompt.text;
      else {
        if (!options.continuityPreflight)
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
            binding.scope,
          ),
        );
        signal.throwIfAborted();
        prompt = (await input.prompt.settle(continuity)).prompt;
        signal.throwIfAborted();
      }
      let verifiedBinding: NativeSessionBinding | undefined;
      let nativeExitDiagnostic: NativeExitDiagnostic | undefined;
      let nativeExitDetail: { code?: string; message: string } | undefined;
      let nativeUsage: NativeContextUsage | undefined;
      let nativeServedModel: NativeServedModel | undefined;
      const launch: { rejection?: HostProviderLaunchRejected } = {};
      const liveness =
        options.nativeLivenessWarnings && input.hostOptions?.livenessProbe
          ? createNativeLivenessStream(signal)
          : undefined;
      const stream = await invoke(
        'startTurn',
        {
          sessionId,
          invocationId: turn.invocationId,
          prompt,
          ...(options.requiredToolsPreflight && input.invocation.requiredTools
            ? { requiredTools: input.invocation.requiredTools }
            : {}),
        },
        liveness?.workerSignal ?? signal,
        {
          ...binding.scope,
          recordNativeBinding(nativeBinding) {
            if (verifiedBinding && verifiedBinding.cliSessionId !== nativeBinding.cliSessionId) protocolError();
            verifiedBinding = nativeBinding;
          },
          recordNativeLaunchRejected(reason) {
            launch.rejection = new HostProviderLaunchRejected(reason);
          },
          recordNativeExitDiagnostic(code) {
            nativeExitDiagnostic = code;
          },
          recordNativeExitDetail(detail) {
            nativeExitDetail = detail;
          },
          ...(options.nativeContextUsage
            ? {
                recordNativeServedModel(facts: NativeServedModel) {
                  nativeServedModel = facts;
                },
                recordNativeUsage(usage: NativeContextUsage) {
                  nativeUsage = usage;
                },
              }
            : {}),
          ...(liveness ? { recordNativeLivenessWarning: liveness.report } : {}),
          ...(input.hostOptions === undefined ? {} : { hostOptions: input.hostOptions }),
          ...(binding.nativeId === undefined ? {} : { nativeSessionId: binding.nativeId }),
          prompt,
        },
      ).catch((error: unknown) => {
        liveness?.dispose();
        throw launch.rejection ?? error;
      });
      if (launch.rejection || !isEventStream(stream)) {
        liveness?.dispose();
        if (launch.rejection) throw launch.rejection;
        protocolError();
      }
      const events = readEvents(
        liveness?.merge(stream) ?? stream,
        sessionId,
        turn,
        () => verifiedBinding,
        () => (signal?.aborted ? undefined : nativeExitDiagnostic),
        () => (signal?.aborted ? undefined : nativeExitDetail),
        options.nativeContextUsage ? () => (signal?.aborted ? undefined : nativeUsage) : undefined,
        options.nativeContextUsage ? () => (signal?.aborted ? undefined : nativeServedModel) : undefined,
      );
      return {
        ok: true,
        turn,
        events: (async function* () {
          try {
            for await (const event of events) {
              if (launch.rejection) throw launch.rejection;
              yield event;
            }
          } catch (error) {
            throw launch.rejection ?? error;
          } finally {
            liveness?.dispose();
          }
          if (launch.rejection) throw launch.rejection;
        })(),
      };
    },
    async cancelTurn(sessionId, expected, reason) {
      const result = agentAdapterCancelResultSchema.safeParse(
        await invoke(
          'cancel',
          { sessionId, invocationId: expected.invocationId, reason },
          undefined,
          bindings.get(sessionId)?.scope,
        ),
      );
      if (!result.success) protocolError();
      return result.data;
    },
    async release(sessionId, reason) {
      const binding = bindings.get(sessionId);
      bindings.delete(sessionId);
      const result = agentAdapterReleaseResultSchema.safeParse(
        await invoke('release', { sessionId, reason }, undefined, binding?.scope),
      );
      if (!result.success) protocolError();
      return result.data;
    },
    async input(sessionId, expected, { deliveryId, text, images, messageIds, force }) {
      const binding = bindings.get(sessionId);
      if (!options.declaresInput) return { status: 'unsupported' };
      if (!binding) return { status: 'turn_ended' };
      if (!supportsInput(sessionId) || (force && !description?.input?.steer)) return { status: 'unsupported' };
      return agentAdapterInputResultSchema.parse(
        await invoke(
          'input',
          {
            sessionId,
            invocationId: expected.invocationId,
            deliveryId,
            text,
            messageIds,
            ...(images ? { images } : {}),
            ...(force ? { force } : {}),
          },
          undefined,
          binding.scope,
        ),
      );
    },
    async inspectInput(sessionId, expected, deliveryId) {
      const binding = bindings.get(sessionId);
      if (!binding || !supportsInput(sessionId) || !options.declaresInspectInput || !description?.input?.inspect)
        return 'unknown';
      return agentAdapterInputInspectionSchema.parse(
        await invoke(
          'inspectInput',
          {
            sessionId,
            invocationId: expected.invocationId,
            deliveryId,
          },
          undefined,
          binding.scope,
        ),
      );
    },
    capabilities(sessionId) {
      const input = supportsInput(sessionId);
      return {
        input: input ? 'supported' : 'unsupported',
        ...(input && description?.input?.steer ? { steer: 'supported' } : {}),
        inputReadReceipt: input && description?.input?.readReceipt ? 'supported' : 'unsupported',
        ...(input && description?.input?.completionReceipt ? { inputCompletionReceipt: 'supported' } : {}),
        inspectInput:
          input && options.declaresInspectInput && description?.input?.inspect ? 'supported' : 'unsupported',
        cancelTurn: 'supported',
        compact: 'unsupported',
        observesCompaction: false,
        continuityEvidence: options.continuityPreflight ? 'pre_send' : 'none',
      };
    },
  };
}
