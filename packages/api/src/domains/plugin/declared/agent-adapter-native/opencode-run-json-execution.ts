import { constants } from 'node:fs';
import { access, lstat, realpath } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { resolveWindowsSpawnPlan } from '../../../../utils/cli-spawn-win.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import { sourceSemver } from '../../manager/local-directory-semver.js';
import { probeCliVersion } from '../agent-adapter/agent-adapter-platform-process.js';

export const openCodeNativeId = /^ses_[a-zA-Z0-9]+$/;

export function isCompatibleOpenCodeVersion(version: string): boolean {
  return sourceSemver.satisfies(version, '>=2.4.3');
}

export function parseOpenCodeVersion(banner: string): string | undefined {
  const match = /^opencode v(\d+\.\d+\.\d+)\s*$/im.exec(banner);
  return match && isCompatibleOpenCodeVersion(match[1]) ? match[1] : undefined;
}

export async function resolveOpenCodeExecutable(command: string | null, signal: AbortSignal, probe = probeCliVersion) {
  signal.throwIfAborted();
  if (!command) return;
  const plan = process.platform === 'win32' ? resolveWindowsSpawnPlan(command, []) : { command, shell: false };
  if (plan.shell || !isAbsolute(plan.command))
    throw new HostProviderLaunchRejected('OpenCode Run JSON executable path is not verified');
  const path = await realpath(plan.command);
  if (
    (process.platform === 'win32' && basename(path).toLowerCase() !== 'opencode.exe') ||
    !(await lstat(path)).isFile()
  )
    throw new HostProviderLaunchRejected('OpenCode Run JSON executable path is not verified');
  await access(path, constants.X_OK);
  const version = await probe(path, signal, parseOpenCodeVersion, { isolatedEnv: true });
  if (!version) throw new HostProviderLaunchRejected('OpenCode Run JSON requires native OpenCode 2.4.3 or newer');
  return { path, version };
}
