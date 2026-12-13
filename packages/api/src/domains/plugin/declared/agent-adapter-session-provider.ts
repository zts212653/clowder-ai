import { randomUUID } from 'node:crypto';
import {
  type CliDiagnostics,
  catRegistry,
  type NativeSessionBinding,
  type RichMediaGalleryBlock,
  resolveCliEffortOverride,
  resolveCodexSpeed,
} from '@cat-cafe/shared';
import {
  type AgentAdapterNativeRuntime,
  agentAdapterCancelResultSchema,
  agentAdapterContinuitySchema,
  agentAdapterDescription,
  agentAdapterInputInspectionSchema,
  agentAdapterInputResultSchema,
  agentAdapterOpenResultSchema,
  agentAdapterReleaseResultSchema,
  agentAdapterV2EventSchema,
} from '@clowder-ai/agent-contract';
import { deriveAutoCompactTokenLimit } from '../../../config/cat-config-loader.js';
import { buildCliDiagnostics } from '../../../utils/cli-diagnostics.js';
import type { NativeExitDiagnostic } from '../../../utils/cli-types.js';
import type { LivenessWarningEvent } from '../../../utils/ProcessLivenessProbe.js';
import { captureScopedMemberLaunch } from '../../cats/services/agents/invocation/scoped-member-launch.js';
import type {
  AgentSessionEvent,
  AgentSessionProvider,
  OpenSessionInput,
  TurnInput,
  TurnRef,
} from '../../cats/services/agents/session-contract/types.js';
import { HostProviderLaunchRejected } from '../../cats/services/agents/session-contract/types.js';
import type { AgentMessage, LocalSessionReadInput } from '../../cats/services/types.js';
import { deferred } from '../external-runtime/runtime-execution.js';
import { ExternalPluginRuntimeError } from '../external-runtime/types.js';
import { logNativeExitDiagnostic } from './agent-adapter/agent-adapter-exit-diagnostics.js';
import { createActiveWorkContinuationRecorder } from './agent-adapter/agent-continuation-recorder.js';
import { projectNativeLaunch } from './agent-adapter/launch/project-agent-native-launch.js';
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
type NativeExitDetail = { code?: string; message: string; cliDiagnostics?: CliDiagnostics };
type NativeServedModel = NonNullable<AgentSessionEvent['nativeServedModel']>;
type PreparedInput = Parameters<NonNullable<AgentAdapterNativeRuntime['recordPreparedInput']>>[0];

// A scoped Host ACP carrier can retain typed transform details without adding fields to the Worker protocol.
export const hostAcpUpdate = Symbol('host-acp-update');

function projectHostAcpUpdate(message: AgentMessage): Record<string, unknown> | undefined {
  switch (message.type) {
    case 'text':
      return { type: 'output', text: message.content ?? '', textMode: message.textMode ?? 'append' };
    case 'tool_use':
      return {
        type: 'tool_call',
        callId: message.toolUseId,
        name: message.toolName,
        source: message.toolSource,
        rawPayload: message.toolRawPayload,
        input: message.toolInput,
      };
    case 'tool_result':
      return {
        type: 'tool_result',
        callId: message.toolUseId,
        name: message.toolName,
        source: message.toolSource,
        rawPayload: message.toolRawPayload,
        input: message.toolInput,
        status: message.toolResultStatus ?? 'unknown',
        output: message.content,
      };
    case 'recall_input_update':
      return {
        type: 'recall_input_update',
        callId: message.toolUseId,
        name: message.toolName,
        input: message.toolInput,
      };
    case 'error':
      return {
        type: 'error',
        code: message.errorCode ?? 'prompt_failure',
        message: message.error ?? 'ACP turn failed',
        disposition: 'terminal',
        cliDiagnostics: message.metadata?.cliDiagnostics,
      };
    case 'status':
      return { type: 'status', detail: message.content };
    case 'system_info':
    case 'provider_signal':
    case 'liveness_signal':
    case 'agent_loop':
      return { type: message.type, content: message.content };
    default:
      return;
  }
}
/** Host-only launch facts. This scope, including hostOptions, must never be serialized to the Worker. */
export type AgentAdapterSessionScope = Readonly<
  Pick<
    OpenSessionInput,
    'sessionId' | 'cwd' | 'config' | 'executionAccount' | 'instructions' | 'model' | 'hostOptions'
  > & {
    recordNativeBinding?(binding: NativeSessionBinding): void;
    recordNativeLaunchRejected?(reason: string): void;
    recordNativeExitDiagnostic?(code: NativeExitDiagnostic): void;
    recordNativeExitDetail?(detail: NativeExitDetail): void;
    recordNativeUsage?(usage: NativeContextUsage): void;
    recordNativeServedModel?(facts: NativeServedModel): void;
    recordNativeLivenessWarning?(warning: LivenessWarningEvent): void;
    resumeNativeSessionId?: string;
    resumePolicy?: NonNullable<OpenSessionInput['resume']>['onUnavailable'];
    nativeSessionId?: string;
    recordAcpResumeFallback?(from: string, to: string): void;
    recordAcpStopUnconfirmed?(): void;
    prompt?: string;
  }
>;
export type AgentAdapterSessionInvocation = (
  action: SessionAction,
  params: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
  hostSession?: AgentAdapterSessionScope,
) => Promise<unknown>;

