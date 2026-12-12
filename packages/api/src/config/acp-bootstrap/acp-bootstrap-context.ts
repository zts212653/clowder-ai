import { realpathSync } from 'node:fs';
import { dirname, resolve, win32 } from 'node:path';
import { isDshLauncher } from '@cat-cafe/shared';
import { readDshCheckBinding } from '../../routes/dsh-check-launch.js';
import { buildChildEnv } from '../../utils/cli-spawn.js';
import { resolveAcpHostPolicy } from '../acp-host-policy.js';
import type { AcpVariantConfig } from '../cat-config-loader.js';
import {
  resolveAcpBootstrapArgs,
  resolveAcpBootstrapCommand,
  resolveAcpBootstrapCwd,
  resolveAcpBootstrapCwdAsync,
} from './acp-bootstrap-cwd.js';
import { isExplicitAcpBootstrapRoot } from './acp-bootstrap-root.js';
import { auditedWindowsAcpStartup } from './acp-bootstrap-startup-policy.js';
import { WindowsAcpBootstrapError } from './acp-bootstrap-windows-error.js';

export interface AcpBootstrapContext {
  projectRoot: string;
  command: string;
  args: string[];
  model?: string;
  poolKey: { projectPath: string; providerProfile: string };
}
export interface VerifiedAcpBootstrapContext extends AcpBootstrapContext {
  cwd: string;
  isolation?: string;
  dshDefaultModel?: string;
  verifyCwd: (command?: string, args?: string[], env?: NodeJS.ProcessEnv) => string;
}
export interface VerifiedAcpBootstrapContextAsync extends Omit<VerifiedAcpBootstrapContext, 'verifyCwd'> {
  verifyCwd: (command?: string, args?: string[], env?: NodeJS.ProcessEnv) => Promise<string>;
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

function readDefaultModel(command: string, args: readonly string[], cwd: string) {
  // The saved member route precedes optional Host-only overlays such as credentials and L0.
  const start = args[0] === '--expose-internals' ? 2 : 0;
  const profile = args.slice(start, start + 4);
  if (profile.length === 2 && profile[0] === '--profile' && profile[1] === 'acp')
    return JSON.stringify(['deepseek-official', 'deepseek-v4-flash']);
  if (profile[2] !== '--patch') return undefined;
  try {
    const { route } = readDshCheckBinding({ command, args: profile, cwd, env: {} });
    return JSON.stringify([route.provider, route.model]);
  } catch {
    return undefined;
  }
}

/** Classify the startup policy, then freeze the chosen root for this pool. */
export function verifyAcpBootstrap(
  base: AcpBootstrapContext,
  profileId: string,
  bootstrapRoot?: string,
  env?: Record<string, string>,
  strictRoot = false,
  launch: { readonly command: string; readonly args: readonly string[]; readonly env?: NodeJS.ProcessEnv } = base,
): VerifiedAcpBootstrapContext {
  const isWindowsDsh = process.platform === 'win32' && isDshLauncher(base.command, base.args);
  const isolatedDshRoot = isWindowsDsh ? process.env.CAT_CAFE_DSH_ACP_BOOTSTRAP_ROOT || undefined : undefined;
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
  const startupEnv = launch.env ?? buildChildEnv(env, { workingDirectory: base.projectRoot });
  const isolation = auditedWindowsAcpStartup(launch.command, [...launch.args], startupEnv, isolatedDshRoot);
  if (isolatedDshRoot && !isolation?.startsWith('dsh-desktop-'))
    throw new Error('dsh_setup_bootstrap_startup_unverified');
  const proofRoot = isolatedDshRoot ?? base.projectRoot;
  // Discover defaults without changing directory admission or L0 startup checks.
  const defaultModelIsolation =
    isWindowsDsh && (isolation ?? auditedWindowsAcpStartup(launch.command, [...launch.args], startupEnv, proofRoot));
  const dshDefaultModel =
    defaultModelIsolation && defaultModelIsolation.startsWith('dsh-desktop-')
      ? readDefaultModel(launch.command, launch.args, base.projectRoot)
      : undefined;
  const options = {
    allowVolumeRootDelete: isolation?.startsWith('dsh-desktop-') || (!strictRoot && isolation !== undefined),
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
    childEnv = launch.env ?? buildChildEnv(env, { workingDirectory: cwd }),
  ) => {
    const expected = isolation ?? (dshDefaultModel ? defaultModelIsolation : undefined);
    if (
      expected &&
      auditedWindowsAcpStartup(command, args, childEnv, dshDefaultModel ? proofRoot : isolatedDshRoot) !== expected
    ) {
      if (isolatedDshRoot) throw new Error('dsh_setup_bootstrap_startup_changed');
      throw new Error('Windows ACP bootstrap startup policy changed; refusing cold start');
    }
    if (dshDefaultModel && readDefaultModel(command, args, base.projectRoot) !== dshDefaultModel)
      throw new Error('dsh_setup_bootstrap_startup_changed');
    return resolveCwd(dirname(cwd), false);
  };
  return { ...base, cwd, isolation, dshDefaultModel, verifyCwd };
}

/**
 * Non-blocking launch-time form of `verifyAcpBootstrap`. The classification inputs are still
 * verified exactly as before; only the directory admission runs through async fs/PowerShell.
 */
export async function verifyAcpBootstrapAsync(
  base: AcpBootstrapContext,
  profileId: string,
  bootstrapRoot?: string,
  env?: Record<string, string>,
  strictRoot = false,
  launch: { readonly command: string; readonly args: readonly string[]; readonly env?: NodeJS.ProcessEnv } = base,
): Promise<VerifiedAcpBootstrapContextAsync> {
  const isWindowsDsh = process.platform === 'win32' && isDshLauncher(base.command, base.args);
  const isolatedDshRoot = isWindowsDsh ? process.env.CAT_CAFE_DSH_ACP_BOOTSTRAP_ROOT || undefined : undefined;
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
  const startupEnv = launch.env ?? buildChildEnv(env, { workingDirectory: base.projectRoot });
  const isolation = auditedWindowsAcpStartup(launch.command, [...launch.args], startupEnv, isolatedDshRoot);
  if (isolatedDshRoot && !isolation?.startsWith('dsh-desktop-'))
    throw new Error('dsh_setup_bootstrap_startup_unverified');
  const proofRoot = isolatedDshRoot ?? base.projectRoot;
  const defaultModelIsolation =
    isWindowsDsh && (isolation ?? auditedWindowsAcpStartup(launch.command, [...launch.args], startupEnv, proofRoot));
  const dshDefaultModel =
    defaultModelIsolation && defaultModelIsolation.startsWith('dsh-desktop-')
      ? readDefaultModel(launch.command, launch.args, base.projectRoot)
      : undefined;
  const options = {
    allowVolumeRootDelete: isolation?.startsWith('dsh-desktop-') || (!strictRoot && isolation !== undefined),
    preserveExistingPermissions: strictRoot,
  };
  const resolveCwd = async (root: string | undefined, allowFallback: false | undefined) => {
    try {
      return await resolveAcpBootstrapCwdAsync(
        base.projectRoot,
        profileId,
        root,
        undefined,
        undefined,
        allowFallback,
        options,
      );
    } catch (error) {
      if (isolatedDshRoot && error instanceof WindowsAcpBootstrapError)
        throw new Error('dsh_setup_bootstrap_root_untrusted', { cause: error });
      throw error;
    }
  };
  const cwd = await resolveCwd(bootstrapRoot, strictRoot ? false : undefined);
  const verifyCwd = async (
    command = launch.command,
    args = [...launch.args],
    childEnv = launch.env ?? buildChildEnv(env, { workingDirectory: cwd }),
  ) => {
    const expected = isolation ?? (dshDefaultModel ? defaultModelIsolation : undefined);
    if (
      expected &&
      auditedWindowsAcpStartup(command, args, childEnv, dshDefaultModel ? proofRoot : isolatedDshRoot) !== expected
    ) {
      if (isolatedDshRoot) throw new Error('dsh_setup_bootstrap_startup_changed');
      throw new Error('Windows ACP bootstrap startup policy changed; refusing cold start');
    }
    if (dshDefaultModel && readDefaultModel(command, args, base.projectRoot) !== dshDefaultModel)
      throw new Error('dsh_setup_bootstrap_startup_changed');
    return resolveCwd(dirname(cwd), false);
  };
  return { ...base, cwd, isolation, dshDefaultModel, verifyCwd };
}
