import type {
  AgentSessionEvent,
  AgentSessionProvider,
  OpenSessionInput,
  TurnInput,
  TurnRef,
} from '../../../cats/services/agents/session-contract/types.js';
import { ExternalPluginRuntimeError } from '../../external-runtime/types.js';
import { agentAdapterDescription } from './agent-adapter-contract.js';
import {
  agentAdapterCancelResultSchema,
  agentAdapterEventSchema,
  agentAdapterInputResultSchema,
  agentAdapterOpenResultSchema,
  agentAdapterReleaseResultSchema,
} from './agent-adapter-session-wire.js';

type SessionOperation = 'describe' | 'openSession' | 'startTurn' | 'input' | 'cancel' | 'release';
type HostOptions = NonNullable<OpenSessionInput['hostOptions']>;
function projectNativeLaunch(catId: string | undefined, options: HostOptions | undefined) {
  if (!catId || !options) return;
  const clientId = options.executionPreferences?.clientId;
  const mode = options.toolExecutionPolicy?.mode;
  const memoryCuration = options.memoryCuration
    ? { purpose: options.memoryCuration, audit: options.auditContext, callbackEnv: options.callbackEnv }
    : undefined;
  const watcher =
    mode === 'watcher' || mode === 'watcher_panel'
      ? ({
          mode,
          bounded: options.boundedWatcher,
          audit: options.auditContext,
          callbackEnv: options.callbackEnv,
        } as const)
      : undefined;
  if (
    !watcher &&
    !memoryCuration &&
    !options.codexAccountLaunch &&
    !options.codexOrdinaryNativeProfile &&
    clientId !== 'anthropic' &&
    clientId !== 'opencode'
  )
    return;
  return {
    catId,
    ...(watcher ? { watcher } : {}),
    ...(memoryCuration ? { memoryCuration } : {}),
    descriptor: options.codexAccountLaunch,
    ...(options.codexOrdinaryNativeProfile
      ? {
          codexOrdinary: {
            profile: options.codexOrdinaryNativeProfile,
            mcp: options.frozenCodexMcpInput,
            policy: options.codexLaunchPolicy,
            callbackEnv: options.callbackEnv,
            audit: options.auditContext,
            interactionPort: options.runtimeInteractionPort,
            resolveEntrustedWorkTaskRef: options.resolveEntrustedWorkTaskRef,
          },
        }
      : {}),
    durableSessionId: options.hostSessionId,
    projectRoot: options.executionAccountProjectRoot,
    credentialVersion: options.codexGatewayCredentialVersion,
    ...(options.codexImportedHistory ? { codexImportedHistory: options.codexImportedHistory } : {}),
    workingDirectory: options.workingDirectory,
    executionPreferences: options.executionPreferences,
    ...(clientId === 'opencode' && options.callbackEnv?.CAT_CAFE_OC_INSTRUCTIONS_ONLY === '1'
      ? { openCodeInstructionsConfig: options.callbackEnv.OPENCODE_CONFIG }
      : {}),
    ...(clientId === 'anthropic' && options.executionPreferences?.nativeAuthentication
      ? {
          claudeNativeProfile: {
            callbackEnv: options.callbackEnv,
            frozenL0Input: options.frozenL0Input,
            frozenNativeMcpConfig: options.frozenNativeMcpConfig,
            systemPrompt: options.systemPrompt,
            compactionPlan: options.compactionLaunchPlan?.ready ? options.compactionLaunchPlan : undefined,
          },
        }
      : {}),
    reasoningEffortOverride: options.reasoningEffortOverride,
    beforeProviderLaunch: options.beforeProviderLaunch,
    ...(options.assertSessionBindingCurrent
      ? { assertSessionBindingCurrent: options.assertSessionBindingCurrent }
      : {}),
    unsupportedFeatures: Boolean(
      options.pluginNativeLaunch ||
        (memoryCuration && (mode !== 'read_only' || options.runtimeInteractionPort || options.frozenCodexMcpInput)) ||
        (options.boundedWatcher && mode !== 'watcher') ||
        options.liveCompanion ||
        options.requiredTools?.length ||
        options.cliConfigArgs?.length ||
        options.contentBlocks?.some((block) => block.type !== 'text'),
    ),
  };
}
/** Launch inputs for the trusted Host resolver. These never become module invocation parameters. */
export type AgentAdapterV2HostContext = Pick<HostOptions, 'executionAccount' | 'accountEnv' | 'toolExecutionPolicy'> & {
  nativeLaunch?: ReturnType<typeof projectNativeLaunch>;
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
        recordNativeExitDetail?: (detail: { code?: string; message: string }) => void;
      }
    | { action: 'catalog'; cwd: string; command: string; invocationId?: never; requestedNativeSessionId?: never }
  );
