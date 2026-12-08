import { watch } from 'node:fs';
import type { AgentAdapterNativeRuntime, AgentAdapterOperation } from '@clowder-ai/agent-contract';
import { z } from 'zod';
import { prepareWindowsProviderHost } from '../../../../../utils/windows-provider-host.js';
import { AcpClient } from '../../../../cats/services/agents/providers/acp/AcpClient.js';
import { AcpChildExitTimeout } from '../../../../cats/services/agents/providers/acp/lifecycle/acp-child-shutdown.js';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import type { AgentServiceOptions } from '../../../../cats/services/types.js';
import type { AgentAdapterSessionScope } from '../../agent-adapter-session-provider.js';
import { createAgentAdapterAcpRuntime } from './agent-adapter-acp-runtime.js';

export type PrepareScopedAcpLaunch = (
  scope: { instructions: string; options: AgentServiceOptions },
  signal: AbortSignal,
) => Promise<{
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  model: string;
  modelAlias: string;
  provider: string;
  instructionDelivery: string;
  allowedToolPrefix: string;
  source: { directory: string; files: readonly string[] };
  assertCurrent(signal: AbortSignal): Promise<void>;
  dispose(): Promise<void>;
}>;

type Acp = NonNullable<AgentAdapterNativeRuntime['acp']>;
const permissionRequest = z.object({
  sessionId: z.string(),
  toolCall: z.object({ title: z.string() }),
  options: z.array(z.object({ kind: z.string(), optionId: z.string() })),
});

