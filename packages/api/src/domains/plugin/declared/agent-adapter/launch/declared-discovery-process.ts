import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import type { AgentAdapterLaunchPlan, AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { validateProjectPath } from '../../../../../utils/project-path.js';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import { readAgentDirectoryEnvironment } from '../agent-file-resources.js';
import { createAgentLaunchInspection, createAgentLaunchProcess } from './agent-launch-gatekeeper.js';

/**
 * Resolve the workspace for a read-only discovery process.
 *
 * Detect/catalog probes have no project context of their own. The old default sent `tmpdir()`
 * straight into the launch gatekeeper, so an allowlist environment that does not include the
 * system temp directory rejected every probe. Prefer an explicitly supplied workspace (the
 * caller's admitted project root) when the same `validateProjectPath` safety check accepts it;
 * fall back to the previous temp behavior only when no admitted candidate exists.
 */
export async function resolveDeclaredDiscoveryWorkspace(input: { cwd?: string; workspace?: string }) {
  if (input.cwd) return input.cwd;
  if (input.workspace) {
    const admitted = await validateProjectPath(input.workspace);
    if (admitted) return admitted;
  }
  return realpath(tmpdir());
}

export async function declaredDiscoveryProcess(input: {
  action: 'detect' | 'catalog';
  plans: readonly AgentAdapterLaunchPlan[];
  packageRoot?: string;
  cwd?: string;
  workspace?: string;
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
    workspace: await resolveDeclaredDiscoveryWorkspace(input),
    nativeCommand: input.command,
    sessionId: requestId,
    model: input.model,
    activation: input.lifetime,
    assertCurrent: input.assertCurrent,
    // A version probe needs the real command, not the durable provider-tree owner: the latter's
    // cold Windows handshake alone can exceed the detection budget. Catalog stays on the full host.
    discovery: input.action === 'detect',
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
