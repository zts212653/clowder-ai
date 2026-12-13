import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import type { AgentAdapterLaunchPlan, AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import { readAgentDirectoryEnvironment } from '../agent-file-resources.js';
import {
  createDeclaredReadonlyProcess,
  type DeclaredReadonlyLaunch,
  resolveDeclaredReadonlyLaunch,
} from './declared-readonly-process.js';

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
  let resolvedLaunch: DeclaredReadonlyLaunch | undefined;
  if (input.action === 'detect') {
    const launch = await resolveDeclaredReadonlyLaunch(plan, input.model, input.packageRoot).catch(() => null);
    input.signal.throwIfAborted();
    if (launch === null) return { status: 'unavailable', reason: 'native_executable_unavailable' };
    if (!launch) return { status: 'not-installed' };
    resolvedLaunch = launch;
  }
  const requestId = randomUUID();
  const openProcess = createDeclaredReadonlyProcess({
    action: input.action,
    plan,
    packageRoot: input.packageRoot,
    workspace: input.cwd,
    command: input.command,
    model: input.model,
    launch: resolvedLaunch,
    lifetime: input.lifetime,
    signal: input.signal,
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
  let opened: ReturnType<typeof openProcess> | undefined;
  try {
    await input.assertCurrent();
    const result = await input.run(
      { requestId, planId: plan.id },
      {
        async openProcess(request, signal) {
          if (opened) throw new HostProviderLaunchRejected('Agent discovery already opened its process');
          return (opened = openProcess(request, signal));
        },
      },
    );
    await input.assertCurrent();
    return result;
  } finally {
    const child = await opened?.catch(() => undefined);
    await child?.terminate();
  }
}
