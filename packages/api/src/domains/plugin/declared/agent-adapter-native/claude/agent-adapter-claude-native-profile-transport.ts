import type { CatId } from '@cat-cafe/shared';
import {
  agentAdapterV2EventSchema as agentAdapterEventSchema,
  agentAdapterOpenResultSchema,
} from '@clowder-ai/agent-contract';
import { captureClaudeMcpConfig } from '../../../../cats/services/agents/providers/claude-mcp-config.js';
import { ExecutionAdmissionConflict } from '../../../../cats/services/agents/registry/AgentServiceUnavailableError.js';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import type { AgentService, ProviderCompactionObservation } from '../../../../cats/services/types.js';
import type { ResolveAgentAdapterV2Transport } from '../../agent-adapter/agent-adapter-access.js';
import type { prepareClaudeNativeProfileLease } from './agent-adapter-claude-native-profile.js';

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
