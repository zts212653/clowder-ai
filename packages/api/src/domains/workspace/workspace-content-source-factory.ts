import { resolveCurrentWorkspaceContentRoot } from './roots/workspace-content-root-resolution.js';
import { WorkspaceContentSourceService } from './workspace-content-source.js';
import { createWorkspaceRootRead, WorkspaceSecurityError } from './workspace-security.js';

export async function resolveWorkspaceContentRoot(worktreeId: string, inventory = createWorkspaceRootRead()) {
  const resolved = await resolveCurrentWorkspaceContentRoot(worktreeId, inventory.worktrees, inventory.linked);
  if (!resolved) throw new WorkspaceSecurityError('Workspace root is not durably registered', 'NOT_FOUND');
  return resolved;
}

export function createWorkspaceContentSource(
  ownerUserId: string,
  inventory?: ReturnType<typeof createWorkspaceRootRead>,
): WorkspaceContentSourceService {
  return new WorkspaceContentSourceService({
    ownerUserId,
    resolveWorktreeRoot: (worktreeId) => resolveWorkspaceContentRoot(worktreeId, inventory),
  });
}