type HostOptions = NonNullable<OpenSessionInput['hostOptions']>;
export function nativeAcpFacts(
  options?: Pick<HostOptions, 'registeredAcpLaunch' | 'accountEnv' | 'cliConfigArgs' | 'executionAccount'>,
  historyAccount?: LocalSessionReadInput['account'],
) {
  const registration = options?.registeredAcpLaunch;
  if (!registration) return undefined;
  const { command, startupArgs, transport, permissionPolicy, protocolAdapter } = registration.config;
  return {
    command,
    startupArgs,
    transport,
    permissionPolicy,
    hasProtocolAdapter: Boolean(protocolAdapter),
    hasEnvironmentOverrides: Boolean(
      Object.keys(registration.environment ?? {}).length ||
        Object.keys(options?.accountEnv ?? {}).length ||
        Object.keys(historyAccount?.envVars ?? {}).length ||
        historyAccount?.baseUrl ||
        historyAccount?.nativeSourceRevision,
    ),
    hasArgumentOverrides: Boolean(options?.cliConfigArgs?.length),
    authType: options?.executionAccount?.authType ?? historyAccount?.authType,
  };
}
/** Launch inputs for the trusted Host resolver. These never become module invocation parameters. */
export type AgentAdapterV2HostContext = Pick<
  HostOptions,
  | 'executionAccount'
  | 'accountEnv'
  | 'toolExecutionPolicy'
  | 'nativeFileAccount'
  | 'nativeAccountHome'
  | 'assertSessionBindingCurrent'
  | 'registeredAcpLaunch'
