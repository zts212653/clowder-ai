import type {
  AgentAdapterFileResource,
  AgentAdapterLaunchPlan,
  AgentAdapterNativeRuntime,
  AgentAdapterOperation,
  AgentAdapterProcess,
} from '@clowder-ai/agent-contract';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import type { PluginInstanceRecord } from '../../host-inventory/types.js';
import type { AgentAdapterV2HostContext } from '../agent-adapter-session-provider.js';
import { createAgentFilePorts } from './agent-file-resources.js';
import { createAgentLaunchHome, createAgentLaunchProcess, releaseAgentLaunchHome } from './agent-launch-gatekeeper.js';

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
  readAuthority,
  assertMember,
  invoke,
}: {
  activation: AbortSignal;
  packageDigest: string;
  packageRoot?: string;
  plans: readonly AgentAdapterLaunchPlan[];
  fileResources?: readonly AgentAdapterFileResource[];
  readAuthority: () => Promise<LaunchAuthority | undefined>;
  assertMember: (context?: AgentAdapterV2HostContext) => void;
  invoke: Invoke;
}) {
  const processes = new Map<string, Set<AgentAdapterProcess>>();
  const profiles = new Map<string, Promise<string>>();
  const hasProfile = fileResources?.some(({ root }) => root === 'profile');

  async function retireSession(sessionId: string, release: boolean) {
    await Promise.all([...(processes.get(sessionId) ?? [])].map((child) => child.terminate()));
    const profile = release ? profiles.get(sessionId) : undefined;
    if (profile) {
      await releaseAgentLaunchHome(await profile);
      profiles.delete(sessionId);
    }
  }

  if (hasProfile)
    activation.addEventListener(
      'abort',
      () => {
        // The lifecycle owner terminates all Job-bound children before their private files are removed.
        void Promise.allSettled([...profiles.keys()].map((sessionId) => retireSession(sessionId, true)));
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
    const canLaunch = plans.some((plan) => plan.action === action);
    if (!canLaunch && !fileResources?.length) return invoke(action, params, signal);
    if (context?.action !== action || !context.cwd || typeof sessionId !== 'string')
      throw new HostProviderLaunchRejected('Agent launch session scope is unavailable');
    const revision = await currentRevision();
    async function assertCurrent() {
      if ((await currentRevision()) !== revision)
        throw new HostProviderLaunchRejected('Agent launch activation changed');
      assertMember(context);
    }
    let profile = profiles.get(sessionId);
    if (hasProfile && !profile) {
      profile = createAgentLaunchHome();
      profiles.set(sessionId, profile);
    }
    const sessionHome = await profile;
    const filePorts =
      fileResources &&
      createAgentFilePorts(fileResources, { workspace: context.cwd, profile: sessionHome }, assertCurrent);
    const stage = filePorts?.stageProfileFile;
    if (stage && filePorts)
      filePorts.stageProfileFile = (input, requested) => {
        if (processes.get(sessionId)?.size)
          throw new HostProviderLaunchRejected('Agent profile is in use by an admitted process');
        return stage(input, requested);
      };
    const coordinates =
      filePorts &&
      ({
        ...filePorts,
        async prepare({ hostSessionId }, requested) {
          if (hostSessionId !== sessionId) throw new HostProviderLaunchRejected('Agent profile session is unavailable');
          await assertCurrent();
          requested.throwIfAborted();
          return {
            cwd: context.cwd,
            profileHome: sessionHome,
            roleId: context.roleId,
            model: context.model,
            nativeSessionId:
              context.action === 'openSession' ? context.requestedNativeSessionId : context.nativeSessionId,
          };
        },
      } satisfies AgentAdapterNativeRuntime);
    if (!canLaunch) return invoke(action, params, signal, coordinates);
    let child: AgentAdapterProcess | undefined;
    const open = createAgentLaunchProcess({
      plans,
      action,
      packageRoot,
      workspace: context.cwd,
      sessionId,
      resumeSessionId: context.action === 'openSession' ? context.requestedNativeSessionId : context.nativeSessionId,
      model: context.model ?? (typeof params.model === 'string' ? params.model : undefined),
      prompt: action === 'startTurn' && typeof params.prompt === 'string' ? params.prompt : undefined,
      instructions:
        action === 'openSession' && typeof params.instructions === 'string' ? params.instructions : undefined,
      sessionHome,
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
