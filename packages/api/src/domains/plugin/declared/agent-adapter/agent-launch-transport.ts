import type {
  AgentAdapterLaunchPlan,
  AgentAdapterNativeRuntime,
  AgentAdapterOperation,
  AgentAdapterProcess,
} from '@clowder-ai/agent-contract';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import type { PluginInstanceRecord } from '../../host-inventory/types.js';
import type { AgentAdapterV2HostContext } from '../agent-adapter-session-provider.js';
import { createAgentLaunchProcess } from './agent-launch-gatekeeper.js';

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
  readAuthority,
  assertMember,
  invoke,
}: {
  activation: AbortSignal;
  packageDigest: string;
  packageRoot?: string;
  plans: readonly AgentAdapterLaunchPlan[];
  readAuthority: () => Promise<LaunchAuthority | undefined>;
  assertMember: (context?: AgentAdapterV2HostContext) => void;
  invoke: Invoke;
}) {
  const processes = new Map<string, Set<AgentAdapterProcess>>();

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
          await Promise.all([...(processes.get(sessionId) ?? [])].map((child) => child.terminate()));
      }
    }

    assertMember(context);
    if (!plans.some((plan) => plan.action === action)) return invoke(action, params, signal);
    if (context?.action !== action || !context.cwd || typeof sessionId !== 'string')
      throw new HostProviderLaunchRejected('Agent launch session scope is unavailable');
    const revision = await currentRevision();
    let child: AgentAdapterProcess | undefined;
    const open = createAgentLaunchProcess({
      plans,
      action,
      packageRoot,
      workspace: context.cwd,
      sessionId,
      resumeSessionId: context.action === 'openSession' ? context.requestedNativeSessionId : undefined,
      model: typeof params.model === 'string' ? params.model : undefined,
      prompt: action === 'startTurn' && typeof params.prompt === 'string' ? params.prompt : undefined,
      activation,
      async assertCurrent() {
        if ((await currentRevision()) !== revision)
          throw new HostProviderLaunchRejected('Agent launch activation changed');
        assertMember(context);
      },
      onRetired() {
        const active = processes.get(sessionId);
        if (!active || !child) return;
        active.delete(child);
        if (active.size === 0) processes.delete(sessionId);
      },
    });
    try {
      return await invoke(action, params, signal, {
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
