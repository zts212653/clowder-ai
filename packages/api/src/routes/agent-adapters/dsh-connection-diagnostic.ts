import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { z } from 'zod';
import type { AcpMcpServer } from '../../domains/cats/services/agents/providers/acp/types.js';
import type { createAgentAdapterV2Access } from '../../domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { officialDshClient } from '../../domains/plugin/declared/agent-adapter-official-clients.js';
import { resolveCliCommandOrBare } from '../../utils/cli-resolve.js';
import { resolveWindowsSpawnPlan } from '../../utils/cli-spawn-win.js';
import { type DshSetupLaunch, dshSetupBootstrap } from '../dsh-setup-launch.js';
import { resolveDshHome } from '../native-dsh-home.js';

const processControl =
  /^(?:AGENT_ADAPTER_|CAT_CAFE_|CLOWDER_|NODE_|ELECTRON_|LD_|DYLD_|PATH$|HOME$|USERPROFILE$|DSH_HOME$|SYSTEMROOT$|WINDIR$|COMSPEC$|PATHEXT$)/i;

const resultSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('passed'), sessionId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/) }),
  z.strictObject({
    outcome: z.enum(['partial', 'failed', 'unknown']),
    reasonCode: z.enum([
      'model_reply_unconfirmed',
      'tool_schema_rejected',
      'session_configuration_unavailable',
      'check_timed_out',
      'dsh_setup_start_failed',
      'dsh_setup_test_failed',
      'dsh_setup_credential_missing',
      'dsh_setup_auth_refresh_required',
    ]),
  }),
]);

export type RunDshConnectionDiagnostic = (input: {
  launch: Pick<DshSetupLaunch, 'command' | 'args' | 'cwd' | 'env'>;
  workspace: string;
  preferences: { model?: string; effort?: string };
  servers: AcpMcpServer[];
  credentialEnvName?: string;
  check: 'setup' | 'member';
  signal: AbortSignal;
  assertCurrent(): Promise<void>;
}) => Promise<z.infer<typeof resultSchema>>;

export function createDshConnectionDiagnostic(
  open: ReturnType<typeof createAgentAdapterV2Access>['openDiagnostic'],
): RunDshConnectionDiagnostic {
  return async ({
    launch,
    workspace,
    preferences,
    servers,
    credentialEnvName,
    check,
    signal: requested,
    assertCurrent,
  }) => {
    const bootstrap = dshSetupBootstrap(launch);
    const command = resolveCliCommandOrBare(bootstrap.command);
    const plan =
      process.platform === 'win32'
        ? resolveWindowsSpawnPlan(command, bootstrap.args)
        : { command, args: bootstrap.args, shell: false, env: undefined };
    if (plan.shell) throw Error('dsh_setup_custom_startup');
    const cwd = bootstrap.verifyCwd();
    const executable = await realpath(plan.command);
    const credential =
      credentialEnvName && /^[A-Za-z_][A-Za-z0-9_]*$/.test(credentialEnvName) && !processControl.test(credentialEnvName)
        ? credentialEnvName
        : undefined;
    const env = {
      ...Object.fromEntries(Object.entries(launch.env ?? {}).filter(([name]) => !processControl.test(name))),
      DSH_HOME: launch.env?.DSH_HOME || resolveDshHome(),
      ...plan.env,
      ...(credential && { [credential]: launch.env?.[credential] ?? process.env[credential] }),
    };
    const signal = AbortSignal.any([requested, AbortSignal.timeout(60_000)]);
    const child = await open(officialDshClient, {
      cwd: workspace,
      invocationId: randomUUID(),
      args: plan.args,
      recipe: { command: executable, cwd, preferences, servers, check },
      env,
      secretEnvironment: credential ? [credential] : undefined,
      signal,
      async assertCurrent() {
        await assertCurrent();
        bootstrap.verifyCwd();
      },
    });
    try {
      const decoder = new TextDecoder();
      let stdout = '';
      for await (const chunk of child.stdout) {
        stdout += decoder.decode(chunk, { stream: true });
        if (stdout.length > 4096) throw Error('dsh_setup_test_failed');
      }
      signal.throwIfAborted();
      await assertCurrent();
      const parsed = resultSchema.safeParse(JSON.parse(stdout + decoder.decode()));
      if (!parsed.success) throw Error('dsh_setup_test_failed');
      return parsed.data;
    } catch (error) {
      if (signal.aborted && !requested.aborted) return { outcome: 'unknown', reasonCode: 'check_timed_out' };
      throw error;
    } finally {
      await child.terminate();
    }
  };
}
