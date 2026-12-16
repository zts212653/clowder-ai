import { isLocalHumanFileActionRequest } from './media-file-actions.js';
/**
 * Workspace Explorer Routes — F063
 *
 * GET  /api/workspace/worktrees    — list git worktrees
 * GET  /api/workspace/tree         — directory tree (depth-limited)
 * GET  /api/workspace/file         — file content + sha256
 * GET  /api/workspace/file/raw     — stream raw image content
 * POST /api/workspace/search       — content / filename search
 * GET  /api/workspace/diff         — git diff for worktree (changed files + unified diff)
 * POST /api/workspace/linked-roots  — add a linked root (name + path)
 * DELETE /api/workspace/linked-roots — remove a linked root by id
 * POST /api/workspace/navigate       — F131: cat-initiated workspace panel navigation
 * POST /api/workspace/resolve-document-link — F063: absolute local link → typed target
 *
 * Edit routes: see workspace-edit.ts
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { CallbackPrincipal } from '@cat-cafe/shared';
import { isAbsoluteFilesystemPath, normalizeWorkspaceRelativePath } from '@cat-cafe/shared/utils';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { resolveDefaultThreadWorkspace } from '../domains/cats/services/agents/invocation/default-thread-workspace.js';
import { type EventAuditLog, getEventAuditLog } from '../domains/cats/services/orchestration/EventAuditLog.js';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import {
  type SkillConsumptionReceiptService,
  type SkillConsumptionScope,
  type SkillConsumptionVerificationFailure,
  WORKSPACE_NAVIGATOR_CONSUMER_ID,
} from '../domains/cats/services/tool-usage/SkillConsumptionReceiptService.js';
import { invalidateWorkspaceLinkArtifactCache } from '../domains/workspace/artifacts/workspace-link-artifact-cache.js';
import { compareGitStatusEntries, GitStatusReadError, readGitStatus } from '../domains/workspace/git-status.js';
import { invalidateGitWorktreeCache, probeGitWorkTree } from '../domains/workspace/git-worktree-probe.js';
import type { PullRequestChangesDependencies } from '../domains/workspace/pull-request-changes.js';
import { canonicalLinkedRootId, readLinkedRootState } from '../domains/workspace/roots/workspace-linked-root-store.js';
import { readWorkspaceFileMetadata } from '../domains/workspace/workspace-file-metadata.js';
import { guessMime, readWorkspaceFilePreview } from '../domains/workspace/workspace-file-read.js';
import type { WorkspaceNavigationEmitter } from '../domains/workspace/workspace-navigation-delivery.js';
import {
  resolveWorkspacePathLinkHref,
  WorkspacePathNotFoundError,
  WorkspacePathNotRegisteredError,
} from '../domains/workspace/workspace-path-resolution.js';
import { searchWorkspace } from '../domains/workspace/workspace-search.js';
import {
  addLinkedRoot,
  getLinkedRootsAsync,
  getWorktreeRoot,
  isDenylisted,
  listWorktrees,
  registerWorktrees,
  removeLinkedRoot,
  resolveWorkspaceFilesystemPath,
  WorkspaceSecurityError,
} from '../domains/workspace/workspace-security.js';
import {
  canonicalWorkspaceIdentityRoot,
  durableIdForCanonicalRoot,
} from '../domains/workspace/workspace-worktree-identity.js';
import { validateNewProjectPath } from '../utils/persistent-project-path.js';
import { pathsEqual } from '../utils/project-path.js';
import {
  type AgentKeyAuthRegistry,
  type CallbackAuthRegistry,
  registerCallbackAuthHook,
} from './callback-auth-prehandler.js';
import { resolvePrincipalThread } from './callback-scope-helpers.js';
import { registerWorkspaceMediaFileActions } from './local-media-file-actions.js';
import { addLocalOwnerGate, resolveLocalOwnerUserId } from './local-owner-gate.js';
import { sendStoredGifPoster } from './uploaded-gif-poster.js';
import { registerChatChanges } from './workspace-chat-changes.js';
import { registerWorkspaceChatReferences } from './workspace-chat-references.js';
import { toWorkspaceChangedFile, type WorkspaceChangedFile } from './workspace-diff.js';
import { workspaceDirectHuman } from './workspace-direct-human.js';
import { registerWorkspaceFileActions } from './workspace-file-actions.js';
import { registerWorkspaceFileDownload } from './workspace-file-download.js';
import { sendWorkspaceFileBytes } from './workspace-file-response.js';
import { registerWorkspaceFileSourceRoutes } from './workspace-file-source-routes.js';
import { registerWorkspaceHtmlPreviewRoutes } from './workspace-html-preview.js';
import {
  handleWorkspaceNavigateBody,
  parseWorkspaceNavigateBody,
  type ResolveWorktreeIdByPathForNavigate,
  type WorkspaceNavigateBody,
} from './workspace-navigate-handler.js';
import { registerWorkspacePullRequestChangesRoutes } from './workspace-pull-request-changes.js';
import { registerWorkspaceRootConnectionRoutes } from './workspace-root-connection-routes.js';

const execFileAsync = promisify(execFile);
const MAX_FILE_SIZE = 1024 * 1024; // 1 MB text preview
const MAX_IMAGE_AUDIO_SIZE = 10 * 1024 * 1024; // 10 MB image/audio preview
const MAX_SEARCH_RESULTS = 100;
const MAX_TREE_DEPTH = 5;

async function resolveDocumentLinkRouteResult(href: string): Promise<{
  statusCode: number;
  body: unknown;
}> {
  try {
    return { statusCode: 200, body: await resolveWorkspacePathLinkHref(href) };
  } catch (error) {
    if (!(error instanceof WorkspaceSecurityError)) {
      return { statusCode: 500, body: { code: 'PATH_RESOLUTION_FAILED' } };
    }
    if (error instanceof WorkspacePathNotRegisteredError) {
      return { statusCode: 404, body: { code: 'PATH_NOT_IN_REGISTERED_WORKSPACE' } };
    }
    if (error instanceof WorkspacePathNotFoundError) {
      return { statusCode: 404, body: { code: 'PATH_NOT_FOUND' } };
    }
    if (error.code === 'DENIED' || error.code === 'TRAVERSAL') {
      return { statusCode: 403, body: { code: 'PATH_ACCESS_DENIED' } };
    }
    return {
      statusCode: error.code === 'NOT_FOUND' ? 404 : 500,
      body: { code: 'PATH_RESOLUTION_FAILED' },
    };
  }
}

interface TreeNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  children?: TreeNode[];
}

const SKIP_DIRS = new Set(['node_modules', '.next', 'dist', '.git', '.turbo', 'coverage', '.claude']);

/** The tree listing's own visibility rule: dot entries (except .claude/.kimi) and SKIP_DIRS are not shown. */
function hiddenFromTree(name: string): boolean {
  return (name.startsWith('.') && name !== '.claude' && name !== '.kimi-code') || SKIP_DIRS.has(name);
}

