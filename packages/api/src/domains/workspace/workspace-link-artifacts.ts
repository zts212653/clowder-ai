import { constants } from 'node:fs';
import { access, realpath } from 'node:fs/promises';
import { resolve as absolute, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  markdownInlineFileLinks,
  projectFileContent,
  type ThreadArtifactDTO,
  type WorkspaceContentLocator,
  workspaceContentLocatorFromFileUrl,
} from '@cat-cafe/shared';
import { isAbsoluteFilesystemPath, normalizeWorkspaceRelativePath } from '@cat-cafe/shared/utils';
import { pathsEqual } from '../../utils/project-path.js';
import { projectMessageArtifacts } from '../cats/services/agents/routing/thread-artifacts-aggregator.js';
import type { StoredMessage } from '../cats/services/stores/ports/MessageStore.js';
import { resolveWorkspaceLinkArtifactCached } from './artifacts/workspace-link-artifact-cache.js';
import { resolveLocalFile } from './local-file-source.js';
import { normalizeWindowsDriveLinkPath, resolveWorkspaceAbsolutePath } from './workspace-path-resolution.js';
import {
  createWorkspaceRootRead,
  getWorktreeRoot,
  listWorkspaceRootEntries,
  WorkspaceSecurityError,
} from './workspace-security.js';
import { durableIdForCanonicalRoot } from './workspace-worktree-identity.js';

