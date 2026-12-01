import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { readLinkedRootState } from '../../domains/workspace/roots/workspace-linked-root-store.js';

/** Keep connected, explicit directory selections for this account and connection generation. */
export function selectedWorktreeRoots(userId: string, state: ReturnType<typeof readLinkedRootState>) {
  return state.operations
    .filter(
      (op) =>
        op.userId === userId &&
        op.source?.kind === 'directory-selection' &&
        [op.expectedEpoch, op.expectedEpoch + 1].includes(state.rootEpochs[op.rootId] ?? 0) &&
        state.roots.some((root) => root.id === op.rootId && root.path === op.root),
    )
    .map((op) => op.root);
}

const git = promisify(execFile);

/** Only the configured deployment may resolve a linked checkout to its primary repository. */
export async function deploymentWorktreeRepo(runtimeRepo: string): Promise<string | undefined> {
  try {
    const { stdout } = await git(
      'git',
      ['-C', runtimeRepo, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      {
        timeout: 5000,
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
      },
    );
    const common = await realpath(stdout.trim());
    if (basename(common) === '.git') return dirname(common);
  } catch {
    // A packaged Host may have no deployment checkout.
  }
  return undefined;
}

export async function managedWorktreeRepos(
  userId: string,
  runtimeRepo: string,
  warn: (message: string) => void = (message) => process.emitWarning(message),
) {
  const deployment = await deploymentWorktreeRepo(runtimeRepo);
  const roots = new Set<string>(deployment ? [deployment] : []);
  let selections: string[];
  try {
    selections = selectedWorktreeRoots(userId, readLinkedRootState());
  } catch {
    warn('Worktree history: unable to read optional connected directories.');
    return [...roots];
  }
  for (const path of selections) {
    if (roots.has(path) || (await realpath(path).catch(() => undefined)) !== path) continue;
    if ((await lstat(join(path, '.git')).catch(() => undefined))?.isDirectory()) roots.add(path);
  }
  return [...roots];
}
