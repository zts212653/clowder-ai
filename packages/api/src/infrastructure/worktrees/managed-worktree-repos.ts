import { lstat, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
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

export async function managedWorktreeRepos(userId: string, runtimeRepo: string) {
  const candidates = new Set([resolve(runtimeRepo), ...selectedWorktreeRoots(userId, readLinkedRootState())]);
  const roots = await Promise.all(
    [...candidates].map(async (path) => {
      const canonical = await realpath(path).catch(() => undefined);
      if (canonical !== path) return undefined;
      const gitDir = await lstat(join(path, '.git')).catch(() => undefined);
      return gitDir?.isDirectory() ? path : undefined;
    }),
  );
  return roots.filter((path): path is string => Boolean(path));
}