async function buildTree(root: string, dirPath: string, depth: number, maxDepth: number): Promise<TreeNode[]> {
  if (depth >= maxDepth) return [];
  const entries = await readdir(dirPath, { withFileTypes: true });
  const nodes: TreeNode[] = [];

  const sorted = entries.sort((a, b) => {
    if (a.isDirectory() && !b.isDirectory()) return -1;
    if (!a.isDirectory() && b.isDirectory()) return 1;
    return a.name.localeCompare(b.name);
  });

  for (const entry of sorted) {
    if (hiddenFromTree(entry.name)) continue;

    const fullPath = join(dirPath, entry.name);
    const relPath = normalizeWorkspaceRelativePath(relative(root, fullPath));
    if (isDenylisted(relPath)) continue;

    if (entry.isDirectory()) {
      if (depth + 1 >= maxDepth) {
        // At max depth: mark directory as "not loaded" (children: undefined)
        // so frontend knows to lazy-load on expand
        nodes.push({ name: entry.name, path: relPath, type: 'directory' });
      } else {
        const children = await buildTree(root, fullPath, depth + 1, maxDepth);
        nodes.push({ name: entry.name, path: relPath, type: 'directory', children });
      }
    } else {
      nodes.push({ name: entry.name, path: relPath, type: 'file' });
    }
  }
  return nodes;
}

interface WorkspaceRouteOpts extends WorkspaceNavigationEmitter {
  pullRequestChangesDependencies?: PullRequestChangesDependencies;
  auditLog?: EventAuditLog;
  resolveWorktreeIdByPathForNavigate?: ResolveWorktreeIdByPathForNavigate;
  callbackRegistry?: CallbackAuthRegistry;
  agentKeyRegistry?: AgentKeyAuthRegistry;
  threadStore?: Pick<IThreadStore, 'get' | 'list'>;
  skillConsumptionReceipts?: SkillConsumptionReceiptService;
  /** Optional per-user invalidation for consumers whose cached workspace catalogue lost access. */
  socketEmitToUser?: (userId: string, event: string, data: unknown) => void;
}

type WorkspaceNavigatePrincipal = CallbackPrincipal | { kind: 'interactive'; userId: string };

function resolveWorkspaceNavigatePrincipal(request: FastifyRequest): WorkspaceNavigatePrincipal | null {
  if (request.callbackPrincipal) return request.callbackPrincipal;
  const userId = resolveLocalOwnerUserId(request);
  return userId ? { kind: 'interactive', userId } : null;
}

