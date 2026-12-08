import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { type AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { createModuleLogger } from '../../../../infrastructure/logger.js';
import {
  type AcpClient,
  AcpProtocolError,
  AcpSessionCancelledError,
  AcpStreamIdleError,
} from '../../../cats/services/agents/providers/acp/AcpClient.js';
import { resolveSessionOption } from '../../../cats/services/agents/providers/acp/session-configuration.js';
import type { AcpMcpServer } from '../../../cats/services/agents/providers/acp/types.js';
import { watchAgentSessionFile } from './agent-acp-terminal-ledger.js';

const log = createModuleLogger('plugin/agent-adapter-acp');

type AcpRuntime = NonNullable<AgentAdapterNativeRuntime['acp']>;
type AcpFrame = Awaited<ReturnType<AcpRuntime['prompt']>> extends AsyncIterable<infer Frame> ? Frame : never;
type PromptFailure = Pick<Extract<AcpFrame, { kind: 'terminal' }>, 'errorCode' | 'errorMessage'>;
type NativeClient = Pick<
  AcpClient,
  | 'newSession'
  | 'resumeSession'
  | 'promptStream'
  | 'hasPromptFinalResponse'
  | 'isSafeForSingleFlightReuse'
  | 'agentCapabilities'
  | 'pid'
  | 'cancelSession'
  | 'closeSession'
  | 'setSessionConfigOption'
  | 'close'
> &
  Partial<Pick<AcpClient, 'spawnContext'>>;

type Session = {
  client: NativeClient;
  nativeId: string;
  cwd: string;
  startup: Parameters<AcpRuntime['open']>[0]['startup'];
  configurationScope?: string;
  configOptions?: unknown;
  mcpServers?: readonly AcpMcpServer[];
};

type ExactMcpRefresh = { nativeSessionId: string; mcpServers: readonly AcpMcpServer[] };

/** The launch grant initializes a client using the selected account, cwd and validated startup files. */
export function createAgentAdapterAcpRuntime(
  createClient: (
    input: Parameters<AcpRuntime['open']>[0],
    signal: AbortSignal,
  ) => Promise<{
    client: NativeClient;
    cwd: string;
    configurationScope?: string;
    mcpServers?: readonly AcpMcpServer[];
    openSession?: () => Promise<{ sessionId: string; configOptions?: unknown }>;
  }>,
  activation: AbortSignal,
  describeResumeFailure?: (error: AcpProtocolError) => string | undefined,
  onSettledIdle?: (hostSessionId: string, error: AcpStreamIdleError) => void,
  describePromptFailure?: (error: AcpProtocolError) => PromptFailure,
) {
  const sessions = new Map<string, Session>();
  const release = async (hostSessionId: string) => {
    const session = sessions.get(hostSessionId);
    if (!session) return;
    sessions.delete(hostSessionId);
    try {
      await session.client.closeSession(session.nativeId);
    } finally {
      await session.client.close();
    }
  };
  addAbortListener(activation, () => {
    const previous = [...sessions.values()];
    sessions.clear();
    void Promise.allSettled(previous.map(({ client }) => client.close()));
  });
  const open = async (
    input: Parameters<AcpRuntime['open']>[0],
    signal: AbortSignal,
    requireExactResume = false,
  ): ReturnType<AcpRuntime['open']> => {
    const scope = AbortSignal.any([activation, signal]);
    scope.throwIfAborted();
    if (sessions.has(input.hostSessionId)) return { ok: false, code: 'failed' };
    const { client, cwd, openSession, configurationScope, mcpServers } = await createClient(input, scope);
    const close = addAbortListener(scope, () => {
      void client.close().catch(() => {});
    });
    let opened = false;
    let preserveResumeRejection = false;
    try {
      scope.throwIfAborted();
      const native = openSession
        ? await openSession()
        : input.resumeNativeSessionId
          ? await client.resumeSession(input.resumeNativeSessionId, cwd, [])
          : await client.newSession(cwd, []);
      scope.throwIfAborted();
      if (!native.sessionId || (input.resumeNativeSessionId && native.sessionId !== input.resumeNativeSessionId))
        return { ok: false, code: input.resumeNativeSessionId ? 'resume_unavailable' : 'failed' };
      sessions.set(input.hostSessionId, {
        client,
        nativeId: native.sessionId,
        cwd,
        startup: input.startup,
        configurationScope,
        configOptions: native.configOptions,
        mcpServers,
      });
      opened = true;
      return { ok: true, nativeSessionId: native.sessionId };
    } catch (error) {
      scope.throwIfAborted();
      if (input.resumeNativeSessionId && error instanceof AcpProtocolError) {
        const reason = describeResumeFailure?.(error);
        preserveResumeRejection = requireExactResume;
        return reason ? { ok: false, code: 'failed', reason } : { ok: false, code: 'resume_unavailable' };
      }
      throw error;
    } finally {
      close[Symbol.dispose]();
      if (!opened) {
        await client.close().catch((err) => {
          if (!preserveResumeRejection) throw err;
          log.warn({ err, pid: client.pid }, 'ACP process exit not confirmed after exact resume rejection');
        });
        if (preserveResumeRejection) scope.throwIfAborted();
      }
    }
  };
  async function reloadWithMcp(
    hostSessionId: string,
    signal: AbortSignal,
    refresh: ExactMcpRefresh,
    previous?: Session,
  ) {
    if (previous) {
      // Finish retiring the old client before loading its conversation with the new tools.
      await previous.client.close();
      sessions.delete(hostSessionId);
    }
    const reopened = await open({ hostSessionId, resumeNativeSessionId: refresh.nativeSessionId }, signal, true);
    const session = reopened.ok ? sessions.get(hostSessionId) : undefined;
    if (!session) throw new Error((!reopened.ok && reopened.reason) || 'Native ACP session is unavailable');
    return session;
  }

  async function ready(hostSessionId: string, signal: AbortSignal, refresh?: ExactMcpRefresh) {
    signal.throwIfAborted();
    let session = sessions.get(hostSessionId);
    if (refresh && (!session || !isDeepStrictEqual(session.mcpServers, refresh.mcpServers)))
      return reloadWithMcp(hostSessionId, signal, refresh, session);
    if (session && !session.client.isSafeForSingleFlightReuse) {
      // ACP updates carry only the session ID. A cancelled prompt can still emit on this client.
      const { client, startup, nativeId, configurationScope } = session;
      if (client.agentCapabilities?.sessionCapabilities?.close) {
        await client.closeSession(nativeId);
        sessions.delete(hostSessionId);
        // Keep the next native stream separate even while the acknowledged old process exits.
        void client.close().catch((err) => log.warn({ err, pid: client.pid }, 'ACP process exit not confirmed'));
      } else {
        await release(hostSessionId);
      }
      const reopened = await open(
        { hostSessionId, startup, resumeNativeSessionId: nativeId },
        signal,
        Boolean(configurationScope),
      );
      if (!reopened.ok && reopened.reason) throw new Error(reopened.reason);
      session = sessions.get(hostSessionId);
    }
    if (!session) throw new Error('Native ACP session is unavailable');
    return session;
  }

  function configuration(session: Session) {
    if (!session.configurationScope) throw new Error('Native ACP configuration scope is unavailable');
    return {
      nativeSessionId: session.nativeId,
      preferenceScope: createHash('sha256')
        .update(JSON.stringify([session.configurationScope, session.nativeId]))
        .digest('hex'),
      configOptions: session.configOptions,
    };
  }

  return {
    open,
    async readConfiguration(hostSessionId, signal) {
      return configuration(await ready(hostSessionId, AbortSignal.any([activation, signal])));
    },
    async setConfiguration({ hostSessionId, configId, value }, signal) {
      const scope = AbortSignal.any([activation, signal]);
      const session = await ready(hostSessionId, scope);
      const current = configuration(session);
      const selected = resolveSessionOption(current, configId === 'model' ? 'model' : 'thought_level', value);
      if (selected.configId !== configId || selected.value !== value)
        throw new Error('Native ACP configuration request is not an exact advertised option');
      scope.throwIfAborted();
      const confirmed = await session.client.setSessionConfigOption(session.nativeId, configId, value);
      scope.throwIfAborted();
      if (Array.isArray(confirmed?.configOptions)) session.configOptions = confirmed.configOptions;
      return { ...current, configOptions: confirmed?.configOptions };
    },
    async prompt(input, signal, refresh?: ExactMcpRefresh, hostPrompt?: Parameters<NativeClient['promptStream']>[1]) {
      const { hostSessionId } = input;
      const scope = AbortSignal.any([activation, signal]);
      return (async function* () {
        const session = await ready(hostSessionId, scope, refresh);
        const { client, nativeId } = session;
        const ledger = input.declaredLedger;
        const readTerminal =
          ledger && client.spawnContext
            ? await watchAgentSessionFile(ledger, client.spawnContext.env, session.cwd, nativeId, scope)
            : undefined;
        let usage: Readonly<Record<string, number>> | undefined;
        let failure: PromptFailure | undefined;
        const stream = client.promptStream(nativeId, hostPrompt ?? input.prompt, {
          onTerminalUsage: (observed) => {
            usage = observed;
          },
        });
        const abort = addAbortListener(scope, () => {
          client.cancelSession(nativeId, true);
        });
        try {
          while (true) {
            const next = await stream.next().catch((error: unknown) => {
              if (error instanceof AcpSessionCancelledError) signal.throwIfAborted();
              if (!(error instanceof AcpProtocolError) || !client.hasPromptFinalResponse(nativeId)) throw error;
              if (!scope.aborted) failure = describePromptFailure?.(error);
              return { done: true, value: 'refusal' } as const;
            });
            if (next.done) {
              const terminalLedger = !scope.aborted && next.value === 'end_turn' ? await readTerminal?.() : undefined;
              yield {
                kind: 'terminal',
                stopReason: next.value,
                finalResponse: client.hasPromptFinalResponse(nativeId),
                ...(usage ? { usage } : {}),
                ...failure,
                ...(terminalLedger && { terminalLedger }),
              } satisfies AcpFrame;
              return;
            }
            yield { kind: 'update', update: next.value } satisfies AcpFrame;
          }
        } catch (error) {
          if (!onSettledIdle || !(error instanceof AcpStreamIdleError) || scope.aborted) throw error;
          await client.close();
          sessions.delete(hostSessionId);
          onSettledIdle(hostSessionId, error);
          yield { kind: 'terminal', stopReason: 'refusal', finalResponse: false } satisfies AcpFrame;
        } finally {
          abort[Symbol.dispose]();
          if (!client.hasPromptFinalResponse(nativeId)) client.cancelSession(nativeId, true);
          await stream.return('cancelled');
        }
      })();
    },
    async cancel(hostSessionId) {
      const session = sessions.get(hostSessionId);
      return session?.client.cancelSession(session.nativeId, true) ?? false;
    },
    release,
  } satisfies AcpRuntime;
}