type Invoke = (
  action: SessionOperation,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  hostContext?: AgentAdapterV2HostContext,
) => Promise<unknown>;

export function createAgentAdapterSessionProvider(
  invoke: Invoke,
  lifetime: AbortSignal,
  declaresInput: boolean,
  catId?: string,
  portableRef?: string,
): AgentSessionProvider {
  const bindings = new Map<string, { nativeId?: string; instructions: string; model?: string; effort?: string }>();
  let description: ReturnType<typeof agentAdapterDescription.parse> | undefined;
  async function* readEvents(
    stream: AsyncIterable<unknown>,
    sessionId: string,
    turn: TurnRef,
    readNativeExitDetail: () => { code?: string; message: string } | undefined,
  ): AsyncIterable<AgentSessionEvent> {
    let seq = 0;
    let emittedTerminalError = false;
    for await (const raw of stream) {
      lifetime.throwIfAborted();
      const event = agentAdapterEventSchema.parse(raw);
      if (event.type === 'input_read' && !(declaresInput && description?.input?.readReceipt))
        throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', 'Agent adapter did not declare input receipts');
      if (event.type === 'native_bound') {
        const existing = bindings.get(sessionId);
        if (!existing || (existing.nativeId !== undefined && existing.nativeId !== event.nativeSessionId))
          throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', 'Agent adapter changed its native session');
        existing.nativeId = event.nativeSessionId;
        yield { ...event, scope: 'session', sessionId, seq: ++seq };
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
        yield { ...event, scope: 'turn', sessionId, turn, seq: ++seq };
        if (event.type === 'done') return;
      }
    }
  }
  return {
    requiresExactSavedResume: () => true,
    usesExecutionPreferences: true,
    requiresReopenForExecutionPreferences(previous, next) {
      return (
        (previous?.model !== next?.model && description?.applies?.model !== 'live') ||
        (previous?.effort !== next?.effort && description?.applies?.options !== 'live')
      );
    },
    async openSession({ sessionId, cwd, instructions, model, config, resume, hostOptions }, signal) {
      description ??= agentAdapterDescription.parse(await invoke('describe', {}, signal));
      const nativeLaunch = projectNativeLaunch(catId, hostOptions);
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
          },
          signal,
          {
            action: 'openSession',
            cwd,
            invocationId: hostOptions?.invocationId,
            ...(resume ? { requestedNativeSessionId: resume.nativeSessionId } : {}),
            executionAccount: hostOptions?.executionAccount,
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
      });
      return result;
    },
    async startTurn(sessionId, input, signal) {
      const opened = bindings.get(sessionId);
      if (!opened) return { ok: false, code: 'session_unavailable' };
      if (input.prompt.kind !== 'frozen')
        return { ok: false, code: 'failed', reason: 'continuity_preflight_unsupported' };
      const turn = { invocationId: input.invocation.invocationId };
      const { hostOptions } = input;
      const nativeLaunch = projectNativeLaunch(catId, hostOptions);
      const preferences = hostOptions?.executionPreferences;
      const body = input.prompt.text;
      const prepare = hostOptions?.beforeProviderLaunch;
      let nativeExitDetail: { code?: string; message: string } | undefined;
      const stream = (await invoke(
        'startTurn',
        {
          sessionId,
          invocationId: turn.invocationId,
          prompt: body,
          ...(description?.applies?.model === 'live' ? { model: preferences?.model } : {}),
          ...(description?.applies?.options === 'live' ? { effort: preferences?.effort } : {}),
        },
        signal,
        {
          action: 'startTurn',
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
                      reasoningEffort:
                        (description?.applies?.options === 'live' ? preferences?.effort : opened.effort) || undefined,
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
          recordNativeExitDetail(detail) {
            nativeExitDetail = detail;
          },
          ...(nativeLaunch ? { nativeLaunch } : {}),
        },
      )) as AsyncIterable<unknown> | undefined;
      if (typeof stream?.[Symbol.asyncIterator] !== 'function')
        throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', 'Agent adapter must return an event stream');
      return { ok: true, turn, events: readEvents(stream, sessionId, turn, () => (signal?.aborted ? undefined : nativeExitDetail)) };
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
      if (!declaresInput || (force && description?.input?.steer !== true)) return { status: 'unsupported' };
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
    capabilities() {
      return {
        input: declaresInput ? 'supported' : 'unsupported',
        ...(declaresInput && description?.input?.steer ? { steer: 'supported' as const } : {}),
        inputReadReceipt: declaresInput && description?.input?.readReceipt ? 'supported' : 'unsupported',
        inspectInput: 'unsupported',
        cancelTurn: 'supported',
        compact: 'unsupported',
        observesCompaction: false,
        continuityEvidence: 'none',
      };
    },
  };
}