> & {
  nativeLaunch?: ReturnType<typeof projectNativeLaunch>;
  scopedMemberLaunch?: HostOptions['pluginNativeLaunch'];
  instructions?: string;
  nativeMcp?: Pick<
    HostOptions,
    'callbackEnv' | 'frozenNativeMcpConfig' | 'frozenAcpMcpServers' | 'frozenAcpMcpCurrentness'
  > & {};
  nativePreferences?: Pick<
    HostOptions,
    'executionPreferences' | 'reasoningEffortOverride' | 'requiredTools' | 'nativeSessionBinding'
  >;
  nativeAcpRegistration?: ReturnType<typeof nativeAcpFacts>;
  nativeHistory?: { authority: NonNullable<HostOptions['agyAcpRecovery']>; hostSessionId?: string };
  nativeSettings?: {
    systemPrompt?: string;
    contextWindowTokens?: number | null;
    autoCompactTokenLimit?: number;
    nativeReasoningEffort?: string;
    nativePolicy?: HostOptions['codexLaunchPolicy'];
    accountWorkspaceId?: string;
    serviceTier?: HostOptions['requestedServiceTier'];
    cliConfigArgs?: readonly string[];
  };
  nativeInteraction?: Pick<HostOptions, 'runtimeInteractionPort' | 'auditContext'>;
  hasNonTextContent?: boolean;
  profileOwner?: Pick<NonNullable<HostOptions['auditContext']>, 'userId' | 'threadId'>;
  profileProjectRoot?: string;
  roleId?: string;
  model?: string;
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
        nativeSessionId?: string;
        prepareWorkerTurn?: () => Promise<unknown>;
        recordPreparedWorkerTurn?: (
          nativeInstructions: string | undefined,
          facts?: Omit<PreparedInput, 'nativeInstructions'>,
        ) => Promise<unknown>;
        onNativeBound?: (binding: (nativeSessionId: string) => Promise<void>) => void;
        recordCompactionCarrier?: HostOptions['recordCompactionCarrier'];
        parentSpan?: HostOptions['parentSpan'];
        livenessProbe?: NonNullable<NonNullable<TurnInput['hostOptions']>['livenessProbe']>;
        onLivenessWarning?: (warning: LivenessWarningEvent) => void;
        beforeRemoteLaunch?: HostOptions['beforeProviderLaunch'];
        onRemoteExecutionDispatched?: HostOptions['onRemoteExecutionDispatched'];
        recordNativeExitDetail?: (detail: NativeExitDetail) => void;
        recordNativeServedModel?: (facts: NativeServedModel) => void;
        recordNativeGeneratedImage?: (block: RichMediaGalleryBlock) => void;
        generatedImageUploadDir?: string;
        prepareActiveWorkContinuation?: AgentAdapterNativeRuntime['prepareActiveWorkContinuation'];
      }
    | {
        action: 'fork' | 'compact';
        cwd: string;
        invocationId: string;
        nativeSessionId: string;
        controlAccountRef?: string;
        controlSourceSession?: string;
        controlTarget?: { threadId: string; durableSessionId: string };
        controlReadOnly?: true;
        publishCompaction?: AgentAdapterNativeRuntime['publishCompaction'];
      }
    | {
        action: 'catalog';
        cwd: string;
        command?: string;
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
type AgentAdapterPortableInvocation = (
  action: SessionAction,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  hostContext?: AgentAdapterV2HostContext,
) => Promise<unknown>;

type Description = ReturnType<typeof agentAdapterDescription.parse>;

interface PortableSessionTransport {
  readonly invoke: AgentAdapterPortableInvocation;
  readonly catId: string;
  readonly portableRef?: string;
  readonly applies?: Description['applies'];
  readonly declaresRemoteHttp?: boolean;
  readonly negotiatesInitialReadReceipt?: boolean;
  readonly declaresResumeFallbackInstructions?: boolean;
  readonly acceptsNativeFileEvidence?: boolean;
  readonly acceptsNativeImages?: boolean;
  readonly acceptsScopedMemberMcp?: boolean;
  readonly ignoresNativeCliConfig?: boolean;
  readonly hasNativeLaunchPlan?: boolean;
  readonly preparedInputRuntime?: { provider: string; carrier: string; protocol: string };
  readonly recordsPreparedInput?: (mode: 'normal' | 'read_only') => boolean;
  readonly acceptsNativeGoals?: boolean;
}

function protocolError(): never {
  throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', 'Invalid Agent adapter session data');
}

function isEventStream(value: unknown): value is AsyncIterable<unknown> {
  return typeof (value as AsyncIterable<unknown> | undefined)?.[Symbol.asyncIterator] === 'function';
}

export function createAgentAdapterSessionProvider(
  transport: AgentAdapterSessionInvocation | PortableSessionTransport,
  lifetime: AbortSignal,
  options: {
    readonly requireExactSavedResume?: 'registered-acp' | 'always';
    readonly hostAcpCompatibility?: true;
    readonly restoreHistoryOnIdentityChange?: boolean;
    readonly requiresReopenForExecutionPreferences?: AgentSessionProvider['requiresReopenForExecutionPreferences'];
    readonly declaresProviderSummary?: boolean;
    readonly nativeLivenessWarnings?: boolean;
    readonly nativeContextUsage?: boolean;
    readonly acceptsNativeCompaction?: boolean;
    readonly acceptsNativeTurnEvidence?: boolean;
    readonly nativeContextFromArtifact?: boolean;
    readonly nativeOutputSignatureRole?: string;
    readonly declaresInput?: boolean;
    readonly declaresInspectInput?: boolean;
    readonly continuityPreflight?: boolean;
    readonly requiredToolsPreflight?: boolean;
  } = {},
): AgentSessionProvider {
  const portable = typeof transport === 'function' ? undefined : transport;
  const hostAcpCompatibility = !portable && options.hostAcpCompatibility === true;
  const invoke: AgentAdapterSessionInvocation =
    typeof transport === 'function' ? transport : (action, params, signal) => transport.invoke(action, params, signal);
  const bindings = new Map<
    string,
    {
      nativeId: string | undefined;
      scope: AgentAdapterSessionScope;
      inputAvailable?: boolean;
      rejectedNativeId?: string;
      hostBinding?: NativeSessionBinding;
      exactResume?: boolean;
    }
  >();
  let description: Description | undefined;
  const applies = () => portable?.applies ?? description?.applies;
  const supportsInput = (sessionId: string) =>
    Boolean(options.declaresInput) && bindings.get(sessionId)?.inputAvailable !== false;
  async function* readEvents(
    stream: AsyncIterable<unknown>,
    sessionId: string,
    turn: TurnRef,
    readVerifiedBinding: () => NativeSessionBinding | undefined,
    readNativeExitDiagnostic: () => NativeExitDiagnostic | undefined,
    readNativeExitDetail: () => NativeExitDetail | undefined,
    terminal: {
      readNativeUsage?: () => NativeContextUsage | undefined;
      readNativeServedModel?: () => NativeServedModel | undefined;
      readNativeGeneratedImages?: () => Iterable<RichMediaGalleryBlock>;
      initialReceipt?: { deliveryId: string; acknowledge: () => void };
      takeAcpResumeFallback?: (from: string, to: string) => boolean;
      acpStopUnconfirmed?: () => boolean;
      nativeBinding?: (nativeSessionId: string) => Promise<void>;
      nativeEvidenceCurrent?: () => boolean;
    },
  ): AsyncIterable<AgentSessionEvent> {
    let seq = 0;
    const admitted = bindings.get(sessionId)?.hostBinding;
    const hostOptions = bindings.get(sessionId)?.scope.hostOptions;
    const ephemeral =
      hostOptions?.registeredAcpLaunch && hostOptions.toolExecutionPolicy?.mode === 'plugin_native'
        ? { ephemeralSession: true }
        : {};
    let publishedTurnBinding = false;
    let emittedTerminalError = false;
    let emittedOutput = false;
    let reportedAcpModel: string | undefined;
    if (admitted)
      yield {
        type: 'native_bound',
        nativeSessionId: admitted.cliSessionId,
        nativeSessionBinding: admitted,
        ...ephemeral,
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
      if (hostAcpCompatibility && value && typeof value === 'object' && hostAcpUpdate in value) {
        const message = value[hostAcpUpdate] as AgentMessage;
        const model = message.metadata?.model;
        if (model && model !== reportedAcpModel) {
          reportedAcpModel = model;
          yield { type: 'context', model, scope: 'session', sessionId, seq: ++seq };
        }
        const event = projectHostAcpUpdate(message);
        if (event) {
          if (event.type === 'output' || event.type === 'tool_call' || event.type === 'tool_result')
            emittedOutput = true;
          yield {
            ...event,
            scope: 'turn',
            sessionId,
            turn,
            seq: ++seq,
            ...(message.metadata?.usage ? { messageUsage: structuredClone(message.metadata.usage) } : {}),
          } as AgentSessionEvent;
        }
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
      if (event.type === 'output' || event.type === 'tool_call' || event.type === 'tool_result') emittedOutput = true;
      const initialReceipt = terminal.initialReceipt;
      if (event.type === 'input_read' && initialReceipt?.deliveryId === event.deliveryId) {
        initialReceipt.acknowledge();
        continue;
      }
      if (event.type === 'file_result_evidence' && portable && !portable.acceptsNativeFileEvidence) protocolError();

      const verified = readVerifiedBinding();
      const prior = bindings.get(sessionId);
      if (event.type === 'native_bound') {
        if (
          !prior ||
          prior.rejectedNativeId === event.nativeSessionId ||
          (prior.nativeId !== undefined &&
            prior.nativeId !== event.nativeSessionId &&
            (emittedOutput || !terminal.takeAcpResumeFallback?.(prior.nativeId, event.nativeSessionId))) ||
          (verified && verified.cliSessionId !== event.nativeSessionId)
        )
          protocolError();
        prior.nativeId = event.nativeSessionId;
        await terminal.nativeBinding?.(event.nativeSessionId);
        yield {
          ...event,
          ...(verified ? { nativeSessionBinding: verified } : {}),
          ...ephemeral,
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
          ...ephemeral,
          scope: 'session',
          sessionId,
          seq: ++seq,
        };
        publishedTurnBinding = true;
      }
      if (event.type === 'compaction_observed') {
        const adapterAttested =
          options.acceptsNativeCompaction &&
          (verified?.cliSessionId ?? prior?.nativeId) === event.observation.runtimeSessionId;
        yield {
          ...event,
          ...(adapterAttested ? { adapterAttested: true as const } : {}),
          scope: 'session',
          sessionId,
          nativeTurnRef: turn.nativeTurnId,
          seq: ++seq,
        };
        continue;
      }
      const evidence = event.type === 'done' ? event.nativeTurnEvidence : undefined;
      const currentEvidence =
        evidence &&
        terminal.nativeEvidenceCurrent?.() &&
        evidence.nativeSessionId === (verified?.cliSessionId ?? prior?.nativeId)
          ? evidence
          : undefined;
      if (event.type === 'done' && evidence) {
        const { nativeTurnEvidence: _privateEvidence, ...done } = event;
        event = done;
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
        const failure = currentEvidence && 'failure' in currentEvidence ? currentEvidence.failure : undefined;
        const diagnostics = failure
          ? buildCliDiagnostics({
              rawText: '',
              safeExcerptRawText: '',
              classifiedReason: failure.reasonCode,
              debugRef: {
                command: 'native adapter',
                signal: null,
                invocationId: turn.invocationId,
                ...(failure.upstreamRequestId && { upstreamRequestId: failure.upstreamRequestId }),
              },
            })
          : undefined;
        const detail: NativeExitDetail | undefined = diagnostics
          ? { message: diagnostics.publicSummary, cliDiagnostics: diagnostics }
          : readNativeExitDetail();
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
            ...(detail.cliDiagnostics ? { cliDiagnostics: detail.cliDiagnostics } : {}),
          };
          if (!event.errorCode && detail.code) event = { ...event, errorCode: detail.code };
        }
      }
      if (event.type === 'error' && event.disposition === 'terminal') emittedTerminalError = true;
      if (
        event.type === 'native_goal_observed' &&
        (!portable?.acceptsNativeGoals || bindings.get(sessionId)?.nativeId !== event.observation.runtimeSessionId)
      )
        continue;
      if (event.type === 'output' && event.message) {
        const { nativeTurnId, removedSignatureSuffix, ...message } = event.message;
        yield {
          ...event,
          message,
          scope: 'turn',
          sessionId,
          turn: { ...turn, nativeTurnId },
          seq: ++seq,
          ...(options.nativeOutputSignatureRole &&
          message.complete &&
          message.textMode === 'replace' &&
          removedSignatureSuffix
            ? { nativeSignatureSuffix: removedSignatureSuffix }
            : {}),
        };
        continue;
      }
      const completed = event.type === 'done' && event.outcome === 'completed';
      if (event.type === 'done' && completed && options.nativeOutputSignatureRole && event.signature) {
        yield {
          type: 'output',
          text: event.signature.text,
          textMode: 'append',
          scope: 'turn',
          sessionId,
          turn,
          seq: ++seq,
          hostOutput: {
            v: 1,
            kind: 'cat_signature',
            producer: 'codex_stream_finalizer',
            role: 'answer_suffix',
            basis: event.signature.basis,
          },
        };
      }
      if (completed) {
        for (const block of terminal.readNativeGeneratedImages?.() ?? [])
          yield { type: 'native_generated_image', block, scope: 'turn', sessionId, turn, seq: ++seq };
      }
      if (event.type === 'done' && terminal.readNativeUsage) {
        const { contextWindowSize: _window, contextUsedTokens: _used, ...usage } = event.messageUsage ?? {};
        const authoritativeUsage = completed ? terminal.readNativeUsage() : undefined;
        if (event.messageUsage || authoritativeUsage)
          event = { ...event, messageUsage: { ...usage, ...authoritativeUsage } };
      }
      if (completed && currentEvidence && 'runtimeModel' in currentEvidence) {
        yield {
          type: 'context',
          model: currentEvidence.runtimeModel,
          scope: 'session',
          sessionId,
          seq: ++seq,
        };
      }
      const nativeServedModel = completed
        ? currentEvidence && 'servedModel' in currentEvidence
          ? currentEvidence.servedModel
          : terminal.readNativeServedModel?.()
        : undefined;
      yield {
        ...event,
        ...(nativeServedModel ? { nativeServedModel } : {}),
        ...(event.type === 'done' && terminal.acpStopUnconfirmed?.()
          ? { providerTeardown: 'unconfirmed' as const }
          : {}),
        scope: 'turn',
        sessionId,
        turn,
        seq: ++seq,
      };
      if (event.type === 'done') return;
    }
  }
  const requiresExactSavedResume =
    portable || options.requireExactSavedResume
      ? (hostOptions: HostOptions | undefined) =>
          (Boolean(portable) && !options.restoreHistoryOnIdentityChange) ||
          options.requireExactSavedResume === 'always' ||
          Boolean(hostOptions?.registeredAcpLaunch)
      : undefined;
  return {
    ...(portable
      ? {
          usesExecutionPreferences: true,
        }
      : {
          revalidateInstructions: true,
          usesSessionInstructions: true,
        }),
    restoresHistoryOnIdentityChange: options.restoreHistoryOnIdentityChange === true,
    requiresReopenForExecutionPreferences: portable
      ? (previous, next) =>
          (previous?.model !== next?.model && applies()?.model !== 'live') ||
          (previous?.effort !== next?.effort && applies()?.options !== 'live')
      : options.requiresReopenForExecutionPreferences,
    requiresExactSavedResume,
    ...(hostAcpCompatibility ? { checksExactResumeBeforeInput: true } : {}),
    async openSession(input, signal) {
      if (portable || options.declaresInput)
        description ??= agentAdapterDescription.parse(await invoke('describe', {}, signal));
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
        requestedResume && (portable || requiresExactSavedResume?.(hostOptions))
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
        const params = {
          ...publicInput,
          instructions: effectiveInstructions,
          ...(request === undefined ? {} : { resume: request }),
        };
        const nativeLaunch =
          portable &&
          projectNativeLaunch(
            portable.catId,
            hostOptions,
            options.requiredToolsPreflight,
            portable.acceptsNativeImages,
            portable.acceptsScopedMemberMcp,
            portable.ignoresNativeCliConfig,
            portable.hasNativeLaunchPlan,
          );
        const reply = portable
          ? await portable.invoke(
              'openSession',
              {
                ...params,
                cwd,
                effort: config?.effort,
                ...(request &&
                portable.declaresResumeFallbackInstructions &&
                hostOptions?.resumeFallbackSystemPrompt !== undefined
                  ? { resumeFallbackSystemPrompt: hostOptions.resumeFallbackSystemPrompt }
                  : {}),
              },
              signal,
              {
                action: 'openSession',
                ...(portable.acceptsScopedMemberMcp
                  ? {
                      scopedMemberLaunch: captureScopedMemberLaunch(
                        {
                          scopedMemberLaunch: hostOptions?.pluginNativeLaunch,
                          toolExecutionPolicy: hostOptions?.toolExecutionPolicy,
                          systemPrompt: hostOptions?.systemPrompt,
                          contentBlocks: hostOptions?.contentBlocks,
                          liveCompanion: hostOptions?.liveCompanion,
                        },
                        cwd,
                      ),
                    }
                  : {}),
                roleId: portable.catId,
                model,
                ...(portable.declaresRemoteHttp ? { roleId: portable.catId } : {}),
                cwd,
                invocationId: hostOptions?.invocationId,
                ...(request ? { requestedNativeSessionId: request.nativeSessionId } : {}),
                executionAccount: executionAccount ?? hostOptions?.executionAccount,
                accountEnv: hostOptions?.accountEnv,
                profileOwner: hostOptions?.auditContext,
                profileProjectRoot: hostOptions?.executionAccountProjectRoot,
                nativeFileAccount: hostOptions?.nativeFileAccount,
                nativeAccountHome: hostOptions?.nativeAccountHome,
                assertSessionBindingCurrent: hostOptions?.assertSessionBindingCurrent,
                instructions: effectiveInstructions,
                nativeMcp: {
                  callbackEnv: hostOptions?.callbackEnv,
                  frozenNativeMcpConfig: hostOptions?.frozenNativeMcpConfig,
                  frozenAcpMcpServers: hostOptions?.frozenAcpMcpServers,
                  frozenAcpMcpCurrentness: hostOptions?.frozenAcpMcpCurrentness,
                },
                nativePreferences: {
                  executionPreferences: hostOptions?.executionPreferences,
                  reasoningEffortOverride: hostOptions?.reasoningEffortOverride,
                  requiredTools: hostOptions?.requiredTools,
                  nativeSessionBinding: hostOptions?.nativeSessionBinding,
                },
                nativeAcpRegistration: nativeAcpFacts(hostOptions),
                registeredAcpLaunch: hostOptions?.registeredAcpLaunch,
                ...(hostOptions?.agyAcpRecovery
                  ? {
                      nativeHistory: {
                        authority: hostOptions.agyAcpRecovery,
                        hostSessionId: hostOptions.hostSessionId,
                      },
                    }
                  : {}),
                nativeInteraction: {
                  runtimeInteractionPort: hostOptions?.runtimeInteractionPort,
                  auditContext: hostOptions?.auditContext,
                },
                hasNonTextContent: hostOptions?.contentBlocks?.some((block) => block.type !== 'text'),
                toolExecutionPolicy: hostOptions?.toolExecutionPolicy,
                ...(nativeLaunch ? { nativeLaunch } : {}),
              },
            )
          : await invoke('openSession', params, signal, {
              ...scope,
              instructions: effectiveInstructions,
              recordNativeBinding(binding) {
                hostBinding = binding;
              },
              ...(hostOptions === undefined ? {} : { hostOptions }),
              ...(request === undefined
                ? {}
                : { resumeNativeSessionId: request.nativeSessionId, resumePolicy: request.onUnavailable }),
            });
        const result = agentAdapterOpenResultSchema.safeParse(reply);
        if (!result.success) protocolError();
        return result.data;
      };
      const first = await open(resume);
      if (
        options.restoreHistoryOnIdentityChange &&
        requestedResume?.onUnavailable === 'start_new' &&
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
      const bindsBeforeTurn = !hostAcpCompatibility || nativeId !== undefined;
      if (
        fallback
          ? nativeId === fallback.previousSessionId
          : resume && bindsBeforeTurn && nativeId !== resume.nativeSessionId
      )
        return { ok: false, code: 'resume_unavailable', reason: 'Agent adapter returned an unexpected session' };
      if (hostBinding && hostBinding.cliSessionId !== nativeId) protocolError();
      bindings.set(sessionId, {
        nativeId,
        hostBinding,
        scope: fallbackInstructions === undefined ? scope : { ...scope, instructions: fallbackInstructions },
        inputAvailable: result.inputAvailable,
        ...(hostAcpCompatibility ? { exactResume: resume?.onUnavailable === 'fail' } : {}),
        ...(fallback ? { rejectedNativeId: fallback.previousSessionId } : {}),
      });
      return { ...result, ...(fallback ? { resumeFallback: fallback } : {}) };
    },
    async startTurn(sessionId, input, signal) {
      const binding = bindings.get(sessionId);
      if (!binding) return { ok: false, code: 'session_unavailable' };
      if (!portable && input.hostOptions?.workingDirectory && input.hostOptions.workingDirectory !== binding.scope.cwd)
        return { ok: false, code: 'session_unavailable', reason: 'Agent session working directory changed' };
      const previousAccount = binding.scope.executionAccount;
      const currentAccount = input.hostOptions?.executionAccount;
      if (
        !portable &&
        (previousAccount?.accountRef !== currentAccount?.accountRef ||
          previousAccount?.authType !== currentAccount?.authType ||
          previousAccount?.accountRevision !== currentAccount?.accountRevision ||
          previousAccount?.credentialVersion !== currentAccount?.credentialVersion)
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
      let nativeExitDetail: NativeExitDetail | undefined;
      let nativeExitLogged = false;
      const logNativeExitOnce = (detail: NativeExitDetail) => {
        if (nativeExitLogged || signal.aborted) return;
        nativeExitLogged = logNativeExitDiagnostic(detail);
      };
      let nativeUsage: NativeContextUsage | undefined;
      let nativeServedModel: NativeServedModel | undefined;
      let acpResumeFallback: { from: string; to: string } | undefined;
      let acpFallbackUsed = false;
      let acpStopUnconfirmed = false;
      const launch: { rejection?: HostProviderLaunchRejected } = {};
      const liveness =
        options.nativeLivenessWarnings && input.hostOptions?.livenessProbe
          ? createNativeLivenessStream(signal)
          : undefined;
      const { hostOptions } = input;
      const preferences = hostOptions?.executionPreferences;
      const signatureRole =
        options.nativeOutputSignatureRole && catRegistry.tryGet(options.nativeOutputSignatureRole)?.config;
      const nativeSignatureProfile = signatureRole
        ? {
            roleId: signatureRole.id,
            name: signatureRole.nickname?.trim() || signatureRole.displayName,
            aliases: [signatureRole.displayName, signatureRole.name],
            model: preferences?.model ?? binding.scope.model,
          }
        : undefined;
      const params = {
        sessionId,
        invocationId: turn.invocationId,
        prompt,
        ...(options.requiredToolsPreflight && input.invocation.requiredTools
          ? { requiredTools: input.invocation.requiredTools }
          : {}),
        ...(nativeSignatureProfile ? { nativeSignatureProfile } : {}),
      };
      const exactAcpResume = binding.exactResume || hostOptions?.requireExactResume === true;
      delete binding.exactResume;
      const liveModel = portable && applies()?.model === 'live';
      const liveEffort = portable && applies()?.options === 'live';
      const effort =
        liveEffort && preferences
          ? resolveCliEffortOverride(
              preferences.clientId,
              preferences.model,
              preferences.effort,
              hostOptions?.reasoningEffortOverride,
            ).effective
          : undefined;
      const initialDeliveryId =
        portable?.negotiatesInitialReadReceipt &&
        supportsInput(sessionId) &&
        description?.input?.readReceipt &&
        description.input.initialReadReceipt
          ? randomUUID()
          : undefined;
      const initialInputRead = initialDeliveryId ? deferred<number>() : undefined;
      const nativeGeneratedImages = new Map<string, RichMediaGalleryBlock>();
      const prepare = hostOptions?.beforeProviderLaunch;
      const openedEffort = binding.scope.config?.effort;
      const portableRef = portable?.portableRef;
      const preparedRuntime = portable?.preparedInputRuntime;
      let onNativeBound: ((nativeSessionId: string) => Promise<void>) | undefined;
      const workerTurn =
        portableRef && prepare
          ? (nativeInstructions: string | undefined, facts?: Omit<PreparedInput, 'nativeInstructions'>) =>
              prepare({
                v: 1,
                message: { body: prompt + (facts?.promptSuffix ?? '') },
                nativeInstructions: [
                  ...(nativeInstructions
                    ? [{ body: nativeInstructions, ...(facts && { injectionDecision: 'native_l0_compiled' as const }) }]
                    : []),
                  ...(facts?.appendInstructions
                    ? [{ body: facts.appendInstructions, injectionDecision: 'route_append_system_prompt' as const }]
                    : []),
                ],
                runtime: {
                  ...(preparedRuntime ?? { provider: portableRef, carrier: 'worker', protocol: 'agent-adapter-v2' }),
                  model: facts?.nativeModel ?? ((liveModel ? preferences?.model : binding.scope.model) || undefined),
                  reasoningEffort:
                    facts?.nativeEffort ??
                    ((liveEffort ? effort : typeof openedEffort === 'string' ? openedEffort : undefined) || undefined),
                  ...(facts?.readOnly || input.invocation.toolExecutionPolicy?.mode === 'read_only'
                    ? { toolExecutionPolicy: 'read_only' as const }
                    : {}),
                },
                tools: facts?.declaredServerNames
                  ? {
                      finalSurface: 'declared_only',
                      declaredServerNames: facts.declaredServerNames,
                      catCafeSchemas: [],
                    }
                  : { finalSurface: 'unknown' },
                providerNativeVisibility: preparedRuntime ? 'unknown' : 'unsupported',
              })
          : undefined;
      const staged = portable?.recordsPreparedInput?.(
        input.invocation.toolExecutionPolicy?.mode === 'read_only' ? 'read_only' : 'normal',
      );
      const anchor = hostOptions?.recoveryAnchor;
      const audit = hostOptions?.auditContext;
      const nativeSessionId = binding.nativeId;
      const activeWork =
        portable &&
        options.acceptsNativeCompaction &&
        nativeSessionId &&
        prepare &&
        anchor?.invocationId === turn.invocationId &&
        audit?.invocationId === turn.invocationId &&
        audit.threadId === anchor.threadId &&
        !hostOptions?.liveCompanion &&
        !hostOptions?.boundedWatcher &&
        !hostOptions?.panelWatcher &&
        !hostOptions?.memoryCuration
          ? createActiveWorkContinuationRecorder({
              anchor,
              nativeSessionId,
              record: prepare,
              async assertCurrent() {
                signal?.throwIfAborted();
                lifetime.throwIfAborted();
                await hostOptions?.assertSessionBindingCurrent?.();
                if (bindings.get(sessionId) !== binding || binding.nativeId !== nativeSessionId)
                  throw new HostProviderLaunchRejected('Compaction continuation lost its admitted session');
              },
            })
          : undefined;
      const nativeWindow =
        hostOptions?.contextNativeWindowTokens === undefined
          ? hostOptions?.contextCapacity?.windowTokens
          : hostOptions.contextNativeWindowTokens;
      const nativePreferences = hostOptions?.executionPreferences;
      const nativeLaunch =
        portable &&
        projectNativeLaunch(
          portable.catId,
          activeWork ? { ...hostOptions, beforeProviderLaunch: activeWork.recordInitial } : hostOptions,
          options.requiredToolsPreflight,
          portable.acceptsNativeImages,
          portable.acceptsScopedMemberMcp,
          portable.ignoresNativeCliConfig,
          portable.hasNativeLaunchPlan,
        );
      const stream = await (portable
        ? portable.invoke(
            'startTurn',
            {
              ...params,
              ...(initialDeliveryId ? { initialDeliveryId } : {}),
              ...(liveModel ? { model: preferences?.model } : {}),
              ...(liveEffort ? { effort } : {}),
            },
            liveness?.workerSignal ?? signal,
            {
              action: 'startTurn',
              ...(portable.acceptsScopedMemberMcp
                ? {
                    scopedMemberLaunch: captureScopedMemberLaunch(
                      {
                        scopedMemberLaunch: hostOptions?.pluginNativeLaunch,
                        toolExecutionPolicy: input.invocation.toolExecutionPolicy,
                        systemPrompt: hostOptions?.systemPrompt,
                        contentBlocks: hostOptions?.contentBlocks,
                        liveCompanion: hostOptions?.liveCompanion,
                      },
                      hostOptions?.workingDirectory ?? binding.scope.cwd,
                    ),
                  }
                : {}),
              roleId: portable.catId,
              model: liveModel ? preferences?.model : binding.scope.model,
              nativeSessionId: binding.nativeId,
              ...(activeWork ? { prepareActiveWorkContinuation: activeWork.prepare } : {}),
              ...(portable.declaresRemoteHttp
                ? {
                    roleId: portable.catId,
                    beforeRemoteLaunch: prepare,
                    onRemoteExecutionDispatched: hostOptions?.onRemoteExecutionDispatched,
                  }
                : {}),
              ...(staged && (workerTurn || preparedRuntime)
                ? { recordPreparedWorkerTurn: workerTurn ?? (async () => {}) }
                : workerTurn
                  ? { prepareWorkerTurn: () => workerTurn(binding.scope.instructions) }
                  : {}),
              onNativeBound(listener) {
                onNativeBound = listener;
              },
              recordCompactionCarrier: hostOptions?.recordCompactionCarrier,
              parentSpan: hostOptions?.parentSpan,
              livenessProbe: hostOptions?.livenessProbe,
              onLivenessWarning: liveness?.report,
              cwd: hostOptions?.workingDirectory ?? binding.scope.cwd,
              invocationId: turn.invocationId,
              executionAccount: hostOptions?.executionAccount,
              accountEnv: hostOptions?.accountEnv,
              profileOwner: hostOptions?.auditContext,
              profileProjectRoot: hostOptions?.executionAccountProjectRoot,
              nativeFileAccount: hostOptions?.nativeFileAccount,
              nativeAccountHome: hostOptions?.nativeAccountHome,
              assertSessionBindingCurrent: hostOptions?.assertSessionBindingCurrent,
              instructions: binding.scope.instructions,
              nativeMcp: {
                callbackEnv: hostOptions?.callbackEnv,
                frozenNativeMcpConfig: hostOptions?.frozenNativeMcpConfig,
                frozenAcpMcpServers: hostOptions?.frozenAcpMcpServers,
                frozenAcpMcpCurrentness: hostOptions?.frozenAcpMcpCurrentness,
              },
              nativePreferences: {
                executionPreferences: hostOptions?.executionPreferences,
                reasoningEffortOverride: hostOptions?.reasoningEffortOverride,
                requiredTools: hostOptions?.requiredTools,
                nativeSessionBinding: hostOptions?.nativeSessionBinding,
              },
              nativeSettings: {
                systemPrompt: hostOptions?.systemPrompt,
                cliConfigArgs: hostOptions?.cliConfigArgs,
                contextWindowTokens: nativeWindow,
                autoCompactTokenLimit:
                  nativeWindow && nativeWindow > 0 ? deriveAutoCompactTokenLimit(nativeWindow) : undefined,
                nativeReasoningEffort: nativePreferences
                  ? resolveCliEffortOverride(
                      nativePreferences.clientId,
                      nativePreferences.model ?? '',
                      nativePreferences.effort ?? '',
                      hostOptions?.reasoningEffortOverride,
                    ).effective
                  : undefined,
                nativePolicy: hostOptions?.codexLaunchPolicy,
                serviceTier: nativePreferences
                  ? (resolveCodexSpeed({
                      clientId: nativePreferences.clientId,
                      authType: hostOptions?.executionAccount?.authType,
                      model: liveModel ? preferences?.model : binding.scope.model,
                      memberDefault: hostOptions?.requestedServiceTier,
                    }).requested ?? undefined)
                  : undefined,
                accountWorkspaceId: hostOptions?.codexAccountLaunch?.identity?.workspaceId,
              },
              nativeAcpRegistration: nativeAcpFacts(hostOptions),
              registeredAcpLaunch: hostOptions?.registeredAcpLaunch,
              ...(hostOptions?.agyAcpRecovery
                ? {
                    nativeHistory: { authority: hostOptions.agyAcpRecovery, hostSessionId: hostOptions.hostSessionId },
                  }
                : {}),
              nativeInteraction: {
                runtimeInteractionPort: hostOptions?.runtimeInteractionPort,
                auditContext: hostOptions?.auditContext,
              },
              hasNonTextContent: hostOptions?.contentBlocks?.some((block) => block.type !== 'text'),
              toolExecutionPolicy: input.invocation.toolExecutionPolicy,
              recordNativeServedModel(facts) {
                nativeServedModel = facts;
              },
              recordNativeGeneratedImage(block) {
                nativeGeneratedImages.set(block.id, block);
              },
              generatedImageUploadDir: hostOptions?.uploadDir,
              recordNativeExitDetail(detail) {
                if (!nativeExitDetail?.cliDiagnostics || detail.cliDiagnostics) nativeExitDetail = detail;
                logNativeExitOnce(detail);
              },
              ...(nativeLaunch ? { nativeLaunch } : {}),
            },
          )
        : invoke('startTurn', params, liveness?.workerSignal ?? signal, {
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
              logNativeExitOnce(detail);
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
            ...(hostAcpCompatibility
              ? {
                  recordAcpResumeFallback(from: string, to: string) {
                    if (exactAcpResume || acpResumeFallback || acpFallbackUsed) protocolError();
                    acpResumeFallback = { from, to };
                  },
                  recordAcpStopUnconfirmed() {
                    acpStopUnconfirmed = true;
                  },
                }
              : {}),
            ...(hostOptions === undefined ? {} : { hostOptions }),
            ...(binding.nativeId === undefined ? {} : { nativeSessionId: binding.nativeId }),
            prompt,
          })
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
        {
          nativeBinding: onNativeBound,
          ...(options.acceptsNativeTurnEvidence ? { nativeEvidenceCurrent: () => !signal?.aborted } : {}),
          ...(hostAcpCompatibility
            ? {
                takeAcpResumeFallback(from: string, to: string) {
                  if (acpResumeFallback?.from !== from || acpResumeFallback.to !== to) return false;
                  acpFallbackUsed = true;
                  acpResumeFallback = undefined;
                  return true;
                },
                acpStopUnconfirmed: () => acpStopUnconfirmed,
              }
            : {}),
          readNativeUsage:
            options.nativeContextUsage && !options.nativeContextFromArtifact
              ? () => (signal?.aborted ? undefined : nativeUsage)
              : undefined,
          readNativeServedModel: () => (signal?.aborted ? undefined : nativeServedModel),
          readNativeGeneratedImages: portable
            ? () => (signal?.aborted ? [] : nativeGeneratedImages.values())
            : undefined,
          initialReceipt:
            initialDeliveryId && initialInputRead
              ? {
                  deliveryId: initialDeliveryId,
                  acknowledge() {
                    if (!signal?.aborted) initialInputRead.resolve(Date.now());
                  },
                }
              : undefined,
        },
      );
      return {
        ok: true,
        turn,
        ...(initialInputRead ? { initialInputRead: initialInputRead.promise } : {}),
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
      if (!portable) bindings.delete(sessionId);
      const result = agentAdapterReleaseResultSchema.safeParse(
        await invoke('release', { sessionId, reason }, undefined, binding?.scope),
      );
      if (!result.success) protocolError();
      if (portable && result.data.ok) bindings.delete(sessionId);
      return result.data;
    },
    async input(sessionId, expected, { deliveryId, text, images, messageIds, force }) {
      const binding = bindings.get(sessionId);
      if (!options.declaresInput || (portable && force && !description?.input?.steer)) return { status: 'unsupported' };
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
