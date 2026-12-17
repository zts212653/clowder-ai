import { dirname } from 'node:path';
import { chatReferenceBatchSchema } from '@cat-cafe/shared';
import { isAbsoluteFilesystemPath } from '@cat-cafe/shared/utils';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import { createChatGitHubReader } from '../domains/workspace/chat-github-references.js';
import { readChatReference } from '../domains/workspace/chat-reference-reader.js';
import {
  selectWorkspaceRoot,
  WorkspacePathNotRegisteredError,
} from '../domains/workspace/workspace-path-resolution.js';
import {
  isDenylisted,
  listWorkspaceRootEntries,
  listWorktrees,
  registerWorktrees,
  resolveWorkspaceFilesystemPath,
  scopeForeignWorktreeEntries,
  type WorktreeEntry,
} from '../domains/workspace/workspace-security.js';
import { resolvePersistentProjectPath } from '../utils/persistent-project-path.js';
import { pathsEqual } from '../utils/project-path.js';
import { workspaceDirectHuman } from './workspace-direct-human.js';

function isDiskRoot(dirPath: string): boolean {
  return dirname(dirPath) === dirPath;
}

function mergeEntries(base: WorktreeEntry[], extra: WorktreeEntry[]): WorktreeEntry[] {
  if (extra.length === 0) return base;
  const seen = new Set(base.map((entry) => entry.id));
  const merged = [...base];
  for (const entry of extra) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    merged.push(entry);
  }
  return merged;
}

/**
 * Cold-start project-root discovery for an owner-authenticated external project thread.
 * Validates the persisted `thread.projectPath` via `resolvePersistentProjectPath`, rejects
 * disk roots and denied subdirectories of already-registered roots, restricts auto-registration
 * strictly to the confirmed project root (never parent checkouts or sibling worktrees), and
 * isolates Git discovery failures to the failing project.
 */
async function resolveThreadProjectScope(
  rawProjectPath: string | null | undefined,
  baseEntries: WorktreeEntry[],
  discoveredCache: Map<string, { projectPath: string | null; extra: WorktreeEntry[] }>,
): Promise<{ projectPath: string | null; entries: WorktreeEntry[] }> {
  if (!rawProjectPath || !isAbsoluteFilesystemPath(rawProjectPath)) {
    return { projectPath: rawProjectPath ?? null, entries: baseEntries };
  }
  const cached = discoveredCache.get(rawProjectPath);
  if (cached) {
    return { projectPath: cached.projectPath, entries: mergeEntries(baseEntries, cached.extra) };
  }

  const resolvedProject = await resolvePersistentProjectPath(rawProjectPath);
  if (!resolvedProject || isDiskRoot(resolvedProject)) {
    discoveredCache.set(rawProjectPath, { projectPath: null, extra: [] });
    return { projectPath: null, entries: baseEntries };
  }

  // If the project path already sits under a registered workspace root, reuse it when allowed
  // and refuse to promote a denied/escaping subdirectory (e.g. `.git` or `secrets`) into a new root.
  try {
    const existing = await selectWorkspaceRoot(resolvedProject, baseEntries);
    await resolveWorkspaceFilesystemPath(existing.entry.root, existing.relativePath || '.');
    discoveredCache.set(rawProjectPath, { projectPath: resolvedProject, extra: [] });
    return { projectPath: resolvedProject, entries: baseEntries };
  } catch (error) {
    if (!(error instanceof WorkspacePathNotRegisteredError)) {
      discoveredCache.set(rawProjectPath, { projectPath: null, extra: [] });
      return { projectPath: null, entries: baseEntries };
    }
  }

  if (isDenylisted(resolvedProject)) {
    discoveredCache.set(rawProjectPath, { projectPath: null, extra: [] });
    return { projectPath: null, entries: baseEntries };
  }

  let rawWorktrees: WorktreeEntry[];
  try {
    rawWorktrees = await listWorktrees(resolvedProject);
  } catch {
    discoveredCache.set(rawProjectPath, { projectPath: null, extra: [] });
    return { projectPath: null, entries: baseEntries };
  }

  const confirmedProjectEntries: WorktreeEntry[] = [];
  for (const entry of rawWorktrees) {
    const verifiedRoot = await resolvePersistentProjectPath(entry.root);
    if (!verifiedRoot || isDiskRoot(verifiedRoot) || isDenylisted(verifiedRoot)) continue;
    if (!pathsEqual(verifiedRoot, resolvedProject)) continue;
    confirmedProjectEntries.push({ ...entry, root: verifiedRoot });
    break;
  }
  const scoped = scopeForeignWorktreeEntries(confirmedProjectEntries, resolvedProject, resolvedProject, true);
  registerWorktrees(scoped);
  discoveredCache.set(rawProjectPath, { projectPath: resolvedProject, extra: scoped });
  return { projectPath: resolvedProject, entries: mergeEntries(baseEntries, scoped) };
}

/** One batch spans messages/threads; project paths are resolved from the authenticated thread store. */
export function registerWorkspaceChatReferences(
  app: FastifyInstance,
  user: (request: FastifyRequest) => string | null,
  threads?: Pick<IThreadStore, 'get'>,
) {
  const github = createChatGitHubReader();
  app.post('/api/workspace/chat-references', { bodyLimit: 64 * 1024 }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const userId = workspaceDirectHuman(request, user);
    if (!userId) return reply.code(401).send({ error: 'identity_required' });
    const parsed = chatReferenceBatchSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_reference_batch' });
    let entries: Awaited<ReturnType<typeof listWorkspaceRootEntries>>;
    try {
      entries = await listWorkspaceRootEntries();
    } catch {
      return reply.code(503).send({ error: 'workspace_unavailable' });
    }
    const discoveredCache = new Map<string, { projectPath: string | null; extra: WorktreeEntry[] }>();
    const groups = [];
    for (const group of parsed.data.groups) {
      const thread = await threads?.get(group.threadId);
      const readable = thread?.createdBy === userId;
      const scope = readable
        ? await resolveThreadProjectScope(thread.projectPath, entries, discoveredCache).catch(() => ({
            projectPath: null,
            entries,
          }))
        : { projectPath: null, entries };
      const results: Awaited<ReturnType<typeof readChatReference>>[] = [];
      let next = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, group.references.length) }, async () => {
          while (next < group.references.length) {
            const index = next++;
            results[index] = readable
              ? await readChatReference(group.references[index], scope.projectPath, scope.entries, github).catch(
                  () => null,
                )
              : null;
          }
        }),
      );
      groups.push({
        threadId: group.threadId,
        results: group.references.map((reference, index) => ({ reference, target: results[index] })),
      });
    }
    return { groups };
  });
}
