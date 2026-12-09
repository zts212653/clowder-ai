import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, parse, resolve } from 'node:path';
import type { AgentAdapterLaunchPlan } from '@clowder-ai/agent-contract';
import { isPathUnderRoots, pathsEqual } from '../../../../../utils/project-path.js';

type HelperInput = NonNullable<Extract<AgentAdapterLaunchPlan['executable'], { source: 'packageNode' }>['nativeInput']>;

export async function admitNativeHistoryFiles(
  sources: NonNullable<HelperInput['nativeFileEnvironment']>,
  environment: Readonly<Record<string, string | null>>,
  readEnvironment: (name: string) => string | undefined,
  home: string,
): Promise<[string, string | null][]> {
  const nativeHome = await realpath(home).catch(() => undefined);
  const roots = [nativeHome, ...Object.values(environment)].filter((root): root is string =>
    Boolean(root && !pathsEqual(root, parse(root).root)),
  );
  const entries = await Promise.all(
    sources.map(async ({ name, relativeTo }): Promise<[string, string | null] | undefined> => {
      const value = readEnvironment(name);
      if (value === undefined) return;
      let candidate = value;
      if (!isAbsolute(value)) {
        const base =
          (process.platform === 'win32'
            ? relativeTo?.win32
            : process.platform === 'darwin'
              ? relativeTo?.darwin
              : undefined) ?? relativeTo?.default;
        if (
          !base ||
          !nativeHome ||
          !value.split(/[\\/]/).every((piece) => /^[\w.-]+$/.test(piece) && piece !== '.' && piece !== '..')
        )
          return [name, null];
        const selected = base.environment && environment[base.environment];
        const directory = selected ? join(selected, base.environmentDirectory ?? '') : join(nativeHome, base.directory);
        candidate = resolve(directory, value);
        if (!isPathUnderRoots(candidate, [directory])) return [name, null];
      }
      if (!isPathUnderRoots(candidate, roots)) return [name, null];
      const file = await lstat(candidate).catch(() => undefined);
      const physical = file?.isFile() && (await realpath(candidate).catch(() => undefined));
      return [name, physical && pathsEqual(candidate, physical) ? physical : null];
    }),
  );
  return entries.filter((entry) => entry !== undefined);
}