function skillConsumptionScope(principal: Extract<CallbackPrincipal, { kind: 'invocation' }>): SkillConsumptionScope {
  return {
    userId: principal.userId,
    threadId: principal.threadId,
    invocationId: principal.invocationId,
    catId: principal.catId,
  };
}

function skillConsumptionFailureStatus(reason: SkillConsumptionVerificationFailure): number {
  if (reason === 'expired') return 410;
  if (reason === 'source_revision_changed' || reason === 'already_consumed') return 409;
  return 404;
}

function workspaceDeliveryStatus(value: unknown): 'applied' | 'queued' | 'blocked' | 'unconfirmed' | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = (value as { deliveryStatus?: unknown }).deliveryStatus;
  return candidate === 'applied' || candidate === 'queued' || candidate === 'blocked' || candidate === 'unconfirmed'
    ? candidate
    : null;
}

type SkillConsumptionContext = {
  handle: string;
  principal: Extract<CallbackPrincipal, { kind: 'invocation' }>;
  receipts: SkillConsumptionReceiptService;
};

type SkillConsumptionPreflight =
  | { ok: true; context?: SkillConsumptionContext }
  | { ok: false; statusCode: number; body: Record<string, string> };

async function preflightSkillConsumption(
  body: WorkspaceNavigateBody,
  principal: WorkspaceNavigatePrincipal,
  receipts: SkillConsumptionReceiptService | undefined,
): Promise<SkillConsumptionPreflight> {
  const handle = body.skillConsumptionHandle;
  if (!handle) return { ok: true };
  if (principal.kind !== 'invocation') {
    return {
      ok: false,
      statusCode: 409,
      body: { error: 'carrier_unsupported', reason: 'same_invocation_receipt_requires_invocation_auth' },
    };
  }
  if (body.threadId !== undefined && body.threadId !== principal.threadId) {
    return { ok: false, statusCode: 409, body: { error: 'scope_mismatch' } };
  }
  if (!receipts) {
    return { ok: false, statusCode: 503, body: { error: 'skill_consumption_receipt_unavailable' } };
  }
  if (body.action !== 'open') {
    return { ok: false, statusCode: 409, body: { error: 'consumer_mismatch' } };
  }
  const verified = await receipts.verifyPrepared(
    handle,
    skillConsumptionScope(principal),
    WORKSPACE_NAVIGATOR_CONSUMER_ID,
  );
  if (!verified.ok) {
    return { ok: false, statusCode: skillConsumptionFailureStatus(verified.reason), body: { error: verified.reason } };
  }
  return { ok: true, context: { handle, principal, receipts } };
}

async function attachSkillConsumptionReceipt(
  result: { statusCode: number; body: unknown },
  context: SkillConsumptionContext | undefined,
): Promise<{ statusCode: number; body: unknown }> {
  if (!context || result.statusCode !== 200) return result;
  const deliveryStatus = workspaceDeliveryStatus(result.body);
  if (!deliveryStatus) {
    return { statusCode: 500, body: { error: 'skill_consumption_outcome_unavailable' } };
  }
  const recorded = await context.receipts.recordApplied({
    handle: context.handle,
    scope: skillConsumptionScope(context.principal),
    outcome: { kind: 'workspace_navigation_delivery.v1', deliveryStatus },
  });
  if (!recorded.ok) {
    return {
      statusCode: skillConsumptionFailureStatus(recorded.reason),
      body: { error: recorded.reason },
    };
  }
  return {
    statusCode: result.statusCode,
    body: { ...(result.body as Record<string, unknown>), skillConsumptionReceipt: recorded.receipt },
  };
}

