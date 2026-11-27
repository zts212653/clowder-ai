import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { markdownInlineFileLinks, projectFileContent, type ThreadArtifactDTO } from '@cat-cafe/shared';
import { isAbsoluteFilesystemPath } from '@cat-cafe/shared/utils';
import type { StoredMessage } from '../cats/services/stores/ports/MessageStore.js';
import { resolveWorkspaceAbsolutePath, type WorkspaceAbsolutePathTarget } from './workspace-path-resolution.js';
import { listWorkspaceRootEntries, WorkspaceSecurityError } from './workspace-security.js';

/** Project a chat delivery without copying bytes or claiming a version of a mutable workspace file. */
export function createWorkspaceLinkArtifactReader(userId: string) {
  let roots: ReturnType<typeof listWorkspaceRootEntries> | undefined;
  const targets = new Map<string, Promise<WorkspaceAbsolutePathTarget | undefined>>();

  return async (message: StoredMessage): Promise<ThreadArtifactDTO[]> => {
    if (!message.catId || message.userId !== userId) return [];
    const paths = new Set<string>();
    for (const href of markdownInlineFileLinks(message.content ?? '')) {
      if (href.includes('#') || href.includes('?') || /:\d+(?::\d+)?$/.test(href)) continue;
      try {
        const candidate = /^file:\/\//i.test(href) ? fileURLToPath(href) : decodeURIComponent(href);
        if (isAbsoluteFilesystemPath(candidate) && !/^[\\/]{2}/.test(candidate)) paths.add(candidate);
      } catch {
        // A malformed link is not a workspace publication.
      }
    }

    const observed = await Promise.all(
      [...paths].map((path) => {
        let target = targets.get(path);
        if (!target) {
          roots ??= listWorkspaceRootEntries();
          target = roots.then((entries) =>
            resolveWorkspaceAbsolutePath(path, undefined, entries).catch((error: unknown) => {
              if (!(error instanceof WorkspaceSecurityError)) throw error;
              return undefined;
            }),
          );
          targets.set(path, target);
        }
        return target;
      }),
    );
    return observed.flatMap((target) => {
      if (!target || target.kind !== 'file') return [];
      const name = basename(target.path);
      const { mime, kind } = projectFileContent({ name });
      const route = kind === 'image' || kind === 'video' || kind === 'audio' ? 'raw' : 'download';
      const url = `/api/workspace/file/${route}?${new URLSearchParams({ worktreeId: target.worktreeId, path: target.path })}`;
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
