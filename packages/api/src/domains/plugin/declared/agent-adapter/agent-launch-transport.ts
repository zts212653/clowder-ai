import type {
  AgentAdapterEntry,
  AgentAdapterFileResource,
  AgentAdapterLaunchPlan,
  AgentAdapterNativeRuntime,
  AgentAdapterOperation,
  AgentAdapterProcess,
} from '@clowder-ai/agent-contract';
import { pathsEqual, validateProjectPath } from '../../../../utils/project-path.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import type { PluginInstanceRecord } from '../../host-inventory/types.js';
import type { AgentAdapterV2HostContext } from '../agent-adapter-session-provider.js';
import { createAgentFilePorts } from './agent-file-resources.js';
import {
  createAgentLaunchHome,
  createAgentLaunchProcess,
  openAgentNativeProfile,
  readAgentAssetPaths,
  releaseAgentLaunchHome,
} from './agent-launch-gatekeeper.js';

type Invoke = (
  action: AgentAdapterOperation,
  params: Record<string, unknown>,
  signal: AbortSignal,
  ports?: AgentAdapterNativeRuntime,
) => Promise<unknown>;
type LaunchAuthority = {
  instance: Pick<PluginInstanceRecord, 'packageDigest' | 'lifecycleRevision'>;
  lifetime: AbortSignal;
};

