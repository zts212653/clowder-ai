import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getRegisteredAcpConfig } from '../../../../../config/cat-config-loader.js';
import { dshDesktopL0Compatibility } from '../../../../../utils/dsh-desktop-launch.js';
import { pathsEqual } from '../../../../../utils/project-path.js';
import { windowsProviderHostScopeFor } from '../../../../../utils/windows-provider-host.js';
import { resolveAcpBootstrap } from '../../../../cats/services/agents/providers/acp/bootstrap/acp-bootstrap-context.js';
import { describeDshResumeFailure } from '../../../../cats/services/agents/providers/acp/dsh/dsh-resume-failure.js';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import type { AgentServiceOptions } from '../../../../cats/services/types.js';
import type { AgentAdapterRuntimeGrant } from '../../agent-adapter-access.js';
import { createAgentAdapterAcpRuntime } from '../agent-adapter-acp-runtime.js';
import { createDshAcpClient, type DshAcpLaunch, inspectStandaloneDsh } from './agent-adapter-dsh-acp-client.js';

type Acp = ReturnType<typeof createAgentAdapterAcpRuntime>;
type Saved = NonNullable<AgentServiceOptions['registeredAcpLaunch']>;
const activations = new WeakMap<AbortSignal, { launches: Map<string, DshAcpLaunch>; acp: Acp }>();

function verifySavedLaunch(catId: string, saved: Saved) {
  if (!isDeepStrictEqual(getRegisteredAcpConfig(catId, saved.projectRoot, { persistMigrations: false }), saved.config))
    throw new HostProviderLaunchRejected('The saved DeepSeek Harness ACP launcher changed.');
}

