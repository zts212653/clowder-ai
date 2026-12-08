import { existsSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCliProcessOwnerDirectory } from './cli-process-ownership.js';

export function resolveCliSupervisorNodeArgs(moduleUrl = import.meta.url): string[] {
  const jsPath = fileURLToPath(new URL('./cli-supervisor.js', moduleUrl));
  if (existsSync(jsPath)) return [jsPath];

  const tsPath = fileURLToPath(new URL('./cli-supervisor.ts', moduleUrl));
  // The source supervisor needs the TypeScript loader only. API preloads belong to the parent.
  if (existsSync(tsPath)) return ['--import', import.meta.resolve('tsx'), tsPath];

  return [jsPath];
}

export interface UnixSupervisedSpawnPlanOptions {
  env?: NodeJS.ProcessEnv;
  killGraceMs: number;
  parentPid?: number;
  socketDirectory?: string;
}

export interface UnixSupervisedSpawnPlan {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

/**
 * Wrap a Unix child in the Clowder AI lifecycle supervisor.
 *
 * All production-owned CLI/host processes use this same seam so API death,
 * graceful close, and forced close terminate the complete descendant tree.
 */
export function buildUnixSupervisedSpawnPlan(
  command: string,
  args: readonly string[],
  options: UnixSupervisedSpawnPlanOptions,
): UnixSupervisedSpawnPlan {
  const env = { ...options.env };
  if (env.CAT_CAFE_DATA_DIR) {
    env.CAT_CAFE_DATA_DIR = dirname(resolveCliProcessOwnerDirectory(env.CAT_CAFE_DATA_DIR));
  }
  if (isAbsolute(command)) {
    const binDir = dirname(command);
    env.PATH = env.PATH ? `${binDir}:${env.PATH}` : binDir;
  }

  return {
    command: process.execPath,
    args: [...resolveCliSupervisorNodeArgs(), '--', command, ...args],
    env: {
      ...env,
      CAT_CAFE_SUPERVISOR_PARENT_PID: String(options.parentPid ?? process.pid),
      CAT_CAFE_SUPERVISOR_KILL_GRACE_MS: String(Math.max(1, options.killGraceMs)),
      ...(options.socketDirectory ? { CAT_CAFE_SUPERVISOR_SOCKET_DIR: options.socketDirectory } : {}),
    },
  };
}
