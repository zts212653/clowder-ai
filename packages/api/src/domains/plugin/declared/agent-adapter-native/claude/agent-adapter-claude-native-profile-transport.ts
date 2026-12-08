import { rm, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { type CatId, catRegistry, resolveCliEffortOverride } from '@cat-cafe/shared';
import { isCatAvailable } from '../../../../../config/cat-config-loader.js';
import { windowsProviderHostScopeFor } from '../../../../../utils/windows-provider-host.js';
import { composeManagedSettingsDocument } from '../../../../cats/services/agents/providers/claude-compaction-launch-plan.js';
import {
  captureClaudeMcpConfig,
  resolveClaudeMcpConfig,
} from '../../../../cats/services/agents/providers/claude-mcp-config.js';
import { withClaudeSecretHooks } from '../../../../cats/services/agents/providers/claude-secret-hook-settings.js';
import { compileL0ViaSubprocess } from '../../../../cats/services/agents/providers/l0-compiler.js';
import { writeInvocationMcpConfigFile } from '../../../../cats/services/agents/providers/session-credential-file.js';
import { ExecutionAdmissionConflict } from '../../../../cats/services/agents/registry/AgentServiceUnavailableError.js';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import type { AgentService, ProviderCompactionObservation } from '../../../../cats/services/types.js';
import type { ResolveAgentAdapterV2Transport } from '../../agent-adapter/agent-adapter-access.js';
import { observeFirstAdapterInputDelivery } from '../../agent-adapter/agent-adapter-input-delivery.js';
import type { AgentAdapterV2HostContext } from '../../agent-adapter/agent-adapter-session-provider.js';
import {
  agentAdapterEventSchema,
  agentAdapterOpenResultSchema,
} from '../../agent-adapter/agent-adapter-session-wire.js';
import { prepareClaudeNativeProfileLease } from './agent-adapter-claude-native-profile.js';
import { hasClaudeSdkBinding, readClaudeSdkImageBlocks } from './agent-adapter-claude-v2-process.js';

type ModuleInvoke = Parameters<ResolveAgentAdapterV2Transport>[2];
type Lease = Extract<Awaited<ReturnType<typeof prepareClaudeNativeProfileLease>>, { ok: true }>;

export async function runClaudeNativeCompaction(
  invoke: ModuleInvoke,
  lease: Lease,
  input: { sessionId: string; invocationId: string; cwd: string; model: string; instructions: string },
  signal: AbortSignal,
  onObserved?: (event: ProviderCompactionObservation) => Promise<void>,
) {
  const { sessionId, invocationId, cwd, model, instructions } = input;
  const session = { sessionId: invocationId };
  await lease.assertIdle();
  try {
    const opened = agentAdapterOpenResultSchema.parse(
      await invoke(
        'openSession',
        {
          ...session,
          cwd,
          model,
          instructions,
          resume: { nativeSessionId: sessionId, onUnavailable: 'fail' },
          nativeProfileLaunch: lease.workerLaunch,
        },
        signal,
        { openProcess: async () => rejected('only startTurn may request the native CLI') },
      ),
    );
    if (!opened.ok || opened.binding.state !== 'bound' || opened.binding.nativeSessionId !== sessionId)
      throw new ExecutionAdmissionConflict('Claude native compaction source is unavailable');
    const stream = (await invoke(
      'startTurn',
      {
        ...session,
        invocationId,
        prompt: '/compact',
        manualCompactionOnly: true,
        nativeProfileProof: lease.workerLaunch.profileProof,
      },
      signal,
      {
        openProcess: async (input, spawnSignal) => {
          await lease.assertIdle();
          return lease.openProcess(input, spawnSignal);
        },
      },
    )) as AsyncIterable<unknown>;
    let observed: ProviderCompactionObservation | undefined;
    let completed = false;
    for await (const raw of stream) {
      const event = agentAdapterEventSchema.parse(raw);
      if (event.type === 'compaction_observed' && event.observation.runtimeSessionId === sessionId && !observed) {
        observed = event.observation;
        await onObserved?.(observed);
      }
      if (event.type === 'done') completed = event.outcome === 'completed';
    }
    if (!completed) rejected('manual compaction did not complete on the original session');
    if (!observed) throw new ExecutionAdmissionConflict('Claude native session produced no manual compaction boundary');
    return observed;
  } finally {
    await invoke('release', { ...session, reason: 'native_compact_finished' }, AbortSignal.timeout(5_000));
  }
}

export function claudeNativeMemberPreparation(catId: CatId, mcpServerPath: string) {
  const nativePreparation: Pick<AgentService, 'injectsL0Natively' | 'captureInvocationOptions'> = {
    injectsL0Natively: () => true,
    async captureInvocationOptions(input) {
      if (input.mcpSupport === false) return {};
      return captureClaudeMcpConfig({ ...input, catId, mcpServerPath });
    },
  };
  return { nativePreparation };
}

function rejected(reason: string): never {
  throw new HostProviderLaunchRejected('Claude native profile: ' + reason);
}

/** The adapter owns the SDK and stream protocol. Host-only role and launch authority never reaches the Worker. */
export function createClaudeNativeProfileTurnTransport(
  invoke: ModuleInvoke,
  { owner, mcpServerPath }: { owner: string; mcpServerPath: string },
) {
  const pending = new Map<
    string,
    {
      lease: Lease;
      settingsPath?: string;
      projectRoot: string;
      cwd: string;
      model: string;
      instructions: string;
      mcpServerNames: string[];
      verify: () => Promise<void>;
    }
  >();

  return {
    async open(params: Record<string, unknown>, signal: AbortSignal, context: AgentAdapterV2HostContext | undefined) {
      const launch = context?.nativeLaunch;
      const options = launch?.claudeNativeProfile;
      const { invocationId } = context ?? {};
      const job = windowsProviderHostScopeFor(invocationId);
      const preferences = launch?.executionPreferences;
      const role = launch && catRegistry.tryGet(launch.catId)?.config;
      const readOnly = context?.toolExecutionPolicy?.mode === 'read_only';
      if (
        context?.action !== 'openSession' ||
        !invocationId ||
        params.sessionId !== invocationId ||
        pending.has(invocationId) ||
        !options ||
        !launch ||
        !job ||
        job.execution.userId !== owner ||
        job.execution.catId !== launch.catId ||
        !launch.durableSessionId ||
        !launch.projectRoot ||
        !launch.workingDirectory ||
        params.cwd !== launch.workingDirectory ||
        context.cwd !== launch.workingDirectory ||
        context.executionAccount ||
        launch.unsupportedFeatures ||
        (readOnly && options.compactionPlan) ||
        preferences?.clientId !== 'anthropic' ||
        !preferences.nativeAuthentication ||
        !preferences.model ||
        !role ||
        !hasClaudeSdkBinding(role) ||
        role.configurationSource !== 'native_tool' ||
        role.accountRef?.trim() ||
        role.executionApproval === 'ask_user' ||
        !isCatAvailable(launch.catId) ||
        (context.toolExecutionPolicy && context.toolExecutionPolicy.mode !== 'read_only')
      )
        rejected('saved role or frozen execution coordinates are unavailable');

      const { catId, projectRoot, workingDirectory: cwd, durableSessionId } = launch;
      const model = preferences.model;
      const assertCurrent = async () => {
        await launch.assertSessionBindingCurrent?.();
        if (!isCatAvailable(catId) || !isDeepStrictEqual(catRegistry.tryGet(catId)?.config, role))
          rejected('saved role changed');
      };
      const instructions = [
        await compileL0ViaSubprocess({
          frozenInput: options.frozenL0Input,
          requireFrozenInput: true,
          catId: role.id,
          userId: owner,
        }),
        options.systemPrompt,
      ]
        .filter(Boolean)
        .join('\n\n');
      if (!instructions) rejected('role instructions are unavailable');

      const callbackFile = options.callbackEnv?.CAT_CAFE_CREDENTIAL_FILE;
      let mcpConfigPath: string | undefined;
      let settingsPath: string | undefined;
      const mcpServerNames: string[] = [];
      if (!readOnly) {
        if (!callbackFile || !isAbsolute(callbackFile)) rejected('the invocation callback file is unavailable');
        if (role.mcpSupport !== false) {
          const mcp = await resolveClaudeMcpConfig({
            callbackEnv: options.callbackEnv,
            workingDirectory: cwd,
            mcpServerPath,
            frozenNativeMcpConfig: options.frozenNativeMcpConfig,
          });
          mcpServerNames.push(...Object.keys(mcp?.servers ?? {}).sort());
          if (!mcp || !mcpServerNames.length) rejected('the frozen MCP tool surface is unavailable');
          mcpConfigPath = writeInvocationMcpConfigFile({ mcpServers: mcp.servers }, options.callbackEnv);
        }
        settingsPath = callbackFile + '.claude-settings.json';
        const settings = options.compactionPlan && composeManagedSettingsDocument(options.compactionPlan);
        await writeFile(settingsPath, withClaudeSecretHooks(settings, cwd), { flag: 'wx', mode: 0o600 });
      }

      let adopted = false;
      try {
        const effort = resolveCliEffortOverride(
          preferences.clientId,
          model,
          preferences.effort,
          launch.reasoningEffortOverride,
        ).effective;
        const lease = await prepareClaudeNativeProfileLease(
          {
            invocationId,
            durableSessionId,
            owner,
            projectRoot,
            cwd,
            model,
            effort,
            command: role.cli?.command,
            configRoot: context.accountEnv?.CLAUDE_CONFIG_DIR,
            permissionMode: readOnly ? 'plan' : 'bypassPermissions',
            mcpServerNames,
            mcpConfigPath,
            settingsPath,
            resumeNativeSessionId: context.requestedNativeSessionId,
            callbackEnv: options.callbackEnv,
            assertCurrent,
          },
          job,
          signal,
        );
        if (!lease.ok) return lease;
        const result = agentAdapterOpenResultSchema.parse(
          await invoke(
            'openSession',
            {
              ...params,
              instructions,
              model,
              effort,
              nativeProfileLaunch: lease.workerLaunch,
            },
            signal,
            { openProcess: async () => rejected('only startTurn may request the native CLI') },
          ),
        );
        if (result.ok) {
          pending.set(invocationId, {
            lease,
            settingsPath,
            projectRoot,
            cwd,
            model,
            instructions,
            mcpServerNames,
            verify: assertCurrent,
          });
          adopted = true;
        }
        return result;
      } finally {
        if (!adopted && settingsPath) await rm(settingsPath, { force: true });
      }
    },
    async turn(params: Record<string, unknown>, signal: AbortSignal, context: AgentAdapterV2HostContext | undefined) {
      const id = context?.invocationId;
      const entry = id && pending.get(id);
      if (
        !entry ||
        !id ||
        context?.action !== 'startTurn' ||
        params.sessionId !== id ||
        params.invocationId !== id ||
        typeof params.prompt !== 'string' ||
        Object.hasOwn(params, 'imageBlocks') ||
        entry.projectRoot !== context.nativeLaunch?.projectRoot ||
        context.cwd !== entry.cwd
      )
        rejected('turn does not match the admitted native session');
      const body = params.prompt;
      await entry.verify();
      const imageBlocks = await readClaudeSdkImageBlocks(context.nativeLaunch.messageImageInput, signal);
      const request = await context.nativeLaunch.beforeProviderLaunch?.({
        v: 1,
        inputDeliveryEvidence: 'transport_ack',
        message: { body },
        nativeInstructions: [{ body: entry.instructions, injectionDecision: 'native_l0_compiled' }],
        runtime: { provider: 'anthropic', carrier: 'agent_sdk', protocol: 'sdk-streaming-input', model: entry.model },
        tools: { finalSurface: 'declared_only', declaredServerNames: entry.mcpServerNames },
        providerNativeVisibility: 'unknown',
      });
      entry.lease.setOnFailure(context.recordNativeExitDetail);
      signal.throwIfAborted();
      const stream = (await invoke(
        'startTurn',
        {
          ...params,
          prompt: body,
          nativeProfileProof: entry.lease.workerLaunch.profileProof,
          ...(imageBlocks?.length ? { imageBlocks } : {}),
        },
        signal,
        { openProcess: entry.lease.openProcess },
      )) as AsyncIterable<unknown>;
      const observed = observeFirstAdapterInputDelivery(stream, {
        initialDeliveryId: params.initialDeliveryId,
        body,
        request,
        onDelivered: context.nativeLaunch.onProviderInputDelivered,
        signal,
      });
      return (async function* () {
        for await (const raw of observed) {
          const event = agentAdapterEventSchema.parse(raw);
          if (event.type === 'native_bound') await entry.lease.bindNative(event.nativeSessionId);
          yield event;
        }
      })();
    },
    async release(id: string) {
      const entry = pending.get(id);
      pending.delete(id);
      if (entry?.settingsPath) await rm(entry.settingsPath, { force: true });
    },
  };
}