/** Broker standalone DSH and Desktop ACP sessions with delegated tools. */
export function grantAgentAdapterDshCli(request: Parameters<AgentAdapterRuntimeGrant>[0]) {
  const { activationSignal: activation, action, catId, hostSession: scope } = request;
  if (!scope || !catId || activation.aborted) return;
  const key = JSON.stringify([request.pluginInstanceId, catId, scope.sessionId]);
  let state = activations.get(activation);
  const current = state?.launches.get(key);
  if (action === 'cancel' || action === 'release' || action === 'input' || action === 'inspectInput') {
    if (!current || !state) return;
    const { acp, launches } = state;
    return {
      acp: {
        open: async () => ({ ok: false as const, code: 'failed' as const }),
        prompt: async () => {
          throw new Error('DSH ACP turn is outside the Host grant');
        },
        ...(action === 'input' && current.desktop
          ? {
              async input(input: Parameters<Acp['input']>[0], signal: AbortSignal) {
                const turn = current.turn;
                if (!turn || input.hostSessionId !== scope.sessionId)
                  return { accepted: false as const, reason: 'no_active_turn' as const };
                return acp.input({ ...input, hostSessionId: key }, AbortSignal.any([signal, turn.signal]));
              },
            }
          : {}),
        ...(action === 'inspectInput' && current.desktop
          ? {
              async inspectInput(input: Parameters<Acp['inspectInput']>[0], signal: AbortSignal) {
                const turn = current.turn;
                if (!turn || input.hostSessionId !== scope.sessionId) return;
                return acp.inspectInput({ ...input, hostSessionId: key }, AbortSignal.any([signal, turn.signal]));
              },
            }
          : {}),
        async cancel(id: string) {
          if (action !== 'cancel' || id !== scope.sessionId) return false;
          const cancelled = await acp.cancel(key);
          if (cancelled) current.turn?.abort.abort('provider_cancelled');
          return cancelled;
        },
        async release(id: string) {
          if (action !== 'release' || id !== scope.sessionId) return;
          current.turn?.abort.abort('provider_cancelled');
          launches.delete(key);
          await acp.release(key);
        },
      },
    };
  }
  const options = scope.hostOptions;
  const saved = options?.registeredAcpLaunch;
  const prefs = options?.executionPreferences;
  const audit = options?.auditContext;
  if (
    (action !== 'openSession' && action !== 'startTurn') ||
    !options ||
    !saved ||
    !audit ||
    prefs?.clientId !== 'acp' ||
    prefs.carrier !== 'acp' ||
    !isAbsolute(scope.cwd) ||
    saved.config.transport === 'httpstream' ||
    saved.config.protocolAdapter ||
    options.pluginNativeLaunch ||
    options.toolExecutionPolicy ||
    options.boundedWatcher ||
    options.liveCompanion ||
    options.cliConfigArgs?.length ||
    options.requiredTools?.length
  )
    return;
  const packageRoot = request.packageRoot;
  const desktop =
    current?.desktop ??
    (action === 'openSession' &&
    packageRoot &&
    !scope.executionAccount &&
    (saved.executionApproval === 'ask_user' ||
      options.frozenAcpMcpServers?.length ||
      options.contentBlocks?.some((block) => block.type === 'image')) &&
    dshDesktopL0Compatibility(saved.config.command, saved.config.startupArgs)?.supported
      ? { packageRoot, instructions: scope.instructions, ownerScope: windowsProviderHostScopeFor(audit.invocationId) }
      : undefined);
  if (!desktop && !inspectStandaloneDsh(resolveAcpBootstrap(saved.projectRoot, catId, saved.config, prefs.model)))
    return;
  if (options.contentBlocks?.some((block) => block.type !== 'text' && block.type !== 'image'))
    throw new HostProviderLaunchRejected('DeepSeek Harness cannot send this attachment.');

  if (!state) {
    const launches = new Map<string, DshAcpLaunch>();
    const acp = createAgentAdapterAcpRuntime(
      async ({ hostSessionId, resumeNativeSessionId }, signal) => {
        const launch = launches.get(hostSessionId);
        if (!launch) throw new Error('DeepSeek Harness ACP launch expired');
        verifySavedLaunch(launch.catId, launch.saved);
        return createDshAcpClient(launch, resumeNativeSessionId, signal);
      },
      activation,
      (error) => (error.code === -32603 ? describeDshResumeFailure(error.data) : undefined),
      (id, error) => {
        const launch = launches.get(id);
        if (!launch) return;
        launch.readyFor = undefined;
        launch.onFailure?.({ code: 'stream_idle_stall', message: error.message });
      },
      (id, error) => {
        const launch = launches.get(id);
        if (launch?.desktop && error.code === -32603) {
          launch.onFailure?.({
            code: 'dsh_prompt_rejected',
            message: 'DeepSeek Harness ACP request rejected',
          });
        }
      },
    );
    state = { acp, launches };
    activations.set(activation, state);
  }

  const { acp, launches } = state;
  const checkTurn = async (id: string) => {
    verifySavedLaunch(catId, saved);
    if (
      action !== 'startTurn' ||
      id !== scope.sessionId ||
      !current?.nativeId ||
      current.nativeId !== scope.nativeSessionId ||
      current.audit.userId !== audit.userId ||
      current.audit.threadId !== audit.threadId ||
      !isDeepStrictEqual(current.saved, saved) ||
      !pathsEqual(current.cwd, await realpath(scope.cwd)) ||
      current.turn
    )
      throw new Error('DeepSeek Harness ACP turn is outside the Host grant');
    return current;
  };
  const refresh = async (id: string, signal: AbortSignal) => {
    const launch = await checkTurn(id);
    if (launch.readyFor === audit.invocationId) return launch;
    // A previously loaded session may hold old MCP credentials. Retire its client
    // and load the same native history with this invocation's admitted overlay.
    await acp.release(key);
    launch.options = options;
    if (launch.desktop) launch.desktop.ownerScope = windowsProviderHostScopeFor(audit.invocationId);
    const result = await acp.open({ hostSessionId: key, resumeNativeSessionId: scope.nativeSessionId }, signal, true);
    if (!result.ok) throw new Error(result.reason ?? 'DeepSeek Harness cannot reopen the original session');
    launch.readyFor = audit.invocationId;
    return launch;
  };

  return {
    acp: {
      async open(input: Parameters<Acp['open']>[0], signal: AbortSignal) {
        if (
          action !== 'openSession' ||
          input.startup ||
          input.hostSessionId !== scope.sessionId ||
          input.resumeNativeSessionId !== scope.resumeNativeSessionId ||
          launches.has(key)
        )
          return { ok: false as const, code: 'failed' as const };
        const launch = {
          catId,
          cwd: await realpath(scope.cwd),
          saved,
          options,
          audit,
          desktop,
          readyFor: audit.invocationId,
          onFailure: scope.recordNativeExitDetail,
        };
        launches.set(key, launch);
        let opened = false;
        try {
          const result = await acp.open({ ...input, hostSessionId: key }, signal, Boolean(input.resumeNativeSessionId));
          opened = result.ok;
          return result;
        } finally {
          if (!opened) launches.delete(key);
        }
      },
      async readConfiguration(id: string, signal: AbortSignal) {
        await refresh(id, signal);
        return acp.readConfiguration(key, signal);
      },
      async setConfiguration(input: Parameters<Acp['setConfiguration']>[0], signal: AbortSignal) {
        await refresh(input.hostSessionId, signal);
        return acp.setConfiguration({ ...input, hostSessionId: key }, signal);
      },
      async prompt(input: Parameters<Acp['prompt']>[0], signal: AbortSignal) {
        if (input.prompt !== scope.prompt) throw new Error('DeepSeek Harness ACP prompt is outside the Host grant');
        const launch = await refresh(input.hostSessionId, signal);
        const abort = new AbortController();
        const active = AbortSignal.any([activation, signal, abort.signal]);
        // Generic ACP has no Desktop startup plugin. Compose the current Host identity as a user-message prefix.
        const prompt = launch.desktop
          ? input.prompt
          : [scope.instructions.trim(), input.prompt].filter(Boolean).join('\n\n');
        await options.beforeProviderLaunch?.({
          v: 1,
          message: { body: prompt },
          nativeInstructions: launch.desktop
            ? [{ body: launch.desktop.instructions, injectionDecision: 'native_l0_compiled' }]
            : [],
          runtime: { provider: 'acp', carrier: 'acp', protocol: 'acp', ...(prefs.model ? { model: prefs.model } : {}) },
          tools: { finalSurface: 'unknown' },
          providerNativeVisibility: 'unknown',
        });
        active.throwIfAborted();
        launch.onFailure = scope.recordNativeExitDetail;
        return (async function* () {
          launch.turn = { audit, signal: active, abort };
          try {
            yield* await acp.prompt({ hostSessionId: key, prompt }, active);
          } finally {
            abort.abort('turn_ended');
            launch.turn = undefined;
          }
        })();
      },
      async cancel() {
        return false;
      },
      async release() {},
    },
  };
}