/** The notification and the catalogue share syntax admission. Only the catalogue resolves local files. */
export function workspaceDeliveryLinks(message: Pick<StoredMessage, 'catId' | 'content'>) {
  if (!message.catId) return [];
  return markdownInlineFileLinks(message.content ?? '').flatMap<string | WorkspaceContentLocator>((href) => {
    if (href.includes('#')) return [];
    const lineReference = /:\d+(?::\d+)?$/;
    try {
      if (href.startsWith('/api/workspace/file/')) {
        const locator = workspaceContentLocatorFromFileUrl(new URL(href, 'http://localhost'));
        return locator && !isAbsoluteFilesystemPath(locator.path) && !lineReference.test(locator.path) ? [locator] : [];
      }
      if (href.includes('?') || lineReference.test(href)) return [];
      const path = /^file:\/\//i.test(href) ? fileURLToPath(href) : decodeURIComponent(href);
      if (isAbsoluteFilesystemPath(path)) return /^[\\/]{2}/.test(path) ? [] : [path];
      const normalized = normalizeWorkspaceRelativePath(path);
      // An explicit project path or a linked filename, not a prose citation like docs/README.md.
      if (normalized.includes('/') && !normalized.startsWith('./')) return [];
      const relative = normalized.replace(/^\.\//, '');
      if (/[:?#]/.test(relative) || relative.includes('\0') || !/\.[\w-]+$/.test(relative)) return [];
      return relative.split('/').some((part) => !part || part === '.' || part === '..') ? [] : [relative];
    } catch {
      return [];
    }
  });
}

/** Project a chat delivery without copying bytes or claiming a version of a mutable workspace file. */
export function createWorkspaceLinkArtifactReader(
  userId: string,
  projectRoot: (threadId: string) => Promise<string | null>,
) {
  const rootRead = createWorkspaceRootRead();
  let roots: ReturnType<typeof listWorkspaceRootEntries> | undefined;
  const rootsById = new Map<string, Promise<string>>();
  const projectIds = new Map<string, Promise<string | undefined>>();
  async function projectId(threadId: string) {
    const root = await projectRoot(threadId);
    if (!root) return;
    roots ??= listWorkspaceRootEntries(undefined, rootRead);
    const entry = (await roots).find((item) => pathsEqual(absolute(item.root), root));
    const id = entry?.id ?? durableIdForCanonicalRoot(root);
    // A UI alias can collide with another checkout. Never redirect a relative delivery there.
    const current = await getWorktreeRoot(id, undefined, rootRead).catch((error: unknown) => {
      if (!(error instanceof WorkspaceSecurityError)) throw error;
    });
    if (current && pathsEqual(absolute(current), root)) return id;
  }
  const resolve = async (candidate: string | WorkspaceContentLocator) => {
    const key = JSON.stringify(
      typeof candidate === 'string' ? [userId, candidate] : [userId, candidate.worktreeId, candidate.path],
    );
    return resolveWorkspaceLinkArtifactCached(
      key,
      async () => {
        let locator: WorkspaceContentLocator;
        if (typeof candidate === 'string') {
          // An absent delivery cannot appear in Works. Skip root discovery and missing-ancestor
          // recovery, which are useful for interactive file navigation but do not find a live file.
          await realpath(normalizeWindowsDriveLinkPath(candidate));
          roots ??= listWorkspaceRootEntries(undefined, rootRead);
          const target = await resolveWorkspaceAbsolutePath(candidate, undefined, await roots);
          if (target.kind !== 'file')
            throw Object.assign(new Error('Workspace path is not a file'), { code: 'ENOENT' });
          locator = target;
        } else {
          locator = candidate;
        }
        let root = rootsById.get(locator.worktreeId);
        if (!root) {
          root = getWorktreeRoot(locator.worktreeId, undefined, rootRead);
          rootsById.set(locator.worktreeId, root);
        }
        const file = await resolveLocalFile(await root, locator.path);
        if ('local' in file || file.mime === 'inode/directory')
          throw Object.assign(new Error('Workspace path is not a file'), { code: 'ENOENT' });
        const [, physicalPath] = await Promise.all([access(file.path, constants.R_OK), realpath(file.path)]);
        return { locator, mime: file.mime, physicalPath };
      },
      (error) => {
        if (error instanceof WorkspaceSecurityError) return error.code === 'NOT_FOUND';
        const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
        return code === 'ENOENT' || code === 'ENOTDIR';
      },
    );
  };
  const targets = new Map<string, ReturnType<typeof resolve>>();

  return async (message: StoredMessage): Promise<ThreadArtifactDTO[]> => {
    if (message.userId !== userId) return [];

    const observed = await Promise.all(
      workspaceDeliveryLinks(message).map(async (candidate) => {
        if (typeof candidate === 'string' && !isAbsoluteFilesystemPath(candidate)) {
          let project = projectIds.get(message.threadId);
          if (!project) {
            project = projectId(message.threadId);
            projectIds.set(message.threadId, project);
          }
          const worktreeId = await project;
          if (!worktreeId) return;
          candidate = { worktreeId, path: candidate };
        }
        const key = typeof candidate === 'string' ? candidate : JSON.stringify([candidate.worktreeId, candidate.path]);
        let target = targets.get(key);
        if (!target) {
          target = resolve(candidate).catch((error: unknown) => {
            if (error instanceof WorkspaceSecurityError) return undefined;
            const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
            if (
              code === 'ENOENT' ||
              code === 'ENOTDIR' ||
              code === 'EACCES' ||
              code === 'EPERM' ||
              code === 'ENAMETOOLONG'
            )
              return undefined;
            throw error;
          });
          targets.set(key, target);
        }
        return target;
      }),
    );
    if (!observed.length) return [];
    const published = new Set(projectMessageArtifacts([message]).flatMap((item) => (item.url ? [item.url] : [])));
    const emitted = new Set<string>();
    return observed.flatMap((target) => {
      if (!target || emitted.has(target.physicalPath)) return [];
      emitted.add(target.physicalPath);
      const { worktreeId, path } = target.locator;
      const name = basename(path);
      const { mime, kind } = projectFileContent({ name, mime: target.mime });
      const route = kind === 'image' || kind === 'video' || kind === 'audio' ? 'raw' : 'download';
      const url = `/api/workspace/file/${route}?${new URLSearchParams({ worktreeId, path })}`;
      if (published.has(url)) return [];
      return [
        {
          type: kind === 'image' || kind === 'video' ? kind : 'file',
          name,
          mime,
          catId: message.catId,
          createdAt: message.timestamp,
          sourceMessageId: message.id,
          url,
          ref: url,
        },
      ];
    });
  };
}
