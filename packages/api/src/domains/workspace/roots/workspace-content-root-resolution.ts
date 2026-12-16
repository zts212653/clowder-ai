import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolveDefaultThreadWorkspace } from '../../cats/services/agents/invocation/default-thread-workspace.js';
import {
  durableIdForCanonicalRoot,
  type ListWorkspaceIdentityEntries,
  resolveAuthorizedWorkspaceContentWorktree,
  type WorkspaceIdentityEntry,
} from '../workspace-worktree-identity.js';

const DEFAULT_WORKSPACE_ID_PREFIX = 'default_';

/**
 * The host's own default project is authorized file navigation: `/api/workspace/worktrees` registers
 * its exact realpath root under `default_<sha256(root)>` (routes/workspace.ts), and the mutable
 * registry then serves file reads. Content readers resolve only the durable inventory, so they must
 * carry the same canonical entry instead of the registry. The root stays exactly the one the host
 * already resolved and validated; nothing else becomes authorized.
 */
async function resolveDefaultWorkspaceContentEntry(): Promise<WorkspaceIdentityEntry | null> {
  const workspace = await resolveDefaultThreadWorkspace().catch(() => null);
  if (workspace?.ok !== true) return null;
  const root = await realpath(workspace.path).catch(() => null);
  if (!root) return null;
  return {
    id: `${DEFAULT_WORKSPACE_ID_PREFIX}${createHash('sha256').update(root).digest('hex')}`,
    legacyAliases: ['default'],
    rootIdentity: durableIdForCanonicalRoot(root),
    root,
  };
}

/**
 * Deduplicate the deterministic listing id and the legacy label only against an entry that already
 * carries one of them. A same-root display entry is insufficient: it may have neither, which is
 * exactly the P25 asymmetry (file reads succeed through the registry, content readers cannot name
 * the root the listing returned).
 */
function withDefaultWorkspaceEntry(
  entries: readonly WorkspaceIdentityEntry[],
  defaultEntry: WorkspaceIdentityEntry | null,
): readonly WorkspaceIdentityEntry[] {
  if (!defaultEntry) return entries;
  const alreadyNamed = entries.some(
    (entry) => entry.id === defaultEntry.id || entry.legacyAliases?.includes('default'),
  );
  return alreadyNamed ? entries : [...entries, defaultEntry];
}

/** One authoritative inventory rule for F063's content and native-file readers. */
export async function resolveCurrentWorkspaceContentRoot(
  worktreeId: string,
  listWorktrees: ListWorkspaceIdentityEntries,
  getLinkedRoots: ListWorkspaceIdentityEntries,
) {
  const configuredRoot = process.env.CAT_CAFE_WORKSPACE_ROOT?.trim();
  const [currentEntries, linkedEntries, configuredEntries, defaultEntry] = await Promise.all([
    configuredRoot ? Promise.resolve([]) : listWorktrees(),
    getLinkedRoots(),
    configuredRoot ? listWorktrees(configuredRoot) : Promise.resolve(undefined),
    resolveDefaultWorkspaceContentEntry(),
  ]);
  const primaryEntries = configuredEntries ?? currentEntries;
  const authorizedPrimaryEntries = withDefaultWorkspaceEntry(primaryEntries, defaultEntry);
  return resolveAuthorizedWorkspaceContentWorktree({
    worktreeId,
    currentEntries: configuredEntries ? currentEntries : authorizedPrimaryEntries,
    configuredEntries: configuredEntries ? authorizedPrimaryEntries : configuredEntries,
    linkedEntries,
    legacyRoots: [
      configuredRoot ?? process.cwd(),
      ...primaryEntries.map((entry) => entry.root),
      ...linkedEntries.map((entry) => entry.root),
    ],
    listWorktrees,
  });
}
