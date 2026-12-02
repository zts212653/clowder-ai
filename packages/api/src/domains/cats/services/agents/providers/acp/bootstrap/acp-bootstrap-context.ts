import { realpathSync } from 'node:fs';
import { dirname, resolve, win32 } from 'node:path';
import { isDshLauncher } from '@cat-cafe/shared';
import { resolveAcpHostPolicy } from '../../../../../../../config/acp-host-policy.js';
import type { AcpVariantConfig } from '../../../../../../../config/cat-config-loader.js';
import { buildChildEnv } from '../../../../../../../utils/cli-spawn.js';
import type { PoolKey } from '../AcpProcessPool.js';
import { resolveAcpBootstrapArgs, resolveAcpBootstrapCommand, resolveAcpBootstrapCwd } from '../acp-bootstrap-cwd.js';
import { isExplicitAcpBootstrapRoot } from './acp-bootstrap-root.js';
import { auditedWindowsAcpStartup } from './acp-bootstrap-startup-policy.js';
import { WindowsAcpBootstrapError } from './acp-bootstrap-windows-error.js';

export interface AcpBootstrapContext {
  projectRoot: string;
  command: string;
  args: string[];
  model?: string;
  poolKey: PoolKey;
}
export interface VerifiedAcpBootstrapContext extends AcpBootstrapContext {
  cwd: string;
  isolation?: string;
  verifyCwd: (command?: string, args?: string[], env?: NodeJS.ProcessEnv) => string;
}
export function resolveAcpBootstrap(
  projectRoot: string,
  profileId: string,
  acpConfig: AcpVariantConfig,
  effectiveModel: string,
): AcpBootstrapContext {
  const model = effectiveModel.trim() || undefined;
  return {
    projectRoot,
    command: resolveAcpBootstrapCommand(projectRoot, acpConfig.command),
    args: resolveAcpBootstrapArgs(projectRoot, acpConfig.startupArgs, { base_model: model, model }),
    model,
    poolKey: { projectPath: projectRoot, providerProfile: profileId },
  };
}

/** Classify the startup policy, then freeze the chosen root for this pool. */
export function verifyAcpBootstrap(
  base: AcpBootstrapContext,
  profileId: string,
  bootstrapRoot?: string,
  env?: Record<string, string>,
  strictRoot = false,
  launch: { readonly command: string; readonly args: readonly string[] } = base,
): VerifiedAcpBootstrapContext {
  const isolatedDshRoot =
    process.platform === 'win32' && isDshLauncher(base.command, base.args)
      ? process.env.CAT_CAFE_DSH_ACP_BOOTSTRAP_ROOT || undefined
      : undefined;
  if (isolatedDshRoot !== undefined) {
    if (
      !isExplicitAcpBootstrapRoot(isolatedDshRoot) ||
      win32.parse(realpathSync(base.projectRoot)).root.toLowerCase() !==
        win32.parse(resolve(isolatedDshRoot)).root.toLowerCase() ||
      resolveAcpHostPolicy().bootstrapMode !== 'strict' ||
      (strictRoot && bootstrapRoot && resolve(bootstrapRoot).toLowerCase() !== resolve(isolatedDshRoot).toLowerCase())
    )
      throw new Error('dsh_setup_bootstrap_root_invalid');
    bootstrapRoot = isolatedDshRoot;
    strictRoot = true;
  }
  const isolation = auditedWindowsAcpStartup(
    launch.command,
    [...launch.args],
    buildChildEnv(env, { workingDirectory: base.projectRoot }),
    isolatedDshRoot,
  );
  if (isolatedDshRoot && isolation !== 'dsh-desktop-0.2.2-rc.5')
    throw new Error('dsh_setup_bootstrap_startup_unverified');
  const options = {
    allowVolumeRootDelete: isolation === 'dsh-desktop-0.2.2-rc.5' || (!strictRoot && isolation !== undefined),
    preserveExistingPermissions: strictRoot,
  };
  const resolveCwd = (root: string | undefined, allowFallback: false | undefined) => {
    try {
      return resolveAcpBootstrapCwd(base.projectRoot, profileId, root, undefined, undefined, allowFallback, options);
    } catch (error) {
      if (isolatedDshRoot && error instanceof WindowsAcpBootstrapError)
        throw new Error('dsh_setup_bootstrap_root_untrusted', { cause: error });
      throw error;
    }
  };
  const cwd = resolveCwd(bootstrapRoot, strictRoot ? false : undefined);
  const verifyCwd = (
    command = launch.command,
    args = [...launch.args],
    childEnv = buildChildEnv(env, { workingDirectory: cwd }),
  ) => {
    if (isolation && auditedWindowsAcpStartup(command, args, childEnv, isolatedDshRoot) !== isolation) {
      if (isolatedDshRoot) throw new Error('dsh_setup_bootstrap_startup_changed');
      throw new Error('Windows ACP bootstrap startup policy changed; refusing cold start');
    }
    return resolveCwd(dirname(cwd), false);
  };
  return { ...base, cwd, isolation, verifyCwd };
}
