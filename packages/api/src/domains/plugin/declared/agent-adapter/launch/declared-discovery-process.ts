import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import type { AgentAdapterLaunchPlan, AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import { readAgentDirectoryEnvironment } from '../agent-file-resources.js';
import { createAgentLaunchInspection, createAgentLaunchProcess } from './agent-launch-gatekeeper.js';

export async function declaredDiscoveryProcess(input: {
  action: 'detect' | 'catalog';
  plans: readonly AgentAdapterLaunchPlan[];
  packageRoot?: string;
  cwd?: string;
  command?: string;
  model?: string;
  lifetime: AbortSignal;
  signal: AbortSignal;
  assertCurrent(): Promise<void>;
  run(params: { requestId: string; planId: string }, ports: AgentAdapterNativeRuntime): Promise<unknown>;
}) {
  const plan = input.plans.find(({ action }) => action === input.action);
  if (!plan) throw new HostProviderLaunchRejected('Agent discovery plan is unavailable');
  if (input.action === 'detect') {
    const availability = await createAgentLaunchInspection([plan], input.packageRoot)(input.signal);
    if (availability.status !== 'ready') return availability;
  }
  const requestId = randomUUID();
  const openProcess = createAgentLaunchProcess({
    plans: [plan],
    action: input.action,
    packageRoot: input.packageRoot,
    workspace: input.cwd ?? (await realpath(tmpdir())),
    nativeCommand: input.command,
    sessionId: requestId,
    model: input.model,
    activation: input.lifetime,
    assertCurrent: input.assertCurrent,
    async prepareHelperInput({ nativePathEnvironment, catalogEnvironment }, _runHome, _profileHome, signal) {
      const nativeEnvironment = await readAgentDirectoryEnvironment(
        nativePathEnvironment ?? [],
        (name) => process.env[name],
        true,
      );
      signal.throwIfAborted();
      return {
        metadata: {
          hostHome: homedir(),
          nativeEnvironment,
          environmentDefaults: Object.fromEntries((catalogEnvironment ?? []).map((name) => [name, process.env[name]])),
        },
      };
    },
  });
  let launch: ReturnType<typeof openProcess> | undefined;
  try {
    return await input.run(
      { requestId, planId: plan.id },
      {
        async openProcess(request, signal) {
          if (launch) throw new HostProviderLaunchRejected('Agent discovery already opened its process');
          return (launch = openProcess(request, signal));
        },
      },
    );
  } finally {
    const child = await launch?.catch(() => undefined);
    await child?.terminate();
  }
}