export const workspaceRoutes: FastifyPluginAsync<WorkspaceRouteOpts> = async (app, opts) => {
  addLocalOwnerGate(app);
  registerWorkspaceChatReferences(app, resolveLocalOwnerUserId, opts.threadStore);
  registerWorkspaceFileActions(app, resolveLocalOwnerUserId);
  registerWorkspaceFileDownload(app, resolveLocalOwnerUserId);
  registerChatChanges(app, resolveLocalOwnerUserId, opts.threadStore, opts.pullRequestChangesDependencies);
  registerWorkspaceMediaFileActions(app);
  const auditLog = opts.auditLog ?? getEventAuditLog();
  if (opts.callbackRegistry) {
    registerCallbackAuthHook(app, opts.callbackRegistry, { agentKeyRegistry: opts.agentKeyRegistry });
  }
  registerWorkspaceFileSourceRoutes(app, resolveLocalOwnerUserId);
  registerWorkspaceHtmlPreviewRoutes(app, resolveLocalOwnerUserId);
  registerWorkspacePullRequestChangesRoutes(app, resolveLocalOwnerUserId, opts.pullRequestChangesDependencies);
  registerWorkspaceRootConnectionRoutes(app, resolveLocalOwnerUserId);
  // GET /api/workspace/worktrees (includes linked roots)
  app.get<{ Querystring: { repoRoot?: string } }>('/api/workspace/worktrees', async (request, reply) => {
    const { repoRoot } = request.query;
    let canonicalRepoRoot: string | undefined;
    if (repoRoot) {
      if (!isAbsoluteFilesystemPath(repoRoot)) {
        reply.status(400);
        return { error: 'repoRoot must be an absolute path' };
      }
      try {
        canonicalRepoRoot = await realpath(repoRoot);
        const s = await stat(canonicalRepoRoot);
        if (!s.isDirectory()) throw new Error('not a directory');
      } catch {
        reply.status(400);
        return { error: `repoRoot does not exist or is not a directory: ${repoRoot}` };
      }
    }
    const owner = workspaceDirectHuman(request, resolveLocalOwnerUserId);
    const [entries, linked, threads, defaultWorkspace] = await Promise.all([
      listWorktrees(repoRoot || undefined),
      getLinkedRootsAsync(),
      owner ? opts.threadStore?.list(owner) : undefined,
      // The default project marker resolves through the same workspace truth as thread execution and
      // Global Works. An explicit repoRoot keeps its own exact selection.
      repoRoot ? undefined : resolveDefaultThreadWorkspace().catch(() => null),
    ]);
    const defaultRoot =
      defaultWorkspace?.ok === true ? await realpath(defaultWorkspace.path).catch(() => null) : null;
    const projectPaths = [
      ...new Set(
        (threads ?? [])
          .filter(
            (thread) =>
              thread.createdBy === owner &&
              !thread.deletedAt &&
              thread.id !== 'default' &&
              isAbsoluteFilesystemPath(thread.projectPath),
          )
          .sort((left, right) => right.lastActiveAt - left.lastActiveAt)
          .map((thread) => thread.projectPath),
      ),
    ];
    const validatedProjects = await Promise.all(projectPaths.map((path) => validateNewProjectPath(path)));
    if (
      canonicalRepoRoot &&
      validatedProjects.some((project) => project.ok && pathsEqual(project.path, canonicalRepoRoot!)) &&
      !entries.some((entry) => pathsEqual(resolve(entry.root), canonicalRepoRoot!))
    ) {
      // Git may list a containing checkout. Preserve the exact selected, authorized project directory.
      entries.unshift({
        id: `project_${createHash('sha256').update(canonicalRepoRoot).digest('hex')}`,
        root: canonicalRepoRoot,
        branch: 'exported',
        head: 'nogit',
      });
    }
    // Prefix foreign repo worktree IDs with a short hash to prevent cross-repo collision
    if (repoRoot) {
      const prefix = createHash('sha256').update(repoRoot).digest('hex').slice(0, 6);
      for (const e of entries) {
        const canonicalId = e.id;
        e.id = `${prefix}_${canonicalId}`;
        e.canonicalId = canonicalId;
      }
    }
    const rootState = readLinkedRootState();
    const discovered = await Promise.all(
      [...entries, ...linked].map(async (entry) => {
        const resolvedRoot = await canonicalWorkspaceIdentityRoot(entry);
        return {
          ...entry,
          sourceKind: entry.head === 'linked' ? ('linked' as const) : ('worktree' as const),
          // Discovery relates a display alias to the existing F063 owner; it grants no filesystem access.
          rootIdentity: resolvedRoot ? durableIdForCanonicalRoot(resolvedRoot) : undefined,
          ...(resolvedRoot
            ? { resolvedRoot, rootEpoch: rootState.rootEpochs[canonicalLinkedRootId(resolvedRoot)] ?? 0 }
            : {}),
        };
      }),
    );
    const defaultMatch = defaultRoot ? discovered.find((entry) => entry.resolvedRoot === defaultRoot) : undefined;
    // The default project has no directory spelling of its own. Its owner labels the one exact root so a
    // caller can select it without treating the first listed worktree as that root.
    const all = defaultMatch
      ? discovered.map((entry) =>
          entry === defaultMatch
            ? { ...entry, legacyAliases: [...new Set([...(entry.legacyAliases ?? []), 'default'])] }
            : entry,
        )
      : discovered;
    if (defaultRoot && !defaultMatch) {
      const identity = durableIdForCanonicalRoot(defaultRoot);
      const defaultEntry = {
        // The durable identity is the rootIdentity below. The listing id stays resolvable through the
        // same registered inventory as every other discovered worktree.
        id: `default_${createHash('sha256').update(defaultRoot).digest('hex')}`,
        root: defaultRoot,
        branch: 'exported',
        head: 'nogit',
        sourceKind: 'worktree' as const,
        rootIdentity: identity,
        resolvedRoot: defaultRoot,
        rootEpoch: rootState.rootEpochs[canonicalLinkedRootId(defaultRoot)] ?? 0,
        legacyAliases: ['default'],
      };
      all.push(defaultEntry);
      registerWorktrees([defaultEntry]);
    }
    const existingRoots = new Set(all.map((entry) => entry.resolvedRoot).filter(Boolean));
    const projects = validatedProjects.flatMap((project) => {
      if (!project.ok || existingRoots.has(project.path)) return [];
      existingRoots.add(project.path);
      // Selecting a suggestion uses the existing repoRoot registration flow.
      return [
        {
          id: `project_${createHash('sha256').update(project.path).digest('hex')}`,
          root: project.path,
          branch: 'exported',
          head: 'nogit',
          sourceKind: 'project' as const,
        },
      ];
    });
    registerWorktrees(entries);
    return { worktrees: [...all, ...projects] };
  });

  // GET /api/workspace/tree?worktreeId=&path=&depth=
  app.get<{
    Querystring: { worktreeId?: string; path?: string; depth?: string };
  }>('/api/workspace/tree', async (request, reply) => {
    const { worktreeId, path: subpath, depth: depthStr } = request.query;
    if (!worktreeId) {
      reply.status(400);
      return { error: 'worktreeId required' };
    }

    const depth = Math.min(Number(depthStr ?? 3), MAX_TREE_DEPTH);

    try {
      const root = await getWorktreeRoot(worktreeId);
      const resolved = subpath ? await resolveWorkspaceFilesystemPath(root, subpath) : root;
      const tree = await buildTree(root, resolved, 0, depth);
      if (!subpath) return { root: '.', worktreeId, tree };
      const normalized = normalizeWorkspaceRelativePath(subpath);
      // A listable sub-path the parent listing would still leave out: the answer a caller can show as a reason.
      const hidden = normalized.split('/').some((segment) => segment !== '.' && hiddenFromTree(segment));
      return { root: normalized, worktreeId, tree, hiddenFromTree: hidden };
    } catch (e) {
      if (e instanceof WorkspaceSecurityError) {
        reply.status(e.code === 'NOT_FOUND' ? 404 : 403);
        return { error: e.message };
      }
      // Path resolution tolerates a missing target (writes create it); a listing of one is simply absent.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        reply.status(404);
        return { error: 'Path not found' };
      }
      reply.status(500);
      return { error: 'Internal error' };
    }
  });

  app.post<{ Body: { href?: unknown } }>('/api/workspace/resolve-document-link', async (request, reply) => {
    if (!resolveLocalOwnerUserId(request)) {
      reply.status(401);
      return { code: 'AUTHENTICATION_REQUIRED' };
    }
    const { href } = request.body ?? {};
    if (typeof href !== 'string' || href.trim().length === 0) {
      reply.status(400);
      return { code: 'INVALID_HREF' };
    }
    const result = await resolveDocumentLinkRouteResult(href);
    reply.status(result.statusCode);
    return result.body;
  });

  // GET /api/workspace/file?worktreeId=&path=
  app.get<{
    Querystring: { worktreeId?: string; path?: string };
  }>('/api/workspace/file', async (request, reply) => {
    const { worktreeId, path: filePath } = request.query;
    if (!worktreeId || !filePath) {
      reply.status(400);
      return { error: 'worktreeId and path required' };
    }

    try {
      const root = await getWorktreeRoot(worktreeId);
      const resolved = await resolveWorkspaceFilesystemPath(root, filePath);
      const fileStat = await stat(resolved);

      if (fileStat.isDirectory()) {
        reply.status(400);
        return { error: 'Path is a directory' };
      }

      // Memory-bounded read: never pulls more than MAX_FILE_SIZE into a string.
      // Binary detection (known media MIME + NUL-byte content sniff) and the
      // hashing policy live in the shared helper, so this route and the
      // file-watcher classify files identically (F063 OOM fix).
      const preview = await readWorkspaceFilePreview(resolved, { maxBytes: MAX_FILE_SIZE });
      const office = /\.(?:pptx?|docx?|xlsx?)$/i.test(filePath) ? await readWorkspaceFileMetadata(resolved) : null;

      return {
        path: filePath,
        absolutePath: resolved,
        content: preview.content,
        sha256: preview.sha256,
        size: preview.size,
        mime: preview.mime,
        truncated: preview.truncated,
        binary: preview.binary,
        ...(office ? { ...office, content: '', sha256: '', binary: true, truncated: false } : {}),
      };
    } catch (e) {
      if (e instanceof WorkspaceSecurityError) {
        reply.status(e.code === 'NOT_FOUND' ? 404 : 403);
        return { error: e.message };
      }
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') {
        reply.status(403);
        return { error: 'Access denied' };
      }
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        reply.status(404);
        return { error: 'File not found' };
      }
      reply.status(500);
      return { error: 'Internal error' };
    }
  });

  // GET /api/workspace/file/raw?worktreeId=&path= — stream raw binary content
  app.get<{
    Querystring: { worktreeId?: string; path?: string; display?: string };
  }>('/api/workspace/file/raw', async (request, reply) => {
    const { worktreeId, path: filePath } = request.query;
    if (!worktreeId || !filePath) {
      reply.status(400);
      return { error: 'worktreeId and path required' };
    }

    try {
      const root = await getWorktreeRoot(worktreeId);
      const resolved = await resolveWorkspaceFilesystemPath(root, filePath);
      const fileStat = await stat(resolved);

      if (fileStat.isDirectory()) {
        reply.status(400);
        return { error: 'Path is a directory' };
      }

      const mime = guessMime(resolved);
      const isMedia = mime.startsWith('image/') || mime.startsWith('audio/') || mime.startsWith('video/');
      if (!isMedia) {
        reply.status(400);
        return { error: 'Raw endpoint only serves image, audio, and video files' };
      }
      if (!mime.startsWith('video/') && fileStat.size > MAX_IMAGE_AUDIO_SIZE) {
        reply.status(413);
        return { error: `File too large (${Math.round(fileStat.size / 1024 / 1024)}MB, max 10MB)` };
      }
      if (request.query.display === 'gif-poster') return await sendStoredGifPoster(reply, resolved);
      return sendWorkspaceFileBytes(request, reply, resolved, fileStat.size, mime);
    } catch (e) {
      if (e instanceof WorkspaceSecurityError) {
        reply.status(e.code === 'NOT_FOUND' ? 404 : 403);
        return { error: e.message };
      }
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        reply.status(404);
        return { error: 'File not found' };
      }
      if (request.query.display === 'gif-poster') return reply.code(400).send({ error: 'gif_preview_unavailable' });
      reply.status(500);
      return { error: 'Internal error' };
    }
  });

  // POST /api/workspace/search { worktreeId, query, type?, limit? }
  app.post<{
    Body: { worktreeId: string; query: string; type?: 'content' | 'filename'; limit?: number };
  }>('/api/workspace/search', async (request, reply) => {
    const { worktreeId, query, type, limit: rawLimit } = request.body ?? {};
    if (!worktreeId || !query) {
      reply.status(400);
      return { error: 'worktreeId and query required' };
    }
    if (query.length > 200) {
      reply.status(400);
      return { error: 'Query too long (max 200 chars)' };
    }

    const requestedLimit = rawLimit ?? 50;
    if (!Number.isInteger(requestedLimit) || requestedLimit < 1) {
      reply.status(400);
      return { error: 'limit must be a positive integer' };
    }
    const limit = Math.min(requestedLimit, MAX_SEARCH_RESULTS);

    try {
      const root = await getWorktreeRoot(worktreeId);

      const { results, truncated } = await searchWorkspace(
        root,
        query,
        type === 'filename' ? 'filename' : 'content',
        limit,
      );

      return {
        query,
        results,
        totalMatches: results.length,
        truncated,
      };
    } catch (e) {
      if (e instanceof WorkspaceSecurityError) {
        reply.status(e.code === 'NOT_FOUND' ? 404 : 403);
        return { error: e.message };
      }
      request.log.error({ err: e }, 'workspace search failed');
      reply.status(500);
      return { error: 'Internal error' };
    }
  });

  // GET /api/workspace/diff?worktreeId=&path=&view=files|count — metadata or full patch
  app.get<{
    Querystring: { worktreeId?: string; path?: string; view?: 'files' | 'count' };
  }>('/api/workspace/diff', async (request, reply) => {
    const { worktreeId, path: filePath } = request.query;
    if (!worktreeId) {
      reply.status(400);
      return { error: 'worktreeId required' };
    }

    try {
      let root: string;
      try {
        root = await getWorktreeRoot(worktreeId);
      } catch (error) {
        const code =
          typeof error === 'object' && error !== null && 'code' in error
            ? String((error as { code?: unknown }).code)
            : '';
        if (code === 'ENOENT' || code === '128') {
          reply.status(503);
          return { error: 'Git is unavailable', code: 'git_unavailable' };
        }
        throw error;
      }
      const probe = await probeGitWorkTree(root);
      if (probe === 'unavailable') {
        reply.status(503);
        return { error: 'Git is unavailable', code: 'git_unavailable' };
      }
      if (probe === 'bare') {
        reply.status(409);
        return { error: 'Git worktree required', code: 'git_worktree_required' };
      }
      if (probe === 'not-git') {
        return request.query.view === 'count'
          ? { worktreeId, isGitRepository: false, changedFileCount: 0 }
          : { worktreeId, isGitRepository: false, changedFiles: [], diff: '' };
      }

      const changedFiles: WorkspaceChangedFile[] = [];
      let changedFileCount = 0;
      await readGitStatus(root, (entry) => {
        if (isDenylisted(entry.path)) return;
        changedFileCount++;
        if (request.query.view !== 'count') changedFiles.push(toWorkspaceChangedFile(entry));
      });
      if (request.query.view === 'count') {
        if (filePath) await resolveWorkspaceFilesystemPath(root, filePath);
        return { worktreeId, changedFileCount };
      }

      changedFiles.sort(compareGitStatusEntries);

      // Build pathspec: only diff allowed (non-denylisted) files
      // P0 security: git diff without pathspec would leak .env/.pem/.key content
      const allowedPaths = changedFiles.map((f) => f.path);
      if (filePath) {
        await resolveWorkspaceFilesystemPath(root, filePath); // security check
        if (!allowedPaths.includes(filePath)) {
          return { worktreeId, changedFiles, diff: '' };
        }
      }
      if (request.query.view === 'files') {
        return { worktreeId, changedFiles, diff: '' };
      }
      const pathspec = filePath ? [filePath] : allowedPaths;

      let diffOutput = '';
      if (pathspec.length > 0) {
        const diffArgs = ['diff', 'HEAD', '--unified=3', '--no-color', '--', ...pathspec];
        try {
          const { stdout } = await execFileAsync('git', diffArgs, {
            cwd: root,
            timeout: 10000,
            maxBuffer: 2 * 1024 * 1024,
          });
          diffOutput = stdout;
        } catch {
          // git diff may fail on initial commits — try without HEAD
          try {
            const fallbackArgs = ['diff', '--cached', '--unified=3', '--no-color', '--', ...pathspec];
            const { stdout } = await execFileAsync('git', fallbackArgs, {
              cwd: root,
              timeout: 10000,
              maxBuffer: 2 * 1024 * 1024,
            });
            diffOutput = stdout;
          } catch {
            // No diff available
          }
        }
      }

      // Supplement diff for untracked (??) files — git diff HEAD doesn't cover them
      const untrackedFiles = changedFiles.filter((f) => f.status === '??');
      const targetUntracked = filePath ? untrackedFiles.filter((f) => f.path === filePath) : untrackedFiles;

      for (const uf of targetUntracked) {
        try {
          await resolveWorkspaceFilesystemPath(root, uf.path); // security check
          // Use relative path so diff headers match changedFiles.path entries
          const { stdout } = await execFileAsync(
            'git',
            ['diff', '--no-index', '--unified=3', '--no-color', '--', '/dev/null', uf.path],
            { cwd: root, timeout: 5000, maxBuffer: 512 * 1024 },
          );
          diffOutput += stdout;
        } catch (err: unknown) {
          // git diff --no-index exits 1 when files differ (expected)
          const e2 = err as { stdout?: string };
          if (e2.stdout) diffOutput += e2.stdout;
        }
      }

      return { worktreeId, changedFiles, diff: diffOutput };
    } catch (e) {
      if (e instanceof GitStatusReadError) {
        request.log.warn({ worktreeId, gitStatus: e.diagnostics }, 'workspace Git status failed');
      }
      if (e instanceof WorkspaceSecurityError) {
        reply.status(e.code === 'NOT_FOUND' ? 404 : 403);
        return { error: e.message };
      }
      reply.status(500);
      return { error: 'Internal error' };
    }
  });

  // POST /api/workspace/linked-roots — add a linked root
  app.post<{
    Body: { name?: string; path?: string };
  }>('/api/workspace/linked-roots', async (request, reply) => {
    if (!workspaceDirectHuman(request, resolveLocalOwnerUserId))
      return reply.code(401).send({ error: 'identity_required' });
    const { name, path: rootPath } = request.body ?? {};
    if (!name || !rootPath) {
      reply.status(400);
      return { error: 'name and path are required' };
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
      reply.status(400);
      return { error: 'name must be alphanumeric (with _ and -)' };
    }
    try {
      const entry = await addLinkedRoot(name, rootPath);
      invalidateGitWorktreeCache();
      invalidateWorkspaceLinkArtifactCache();
      return { linked: entry };
    } catch (e) {
      if (e instanceof WorkspaceSecurityError) {
        reply.status(e.code === 'NOT_FOUND' ? 404 : 400);
        return { error: e.message };
      }
      reply.status(500);
      return { error: 'Internal error' };
    }
  });

  // DELETE /api/workspace/linked-roots?id=
  app.delete<{
    Querystring: { id?: string; expectedEpoch?: string };
  }>('/api/workspace/linked-roots', async (request, reply) => {
    const userId = workspaceDirectHuman(request, resolveLocalOwnerUserId);
    if (!userId) return reply.code(401).send({ error: 'identity_required' });
    const { id, expectedEpoch } = request.query;
    const epoch = expectedEpoch !== undefined && /^\d+$/.test(expectedEpoch) ? Number(expectedEpoch) : NaN;
    if (!id || !Number.isSafeInteger(epoch) || epoch < 0) {
      reply.status(400);
      return { error: 'id and expectedEpoch are required' };
    }
    try {
      const removed = await removeLinkedRoot(id, epoch);
      if (removed) {
        invalidateGitWorktreeCache();
        invalidateWorkspaceLinkArtifactCache();
        opts.socketEmitToUser?.(userId, 'entrusted_work_projection_invalidated', {
          ownerUserId: userId,
          reason: 'access_revoked',
        });
      }
      return { ok: true, removed };
    } catch (error) {
      if (error instanceof WorkspaceSecurityError) return reply.code(409).send({ error: 'connection_changed' });
      return reply.code(503).send({ error: 'connection_state_unavailable' });
    }
  });

  // F095 Phase F: POST /api/workspace/reveal-project — open project directory in Finder
  app.post<{
    Body: { projectPath: string };
  }>('/api/workspace/reveal-project', async (request, reply) => {
    if (!isLocalHumanFileActionRequest(request) || !workspaceDirectHuman(request, resolveLocalOwnerUserId))
      return reply.code(403).send({ error: 'local_human_required' });
    const { projectPath } = request.body ?? {};
    if (!projectPath) {
      reply.status(400);
      return { error: 'projectPath required' };
    }
    try {
      // Security: validate projectPath is within a registered worktree/linked root.
      // projectPath can be a root OR a subdirectory (e.g. packages/web inside a monorepo).
      const allRoots = [...(await listWorktrees()), ...(await getLinkedRootsAsync())];
      const absPath = resolve(projectPath);
      const matchedRoot = allRoots.find((e) => {
        const rel = relative(e.root, absPath);
        // Guard: absolute rel = cross-drive (Windows), `..` + sep = parent traversal.
        // Use `..${sep}` to avoid false-blocking dirs named e.g. `..cache`.
        const escapes = rel === '..' || rel.startsWith(`..${sep}`);
        return !isAbsolute(rel) && !escapes && resolve(e.root, rel) === absPath;
      });
      if (!matchedRoot) {
        throw new WorkspaceSecurityError('Path not in any registered workspace', 'NOT_FOUND');
      }
      // Full security check (traversal, symlink, denylist)
      const relPath = relative(matchedRoot.root, absPath) || '.';
      await resolveWorkspaceFilesystemPath(matchedRoot.root, relPath);

      const fileStat = await stat(projectPath);
      if (!fileStat.isDirectory()) {
        reply.status(400);
        return { error: 'Not a directory' };
      }
      if (process.platform === 'darwin') {
        await execFileAsync('open', [projectPath], { timeout: 5000 });
      } else if (process.platform === 'win32') {
        await execFileAsync('explorer', [projectPath], { timeout: 5000 });
      } else {
        await execFileAsync('xdg-open', [projectPath], { timeout: 5000 });
      }
      return { ok: true };
    } catch (e) {
      if (e instanceof WorkspaceSecurityError) {
        reply.status(403);
        return { error: 'Path not in a registered workspace' };
      }
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        reply.status(404);
        return { error: 'Directory not found' };
      }
      reply.status(500);
      return { error: 'Failed to open directory' };
    }
  });

  // POST /api/workspace/navigate — F131: cat-initiated workspace panel navigation
  app.post<{ Body: unknown }>('/api/workspace/navigate', async (request, reply) => {
    const principal = resolveWorkspaceNavigatePrincipal(request);
    if (!principal) {
      reply.status(401);
      return { error: 'Authentication required' };
    }
    const parsedBody = parseWorkspaceNavigateBody(request.body);
    if (!parsedBody.ok) {
      reply.status(400);
      return { error: parsedBody.error };
    }
    const skillPreflight = await preflightSkillConsumption(parsedBody.body, principal, opts.skillConsumptionReceipts);
    if (!skillPreflight.ok) {
      reply.status(skillPreflight.statusCode);
      return skillPreflight.body;
    }
    let threadId = parsedBody.body.threadId;
    if (principal.kind !== 'interactive') {
      const threadResolution = await resolvePrincipalThread(principal, threadId, {
        threadStore: opts.threadStore,
        threadStoreMissingError: 'Thread store not configured for Workspace navigation',
        accessDeniedError: 'Thread access denied',
      });
      if (!threadResolution.ok) {
        reply.status(threadResolution.statusCode);
        return { error: threadResolution.error };
      }
      threadId = threadResolution.threadId;
    }
    const consumerResult = await handleWorkspaceNavigateBody(
      {
        ...parsedBody.body,
        threadId,
        catId: principal.kind === 'interactive' ? undefined : principal.catId,
      },
      {
        ...opts,
        auditLog,
        warn: (data, message) => request.log.warn(data, message),
      },
    );
    const result = await attachSkillConsumptionReceipt(consumerResult, skillPreflight.context);
    reply.status(result.statusCode);
    return result.body;
  });
};
