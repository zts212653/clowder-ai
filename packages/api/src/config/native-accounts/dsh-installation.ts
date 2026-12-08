import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { resolveCliCommand } from '../../utils/cli-resolve.js';

export interface DshNativeLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly projectRoot: string;
  readonly packagePath: string;
  readonly profile: string;
}

const semver = createRequire(import.meta.url)('semver') as {
  valid(version: string): string | null;
  gte(version: string, minimum: string): boolean;
};

export function isSupportedStandaloneDshVersion(version: unknown): version is string {
  return typeof version === 'string' && semver.valid(version) !== null && semver.gte(version, '0.2.0-rc.2');
}

/** Recognize the installed public contract qualified by the native wire probe.
 * Unknown wrappers, arbitrary patches and versions below the minimum keep ordinary ACP only. */
export function inspectDshNativeLaunch(
  input: Omit<DshNativeLaunch, 'packagePath' | 'profile'>,
): DshNativeLaunch | null {
  try {
    const command = resolveCliCommand(input.command);
    if (!command) return null;
    let entry = realpathSync(command),
      args = [...input.args];
    if (/^node(?:\.exe)?$/i.test(basename(command))) {
      const script = args.shift();
      if (!script) return null;
      const selected = resolve(input.projectRoot, script);
      entry = realpathSync(selected);
      if (
        process.platform === 'win32' &&
        (!lstatSync(selected).isFile() || selected.toLowerCase() !== entry.toLowerCase())
      )
        return null;
    } else if (!/^dsh(?:\.(?:exe|cmd|bat))?$/i.test(basename(command))) return null;
    if (!/(?:^|[/\\])lib[/\\]bin\.js$/.test(entry) || args.length !== 2 || args[0] !== '--profile' || !args[1])
      return null;
    if (!/^[A-Za-z0-9_-]+$/.test(args[1])) return null;
    const packagePath = join(dirname(dirname(entry)), 'package.json');
    if (process.platform === 'win32' && !lstatSync(packagePath).isFile()) return null;
    const manifest: unknown = JSON.parse(readFileSync(packagePath, 'utf8'));
    if (
      !manifest ||
      typeof manifest !== 'object' ||
      !('name' in manifest) ||
      !('version' in manifest) ||
      manifest.name !== '@deepseek-ai/dsh' ||
      !isSupportedStandaloneDshVersion(manifest.version)
    )
      return null;
    return Object.freeze({
      ...input,
      command,
      args: Object.freeze([...input.args]),
      env: Object.freeze({ ...input.env }),
      packagePath,
      profile: args[1],
    });
  } catch {
    return null;
  }
}
