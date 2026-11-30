import { realpath } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { NativeSessionBinding } from '@cat-cafe/shared';
import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { getRegisteredAcpConfig } from '../../../../config/cat-config-loader.js';
import { resolveCliCommand } from '../../../../utils/cli-resolve.js';
import { AcpClient } from '../../../cats/services/agents/providers/acp/AcpClient.js';
import { resolveAcpBootstrapCwd } from '../../../cats/services/agents/providers/acp/acp-bootstrap-cwd.js';
import { denyAgyAcpPermission } from '../../../cats/services/agents/providers/acp/agy/agy-acp-permission.js';
import { prepareAgyAcpProfile } from '../../../cats/services/agents/providers/acp/agy/agy-acp-profile.js';
import {
  type AgyAcpConfig,
  prepareAgyAcpSession,
  selectAgyAcpModel,
} from '../../../cats/services/agents/providers/acp/agy/agy-acp-session.js';
import type { AgentServiceOptions } from '../../../cats/services/types.js';
import type { AgentAdapterRuntimeGrant } from '../agent-adapter-access.js';
import type { AgentAdapterSessionScope } from '../agent-adapter-session-provider.js';
import { createAgentAdapterAcpRuntime } from './agent-adapter-acp-runtime.js';

type Acp = NonNullable<AgentAdapterNativeRuntime['acp']>;
type Saved = NonNullable<AgentServiceOptions['registeredAcpLaunch']>;
type Launch = {
  catId: string;
  scope: AgentAdapterSessionScope;
  saved: Saved;
  model: string;
  binding?: NativeSessionBinding;
};
const activations = new WeakMap<AbortSignal, { acp: Acp; launches: Map<string, Launch> }>();
const nativeId = /^[a-z0-9][a-z0-9_-]{0,127}$/i;

export async function openSavedAgySession(
  client: Pick<
    AcpClient,
    'newSession' | 'loadSession' | 'resumeSession' | 'agentCapabilities' | 'setSessionConfigOption'
  >,
  facts: { config: AgyAcpConfig; cwd: string; instructions: string; model: string; catId: string },
  resume: string | undefined,
  options: AgentServiceOptions,
) {
  const prepared = await prepareAgyAcpSession({
    ...facts,
    capabilities: client.agentCapabilities,
    options: { ...options, sessionId: resume, toolExecutionPolicy: { mode: 'read_only', replayDeniedToolNames: [] } },
  });
  if (prepared.body.trimEnd() !== facts.instructions.trimEnd())
    throw new Error('AGY ACP role changed before session open');
  const opened = resume
    ? prepared.resume
      ? await client.resumeSession(resume, facts.cwd, [], prepared.meta)
      : await client.loadSession(resume, facts.cwd, [], prepared.meta)
    : await client.newSession(facts.cwd, [], prepared.meta);
  const id = opened.sessionId || resume;
  if (!id || !nativeId.test(id) || (resume && id !== resume)) throw new Error('Unexpected AGY ACP session');
  await selectAgyAcpModel(client, opened, id, facts.model);
  return { ...prepared.binding, cliSessionId: id, agentName: `cat-cafe-host-${facts.catId}-readonly` };
}

async function createSavedClient(launch: Launch, resume: string | undefined, signal: AbortSignal) {
  const { catId, scope, saved, model } = launch;
  const profile = saved.agyProfile;
  if (!profile || !scope.hostOptions) throw new Error('Missing saved AGY ACP member');
  const options = scope.hostOptions;
  const installed = resolveCliCommand('agy');
  const command = saved.config.command;
  if (
    !installed ||
    !/^(agy|agy\.exe)$/i.test(basename(command)) ||
    (isAbsolute(command) ? (await realpath(command)) !== (await realpath(installed)) : command !== basename(command))
  )
    throw new Error('Saved AGY ACP command does not match the installed client');
  const { antigravity, env } = await prepareAgyAcpProfile({ catId, model, projectRoot: saved.projectRoot, profile });
  const boot = () => resolveAcpBootstrapCwd(saved.projectRoot, catId, saved.config.bootstrapRoot);
  const cwd = await realpath(scope.cwd);
  const client = new AcpClient({
    command: installed,
    args: ['acp'],
    cwd: boot(),
    preparedEnv: env,
    verifyBootstrapCwd: boot,
    permissionHandler: denyAgyAcpPermission,
  });
  return {
    client,
    cwd,
    async openSession() {
      signal.throwIfAborted();
      await client.initialize();
      signal.throwIfAborted();
      const binding = await openSavedAgySession(
        client,
        { catId, model, cwd, config: antigravity, instructions: scope.instructions },
        resume,
        { ...options, nativeSessionBinding: launch.binding ?? options.nativeSessionBinding },
      );
      signal.throwIfAborted();
      launch.binding = binding;
      scope.recordNativeBinding?.(binding);
      return { sessionId: binding.cliSessionId };
    },
  };
}

