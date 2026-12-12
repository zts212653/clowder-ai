import type { WorkspaceContentLocator } from '@cat-cafe/shared';
import { useEffect, useMemo, useState } from 'react';
import { apiFetch } from '@/utils/api-client';
import { write } from './owner-api';

/** Restore the Workspace HTML viewer's opaque iframe and directory-scoped asset grant. */
export function useWorkspaceHtmlPreview(target: WorkspaceContentLocator | null, content: string | null) {
  const worktreeId = target?.worktreeId;
  const path = target?.path;
  const key = JSON.stringify([worktreeId, path]);
  const [loaded, setLoaded] = useState<{ key: string; content: string; document: string | null } | null>(null);

  useEffect(() => {
    setLoaded(null);
    if (!worktreeId || !path || content === null) return;

    let closed = false;
    let grantUrl: string | undefined;
    const revoke = () => {
      if (grantUrl) void apiFetch(grantUrl, { method: 'DELETE' }).catch(() => undefined);
    };
    void write<{ id: string; assetPath: string }>('/api/workspace/html-preview', { worktreeId, path, document: true })
      .then(({ id, assetPath }) => {
        if (
          typeof id !== 'string' ||
          assetPath !== `/api/workspace/html-preview/${encodeURIComponent(id)}/document.html`
        ) {
          throw new Error('Invalid HTML preview grant');
        }
        grantUrl = assetPath.slice(0, assetPath.lastIndexOf('/'));
        if (closed) {
          revoke();
          return;
        }
        // The frame navigates to its own grant. The API enforces the sandbox and scoped asset CSP.
        setLoaded({ key, content, document: assetPath });
      })
      .catch(() => {
        if (!closed) setLoaded({ key, content, document: null });
      });
    return () => {
      closed = true;
      revoke();
    };
  }, [worktreeId, path, key, content]);

  return useMemo(() => {
    if (!worktreeId || !path || content === null) return null;
    if (!loaded || loaded.key !== key || loaded.content !== content) return { load: 'loading', document: null };
    return { load: loaded.document === null ? 'error' : '', document: loaded.document };
  }, [worktreeId, path, key, content, loaded]);
}