/** Own a fresh scoped ACP process behind the same Worker ACP protocol used by saved members. */
export function createScopedAcpGrant(lifetime: AbortSignal) {
  const sessions = new Map<
    string,
    {
      scope: AgentAdapterSessionScope;
      launch?: Awaited<ReturnType<PrepareScopedAcpLaunch>>;
      nativeId?: string;
      prompted?: true;
      turn?: AbortSignal;
    }
  >();
  const runtime = createAgentAdapterAcpRuntime(async ({ hostSessionId, resumeNativeSessionId }, signal) => {
    const session = sessions.get(hostSessionId);
    const options = session?.scope.hostOptions;
    if (resumeNativeSessionId || !session || !options?.prepareScopedAcpLaunch)
      throw new HostProviderLaunchRejected('The scoped ACP member is no longer available');
    const launch = await options.prepareScopedAcpLaunch({ instructions: session.scope.instructions, options }, signal);
    session.launch = launch;
    let sourceChanged = false;
    const assertCurrent = async (active: AbortSignal) => {
      active.throwIfAborted();
      if (sourceChanged) throw new HostProviderLaunchRejected('The scoped ACP source changed');
      await launch.assertCurrent(active);
      active.throwIfAborted();
      if (sourceChanged) throw new HostProviderLaunchRejected('The scoped ACP source changed');
    };
    const client = new AcpClient({
      command: launch.command,
      args: launch.args,
      cwd: launch.cwd,
      preparedEnv: launch.env,
      inheritParentEnv: false,
      ...(process.platform === 'win32' && { prepareProviderHost: prepareWindowsProviderHost }),
      defaultPermissionDecision: 'reject',
      permissionHandler: async ({ params }, respond) => {
        const turn = session.turn;
        const request = permissionRequest.safeParse(params);
        if (!turn || !request.success || request.data.sessionId !== session.nativeId)
          return respond({ cancelled: true });
        try {
          await assertCurrent(turn);
          const selection = request.data.toolCall.title.startsWith(launch.allowedToolPrefix)
            ? request.data.options.find(({ kind }) => kind === 'allow_once')
            : undefined;
          respond(selection ? { optionId: selection.optionId } : { cancelled: true });
        } catch {
          respond({ cancelled: true });
          void client.close().catch(() => {});
        }
      },
    });
    const close = client.close.bind(client);
    let retired: Promise<void> | undefined;
    const retireChangedSource = () => {
      sourceChanged = true;
      if (session.nativeId) client.cancelSession(session.nativeId);
      void client.close().catch(() => {});
    };
    const watcher = await Promise.resolve()
      .then(() =>
        watch(launch.source.directory, (_event, file) => {
          if (!file || launch.source.files.includes(String(file))) retireChangedSource();
        }),
      )
      .catch(async (error) => {
        await launch.dispose();
        throw error;
      });
    watcher.on('error', retireChangedSource);
    client.close = () => {
      watcher.close();
      return (retired ??= close().then(
        () => launch.dispose(),
        (error: unknown) => {
          if (error instanceof AcpChildExitTimeout && client.ownsShutdownTimeout(error))
            void error.lateExit.then(() => launch.dispose()).catch(() => {});
          throw error;
        },
      ));
    };
    const promptStream = client.promptStream.bind(client);
    client.promptStream = (id, body, options) => promptStream(id, body, { ...options, idleStallMs: 0, timeoutMs: 0 });
    return {
      client,
      cwd: launch.cwd,
      async openSession() {
        await assertCurrent(signal);
        await client.initialize();
        await assertCurrent(signal);
        const opened = await client.newSession(launch.cwd, []);
        await assertCurrent(signal);
        await client.setSessionModel(opened.sessionId, launch.modelAlias);
        await assertCurrent(signal);
        session.nativeId = opened.sessionId;
        return opened;
      },
    };
  }, lifetime);
  lifetime.addEventListener('abort', () => sessions.clear(), { once: true });
  return (action: AgentAdapterOperation, scope: AgentAdapterSessionScope): AgentAdapterNativeRuntime => {
    const { sessionId, hostOptions: options } = scope;
    if (
      !options?.prepareScopedAcpLaunch ||
      !options.pluginNativeLaunch ||
      options.toolExecutionPolicy?.mode !== 'plugin_native'
    )
      throw new HostProviderLaunchRejected('The scoped ACP member is no longer available');
    const matchSession = (hostSessionId: string) => {
      if (hostSessionId !== sessionId) throw new HostProviderLaunchRejected('The scoped ACP session changed');
    };
    const acp: Acp = {
      async open(input, signal) {
        matchSession(input.hostSessionId);
        if (
          action !== 'openSession' ||
          scope.resumeNativeSessionId ||
          input.resumeNativeSessionId ||
          input.startup ||
          sessions.has(sessionId)
        )
          return { ok: false, code: 'failed' };
        sessions.set(sessionId, { scope });
        try {
          const result = await runtime.open(input, signal);
          if (!result.ok) sessions.delete(sessionId);
          return result;
        } catch (error) {
          sessions.delete(sessionId);
          throw error;
        }
      },
      async prompt(input, signal) {
        matchSession(input.hostSessionId);
        const session = sessions.get(sessionId);
        if (
          action !== 'startTurn' ||
          !session?.launch ||
          !session.nativeId ||
          session.nativeId !== scope.nativeSessionId ||
          input.prompt !== scope.prompt ||
          session.prompted
        )
          throw new HostProviderLaunchRejected('The scoped ACP turn changed');
        session.prompted = true;
        const active = AbortSignal.any([signal, lifetime]);
        const { launch } = session;
        await launch.assertCurrent(active);
        await options.beforeProviderLaunch?.({
          v: 1,
          message: { body: input.prompt },
          nativeInstructions: [{ body: session.scope.instructions, injectionDecision: launch.instructionDelivery }],
          runtime: { provider: launch.provider, carrier: 'acp', protocol: 'acp', model: launch.model },
          tools: { finalSurface: 'unknown' },
          providerNativeVisibility: 'unknown',
        });
        await launch.assertCurrent(active);
        return (async function* () {
          session.turn = active;
          try {
            yield* await runtime.prompt(input, active);
          } finally {
            session.turn = undefined;
          }
        })();
      },
      async cancel(id) {
        matchSession(id);
        return runtime.cancel(id);
      },
      async release(id) {
        matchSession(id);
        sessions.delete(id);
        await runtime.release(id);
      },
    };
    return { acp };
  };
}