/** Only the explicitly selected Google ACP member can reopen its existing personal ACP profile. */
export const grantSavedAgyAcp: AgentAdapterRuntimeGrant = (request) => {
  const { hostSession: scope, activationSignal: activation, action, catId } = request;
  if (!scope || !catId || activation.aborted) return;
  const key = JSON.stringify([request.pluginInstanceId, catId, scope.sessionId]);
  let state = activations.get(activation);
  const options = scope.hostOptions;
  const saved = options?.registeredAcpLaunch;
  const model = options?.executionPreferences?.model ?? scope.model;
  if (action === 'openSession' || action === 'startTurn') {
    if (
      !saved?.agyProfile ||
      !options ||
      !model ||
      saved.agyProfile.model !== model ||
      !isAbsolute(scope.cwd) ||
      scope.executionAccount?.authType !== 'oauth' ||
      options.agyAccount ||
      options.pluginNativeLaunch ||
      options.boundedWatcher ||
      options.liveCompanion ||
      options.requiredTools?.length ||
      options.cliConfigArgs?.length ||
      (options.toolExecutionPolicy && options.toolExecutionPolicy.mode !== 'read_only') ||
      options.contentBlocks?.some((block) => block.type !== 'text') ||
      Object.keys(saved.environment ?? {}).length ||
      saved.config.transport === 'httpstream' ||
      saved.config.protocolAdapter ||
      saved.config.permissionPolicy === 'auto_allow' ||
      saved.config.startupArgs.length !== 1 ||
      saved.config.startupArgs[0] !== 'acp' ||
      !isDeepStrictEqual(saved.config, getRegisteredAcpConfig(catId, saved.projectRoot, { persistMigrations: false }))
    )
      return;
    if (!state && action === 'openSession') {
      const launches = new Map<string, Launch>();
      const acp = createAgentAdapterAcpRuntime(({ hostSessionId, resumeNativeSessionId }, signal) => {
        const launch = launches.get(hostSessionId);
        if (!launch) throw new Error('Saved AGY ACP launch expired');
        return createSavedClient(launch, resumeNativeSessionId, signal);
      }, activation);
      state = { acp, launches };
      activations.set(activation, state);
    }
  }
  if (!state || (action !== 'openSession' && !state.launches.has(key))) return;
  const { acp, launches } = state;
  return {
    acp: {
      async open(input, signal) {
        if (
          action !== 'openSession' ||
          !saved ||
          !model ||
          input.hostSessionId !== scope.sessionId ||
          input.startup ||
          input.resumeNativeSessionId !== scope.resumeNativeSessionId ||
          launches.has(key)
        )
          return { ok: false, code: 'failed' };
        launches.set(key, { catId, scope, saved, model });
        let opened = false;
        try {
          const result = await acp.open({ ...input, hostSessionId: key }, signal);
          opened = result.ok;
          return result;
        } finally {
          if (!opened) launches.delete(key);
        }
      },
      async prompt(input, signal) {
        const launch = launches.get(key);
        if (
          action !== 'startTurn' ||
          !launch ||
          launch.scope.cwd !== scope.cwd ||
          input.hostSessionId !== scope.sessionId ||
          input.prompt !== scope.prompt ||
          !isDeepStrictEqual(launch.saved, saved) ||
          launch.model !== model
        )
          throw new Error('AGY ACP turn no longer matches the saved member');
        await options?.beforeProviderLaunch?.({
          v: 1,
          message: { body: input.prompt },
          nativeInstructions: [
            { body: launch.scope.instructions, injectionDecision: 'antigravity_native_system_append' },
          ],
          runtime: { provider: 'google', carrier: 'acp', protocol: 'acp', model },
          tools: { finalSurface: 'unknown' },
          providerNativeVisibility: 'unknown',
        });
        return acp.prompt({ hostSessionId: key, prompt: input.prompt }, signal);
      },
      async cancel(id) {
        return action === 'cancel' && id === scope.sessionId && acp.cancel(key);
      },
      async release(id) {
        if ((action !== 'release' && action !== 'openSession') || id !== scope.sessionId) return;
        launches.delete(key);
        await acp.release(key);
      },
    },
  };
};
