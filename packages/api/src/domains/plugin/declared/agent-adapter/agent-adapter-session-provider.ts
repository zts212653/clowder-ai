import { randomUUID } from 'node:crypto';
import { resolveCliEffortOverride } from '@cat-cafe/shared';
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
import { projectNativeLaunch } from './project-agent-native-launch.js';

type SessionOperation = 'describe' | 'openSession' | 'startTurn' | 'input' | 'cancel' | 'release';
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
      }
    | {
        action: 'catalog';
        cwd: string;
        command: string;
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
  { declaresRemoteHttp = false, declaresProviderSummary = false, negotiatesInitialReadReceipt = false } = {},
): AgentSessionProvider {
  const bindings = new Map<string, { nativeId?: string; instructions: string; model?: string; effort?: string }>();
  let description: ReturnType<typeof agentAdapterDescription.parse> | undefined;
  async function* readEvents(
    stream: AsyncIterable<unknown>,
    sessionId: string,
    turn: TurnRef,
    readNativeExitDetail: () => { code?: string; message: string } | undefined,
    readNativeServedModel: () => NativeServedModel | undefined,
    initialReceipt?: { deliveryId: string; acknowledge: () => void },
  ): AsyncIterable<AgentSessionEvent> {
    let seq = 0;
    let emittedTerminalError = false;
    for await (const raw of stream) {
      lifetime.throwIfAborted();
      const event = agentAdapterEventSchema.parse(raw);
      if (event.type === 'provider_summary' && !declaresProviderSummary)
        throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', 'Agent adapter did not declare provider summaries');
      if (event.type === 'input_read' && !(declaresInput && description?.input?.readReceipt))
        throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', 'Agent adapter did not declare input receipts');
      if (event.type === 'input_read' && initialReceipt && event.deliveryId === initialReceipt.deliveryId) {
        initialReceipt.acknowledge();
        continue;
      }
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
      const body = input.prompt.text;
      const prepare = hostOptions?.beforeProviderLaunch;
      let nativeExitDetail: { code?: string; message: string } | undefined;
      let nativeServedModel: NativeServedModel | undefined;
      const initialDeliveryId =
        negotiatesInitialReadReceipt &&
        declaresInput &&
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
