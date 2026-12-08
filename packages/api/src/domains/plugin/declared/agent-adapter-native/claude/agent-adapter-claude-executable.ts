import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { resolveCliCommand } from '../../../../../utils/cli-resolve.js';
import { resolveCmdShimScript } from '../../../../../utils/cli-spawn-win.js';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import { probeCliVersion } from '../../agent-adapter/agent-adapter-platform-process.js';

const minimumClaudePatch = { managed: 334, 'native-profile': 335 } as const;
type ClaudeExecutablePurpose = keyof typeof minimumClaudePatch;

export function parseClaudeStableVersion(
  banner: string,
  purpose: ClaudeExecutablePurpose = 'managed',
): string | undefined {
  const version = /^\s*((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))[ \t]+\(Claude Code\)\s*$/.exec(banner)?.[1];
  return version && meetsMinimum(version, minimumClaudePatch[purpose]) ? version : undefined;
}

function meetsMinimum(version: string, minimumPatch: number): boolean {
  const [major, minor, patch] = version.split('.').map(Number);
  return (
    [major, minor, patch].every(Number.isSafeInteger) &&
    (major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= minimumPatch))))
  );
}

function rejected(reason: string): never {
  throw new HostProviderLaunchRejected(`Claude Code SDK: ${reason}`);
}

export async function resolveClaudeExecutable(
  signal: AbortSignal,
  command?: string,
  purpose: ClaudeExecutablePurpose = 'managed',
) {
  signal.throwIfAborted();
  const selected = command ?? resolveCliCommand('claude');
  if (!selected) return;
  if (!isAbsolute(selected)) rejected('native executable is not an absolute path');
  const windows = process.platform === 'win32';
  const entry = windows && /\.cmd$/i.test(selected) ? resolveCmdShimScript(selected) : selected;
  if (!entry || !isAbsolute(entry)) rejected('native executable is not available');
  const executable = await realpath(entry).catch(() => undefined);
  const file = executable && (await lstat(executable).catch(() => undefined));
  if (!executable || !file || !file.isFile() || (windows && !/\.exe$/i.test(executable)))
    rejected('native executable is not a canonical executable file');
  signal.throwIfAborted();
  const version = await probeCliVersion(executable, signal, (banner) => parseClaudeStableVersion(banner, purpose), {
    isolatedEnv: true,
  });
  const minimumPatch = minimumClaudePatch[purpose];
  if (!version) rejected(`native executable requires a stable Claude Code version of at least 2.1.${minimumPatch}`);
  return {
    executable,
    version,
    supportsWindowsLocalProfile: windows && meetsMinimum(version, minimumClaudePatch['native-profile']),
  };
}

export async function inspectClaudeExecutable(signal: AbortSignal) {
  try {
    const native = await resolveClaudeExecutable(signal);
    return native ? { status: 'ready' as const, version: native.version } : { status: 'not-installed' as const };
  } catch {
    signal.throwIfAborted();
    return { status: 'unavailable' as const, reason: 'claude_v2_native_executable_unavailable' };
  }
}