export function createAgentLaunchTransport({
  activation,
  packageDigest,
  packageRoot,
  plans,
  fileResources,
  nativeAssets,
  managedProfile,
  readAuthority,
  assertMember,
  invoke,
}: {
  activation: AbortSignal;
  packageDigest: string;
  packageRoot?: string;
  plans: readonly AgentAdapterLaunchPlan[];
  fileResources?: readonly AgentAdapterFileResource[];
  nativeAssets?: readonly { id: string; path: string }[];
  managedProfile?: {
    scope: 'session' | 'member';
    implementation: string;
    instanceId?: string;
    legacy?: Extract<AgentAdapterEntry, { clientId: string }>['legacyProfile'];
  };
  readAuthority: () => Promise<LaunchAuthority | undefined>;
  assertMember: (context?: AgentAdapterV2HostContext) => void;
  invoke: Invoke;
}) {
  const processes = new Map<string, Set<AgentAdapterProcess>>();
  const profiles = new Map<string, Promise<string>>();
  const hasProfile = managedProfile || fileResources?.some(({ root }) => root === 'profile');

  async function retireSession(sessionId: string, release: boolean) {
    await Promise.all([...(processes.get(sessionId) ?? [])].map((child) => child.terminate()));
    const profile = release ? profiles.get(sessionId) : undefined;
    if (profile) {
      if (!managedProfile) await releaseAgentLaunchHome(await profile);
      profiles.delete(sessionId);
    }
  }

  activation.addEventListener(
    'abort',
    () => {
      const sessions = new Set([...processes.keys(), ...profiles.keys()]);
      void Promise.allSettled([...sessions].map((sessionId) => retireSession(sessionId, true)));
    },
    { once: true },
  );

  async function currentRevision() {
    const authority = await readAuthority();
    activation.throwIfAborted();
    if (authority?.lifetime !== activation || authority.instance.packageDigest !== packageDigest)
      throw new HostProviderLaunchRejected('Agent launch activation changed');
    return authority.instance.lifecycleRevision;
  }

  return async (
    action: AgentAdapterOperation,
    params: Record<string, unknown>,
    signal: AbortSignal,
    context?: AgentAdapterV2HostContext,
  ) => {
    const { sessionId } = params;
    if (action !== 'openSession' && action !== 'startTurn') {
      try {
        return await invoke(action, params, signal);
      } finally {
        if ((action === 'cancel' || action === 'release') && typeof sessionId === 'string')
          await retireSession(sessionId, action === 'release');
      }
    }

    assertMember(context);
    const mode = context?.toolExecutionPolicy?.mode === 'read_only' ? 'read_only' : 'normal';
    const actionPlans = plans.filter((plan) => plan.action === action);
    const scopedPlans = actionPlans.filter((plan) => (plan.mode ?? 'normal') === mode);
    if (actionPlans.length && scopedPlans.length === 0)
      throw new HostProviderLaunchRejected('Agent launch policy has no admitted plan');
    const canLaunch = scopedPlans.length > 0;
    if (!canLaunch && !hasProfile && !fileResources?.length) return invoke(action, params, signal);
    if (context?.action !== action || !context.cwd || typeof sessionId !== 'string')
      throw new HostProviderLaunchRejected('Agent launch session scope is unavailable');
    const revision = await currentRevision();
    const workspace = await validateProjectPath(context.cwd);
    if (!workspace || !pathsEqual(context.cwd, workspace))
      throw new HostProviderLaunchRejected('Agent launch workspace is outside its admitted scope');
    async function assertCurrent() {
      if ((await currentRevision()) !== revision)
        throw new HostProviderLaunchRejected('Agent launch activation changed');
      assertMember(context);
    }
    let profile = profiles.get(sessionId);
    if (hasProfile && !profile) {
      const { executionAccount, profileProjectRoot, profileOwner, roleId } = context;
      const layout = managedProfile?.legacy;
      if (layout && roleId) {
        const identity = {
          instance: managedProfile?.instanceId,
          role: roleId,
          project: profileProjectRoot,
          workspace,
          operator: profileOwner?.userId,
          thread: profileOwner?.threadId ?? sessionId,
          accountRevision: executionAccount?.accountRevision ?? layout.unidentifiedAccount,
          credentialVersion: executionAccount?.credentialVersion ?? layout.unidentifiedAccount,
        };
        profile = openAgentNativeProfile(
          layout.key.map((field) => identity[field]),
          { ...layout, role: roleId },
        );
      } else if (managedProfile && !layout) {
        profile = openAgentNativeProfile([
          managedProfile.implementation,
          roleId,
          profileProjectRoot,
          workspace,
          profileOwner?.userId,
          managedProfile.scope === 'session' ? (profileOwner?.threadId ?? sessionId) : undefined,
          executionAccount?.accountRef,
        ]);
      } else if (!managedProfile) {
        profile = createAgentLaunchHome();
      } else {
        throw new HostProviderLaunchRejected('Agent launch legacy profile role is unavailable');
      }
      profiles.set(sessionId, profile);
      void profile.catch(() => profiles.delete(sessionId));
    }
    const sessionHome = await profile;
    const filePorts =
      fileResources &&
      createAgentFilePorts(
        fileResources,
        { workspace, profile: sessionHome, configuration: sessionHome, history: sessionHome },
        assertCurrent,
        context.roleId,
      );
    const stage = filePorts?.stageProfileFile;
    if (stage && filePorts)
      filePorts.stageProfileFile = (input, requested) => {
        if (processes.get(sessionId)?.size)
          throw new HostProviderLaunchRejected('Agent profile is in use by an admitted process');
        return stage(input, requested);
      };
    const coordinates =
      (filePorts || managedProfile) &&
      ({
        ...filePorts,
        async prepare({ hostSessionId }, requested) {
          if (hostSessionId !== sessionId) throw new HostProviderLaunchRejected('Agent profile session is unavailable');
          requested.throwIfAborted();
          const assetPaths = nativeAssets && (await readAgentAssetPaths(nativeAssets, packageRoot));
          await assertCurrent();
          requested.throwIfAborted();
          return {
            cwd: workspace,
            profileHome: sessionHome,
            ...(assetPaths ? { nativeAssets: assetPaths } : {}),
            roleId: context.roleId,
            model: context.model,
            ...(managedProfile ? { readOnly: mode === 'read_only' } : {}),
            nativeSessionId:
              context.action === 'openSession' ? context.requestedNativeSessionId : context.nativeSessionId,
          };
        },
      } satisfies AgentAdapterNativeRuntime);
    if (!canLaunch) return invoke(action, params, signal, coordinates);
    let child: AgentAdapterProcess | undefined;
    const open = createAgentLaunchProcess({
      plans: scopedPlans,
      action,
      packageRoot,
      workspace,
      sessionId,
      resumeSessionId: context.action === 'openSession' ? context.requestedNativeSessionId : context.nativeSessionId,
      model: context.model ?? (typeof params.model === 'string' ? params.model : undefined),
      role: context.roleId,
      prompt: action === 'startTurn' && typeof params.prompt === 'string' ? params.prompt : undefined,
      instructions:
        action === 'openSession' && typeof params.instructions === 'string' ? params.instructions : undefined,
      sessionHome,
      accountEnv: managedProfile ? context.accountEnv : undefined,
      activation,
      assertCurrent,
      onRetired() {
        const active = processes.get(sessionId);
        if (!active || !child) return;
        active.delete(child);
        if (active.size === 0) processes.delete(sessionId);
      },
    });
    try {
      return await invoke(action, params, signal, {
        ...coordinates,
        async openProcess(input, requested) {
          child = await open(input, requested);
          const active = processes.get(sessionId) ?? new Set<AgentAdapterProcess>();
          active.add(child);
          processes.set(sessionId, active);
          return child;
        },
      });
    } catch (error) {
      await child?.terminate();
      throw error;
    }
  };
}
