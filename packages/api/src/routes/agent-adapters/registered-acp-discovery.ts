import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import { isDshLauncher } from '@cat-cafe/shared/dsh-launcher';
import { type AgentAccessDetection, agentAccessDetectionSchema } from '@clowder-ai/agent-contract';
import { z } from 'zod';
import { getRegisteredAcpConfig } from '../../config/cat-config-loader.js';
import { retiredAgentExecutionFailure } from '../../domains/cats/services/agents/registry/retired-agent-execution.js';
import { resolveRuntimeMemberSessionRef } from '../../domains/plugin/declared/agent-adapter-official-clients.js';
import { resolveCliCommand } from '../../utils/cli-resolve.js';
import { resolveDshSetupLaunch } from '../dsh-setup-launch.js';
import { dshLauncherProfileState } from '../native-dsh-profile.js';

const publicEnvironment = agentAccessDetectionSchema.shape.candidates.element.shape.env;
const registeredLaunchSchema = z.object({
  command: z.string().min(1),
  startupArgs: z.array(z.string()),
  transport: z.enum(['stdio', 'httpstream']).optional(),
  agentProvider: z.string().nullable().optional(),
  protocolAdapter: z.literal('icode').optional(),
});

/** Historical DSH setup flags are based on registered profile files and never launch the saved command. */
function supportsSavedDshSetup(
  { command, startupArgs, transport }: z.infer<typeof registeredLaunchSchema>,
  projectRoot: string,
) {
  if (transport === 'httpstream') return false;
  try {
    resolveDshSetupLaunch(command, startupArgs, projectRoot);
    return true;
  } catch {
    return false;
  }
}

/** Discovery only projects already-saved custom ACP members; it never starts a launcher or opens credentials. */
export function readRegisteredAcpCandidates(projectRoot: string): AgentAccessDetection['candidates'] {
  return Object.values(catRegistry.getAllConfigs()).flatMap((cat) => {
    if (cat.carrier !== 'acp') return [];
    const launch = registeredLaunchSchema.safeParse(
      getRegisteredAcpConfig(cat.id, projectRoot, { persistMigrations: false }),
    );
    if (!launch.success || retiredAgentExecutionFailure(cat, launch.data)) return [];
    const acp = launch.data;
    const savedProvider = cat.agentProvider === undefined ? acp.agentProvider : cat.agentProvider;
    if (savedProvider) return [];
    const resolvedProvider = resolveRuntimeMemberSessionRef(cat, undefined, acp.agentProvider);
    if (resolvedProvider && 'pluginId' in resolvedProvider) return [];

    const { command, startupArgs, transport } = acp;
    const executable = isAbsolute(command) ? command : resolveCliCommand(command);
    const script = startupArgs.find((arg) => /(?:\.m?js|\.cjs)$/.test(arg));
    const installed = Boolean(
      executable && existsSync(executable) && (!script || existsSync(resolve(projectRoot, script))),
    );
    const environment = publicEnvironment.safeParse(cat.env);
    const profile = dshLauncherProfileState(command, startupArgs, projectRoot, environment.data?.DSH_HOME);
    const dshSetupSupported = installed && supportsSavedDshSetup(acp, projectRoot);
    const isDsh =
      isDshLauncher(command, startupArgs) ||
      dshSetupSupported ||
      (profile !== undefined && profile !== 'custom_startup');
    const mayExposeStartup =
      profile !== 'acp_profile_invalid' &&
      ![command, ...startupArgs].some((arg) =>
        /(?:api[_-]?key|token|password|secret|authorization|https?:\/\/)/i.test(arg),
      );
    return [
      {
        id: 'acp:' + cat.id,
        label: isDsh ? 'DSH' : cat.displayName,
        clientId: 'acp',
        installed,
        models: [],
        defaultsStatus: 'session_only',
        ...(isDsh ? { onboardingEligible: false } : {}),
        ...(dshSetupSupported ? { dshSetupSupported: true } : {}),
        ...(profile && profile !== 'custom_startup' ? { discoveryStatus: installed ? profile : 'not_installed' } : {}),
        ...(mayExposeStartup ? { command, startupArgs, acp: { command, startupArgs, transport } } : {}),
        ...(environment.success && environment.data && Object.keys(environment.data).length
          ? { env: environment.data }
          : {}),
      },
    ];
  });
}
