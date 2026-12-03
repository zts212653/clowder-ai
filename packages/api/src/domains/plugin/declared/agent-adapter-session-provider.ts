import { resolveCliEffortOverride } from '@cat-cafe/shared';
import type {
  AgentSessionEvent,
  AgentSessionProvider,
  TurnRef,
} from '../../cats/services/agents/session-contract/types.js';
import { ExternalPluginRuntimeError } from '../external-runtime/types.js';
import { agentAdapterDescription } from './agent-adapter-contract.js';
import {
  agentAdapterCancelResultSchema,
  agentAdapterEventSchema,
  agentAdapterOpenResultSchema,
  agentAdapterReleaseResultSchema,
} from './agent-adapter-session-wire.js';

type SessionOperation = 'describe' | 'openSession' | 'startTurn' | 'cancel' | 'release';
type Invoke = (action: SessionOperation, params: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;

export function createAgentAdapterSessionProvider(invoke: Invoke, lifetime: AbortSignal): AgentSessionProvider {
  const bindings = new Map<string, string | undefined>();
  let description: ReturnType<typeof agentAdapterDescription.parse> | undefined;
  async function* readEvents(
    stream: AsyncIterable<unknown>,
    sessionId: string,
    turn: TurnRef,
  ): AsyncIterable<AgentSessionEvent> {
    let seq = 0;
    for await (const raw of stream) {
      lifetime.throwIfAborted();
      const event = agentAdapterEventSchema.parse(raw);
      if (event.type === 'native_bound') {
        const existing = bindings.get(sessionId);
        if (existing !== undefined && existing !== event.nativeSessionId)
          throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', 'Agent adapter changed its native session');
        bindings.set(sessionId, event.nativeSessionId);
        yield { ...event, scope: 'session', sessionId, seq: ++seq };
      } else {
        yield { ...event, scope: 'turn', sessionId, turn, seq: ++seq };
        if (event.type === 'done') return;
      }
    }
  }
  return {
    usesExecutionPreferences: true,
    requiresReopenForExecutionPreferences(previous, next) {
      return (
        (previous?.model !== next?.model && description?.applies?.model !== 'live') ||
        (previous?.effort !== next?.effort && description?.applies?.options !== 'live')
      );
    },
    async openSession({ sessionId, cwd, instructions, model, config, resume }, signal) {
      description ??= agentAdapterDescription.parse(await invoke('describe', {}, signal));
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
        ),
      );
      if (!result.ok) return result;
      const nativeId = result.binding.state === 'bound' ? result.binding.nativeSessionId : undefined;
      if (resume && nativeId !== resume.nativeSessionId)
        return { ok: false, code: 'resume_unavailable', reason: 'Agent adapter returned an unexpected session' };
      bindings.set(sessionId, nativeId);
      return result;
    },
    async startTurn(sessionId, input, signal) {
      if (!bindings.has(sessionId)) return { ok: false, code: 'session_unavailable' };
      if (input.prompt.kind !== 'frozen')
        return { ok: false, code: 'failed', reason: 'continuity_preflight_unsupported' };
      const turn = { invocationId: input.invocation.invocationId };
      const preferences = input.hostOptions?.executionPreferences;
      const liveEffort = description?.applies?.options === 'live';
      const effort =
        liveEffort && preferences
          ? resolveCliEffortOverride(
              preferences.clientId,
              preferences.model,
              preferences.effort,
              input.hostOptions?.reasoningEffortOverride,
            ).effective
          : undefined;
      const stream = (await invoke(
        'startTurn',
        {
          sessionId,
          invocationId: turn.invocationId,
          prompt: input.prompt.text,
          ...(description?.applies?.model === 'live' ? { model: preferences?.model } : {}),
          ...(liveEffort ? { effort } : {}),
        },
        signal,
      )) as AsyncIterable<unknown> | undefined;
      if (typeof stream?.[Symbol.asyncIterator] !== 'function')
        throw new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', 'Agent adapter must return an event stream');
      return { ok: true, turn, events: readEvents(stream, sessionId, turn) };
    },
    async cancelTurn(sessionId, expected, reason) {
      return agentAdapterCancelResultSchema.parse(
        await invoke('cancel', { sessionId, invocationId: expected.invocationId, reason }),
      );
    },
    async release(sessionId, reason) {
      bindings.delete(sessionId);
      return agentAdapterReleaseResultSchema.parse(await invoke('release', { sessionId, reason }));
    },
    async input() {
      return { status: 'unsupported' };
    },
    capabilities() {
      return {
        input: 'unsupported',
        inputReadReceipt: 'unsupported',
        inspectInput: 'unsupported',
        cancelTurn: 'supported',
        compact: 'unsupported',
        observesCompaction: false,
        continuityEvidence: 'none',
      };
    },
  };
}
