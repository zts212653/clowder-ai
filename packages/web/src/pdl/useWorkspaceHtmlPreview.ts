import type { WorkspaceContentLocator } from '@cat-cafe/shared';
import { useEffect, useState } from 'react';
import { apiFetch } from '@/utils/api-client';
import { write } from './owner-api';

function previewDocument(content: string, assetBase: string) {
  const policy = [
    "default-src 'none'",
    `img-src ${assetBase} data: blob:`,
    `style-src ${assetBase} 'unsafe-inline'`,
    `script-src ${assetBase} 'unsafe-inline'`,
    `font-src ${assetBase} data:`,
    `media-src ${assetBase} blob:`,
    "connect-src 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    `base-uri ${assetBase}`,
  ].join('; ');
  const attribute = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${attribute(policy)}"><base href="${attribute(assetBase)}">${content}`;
}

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
    void write<{ id: string; assetPath: string }>('/api/workspace/html-preview', { worktreeId, path })
      .then(({ id, assetPath }) => {
        if (typeof id !== 'string' || assetPath !== `/api/workspace/html-preview/${encodeURIComponent(id)}/`) {
          throw new Error('Invalid HTML preview grant');
        }
        grantUrl = assetPath.slice(0, -1);
        if (closed) {
          revoke();
          return;
        }
        // Use the Web origin's existing API proxy. The sandbox receives the grant, never the session.
        const assetBase = new URL(assetPath, window.location.origin).href;
        setLoaded({ key, content, document: previewDocument(content, assetBase) });
      })
      .catch(() => {
        if (!closed) setLoaded({ key, content, document: null });
      });
    return () => {
      closed = true;
      revoke();
    };
  }, [worktreeId, path, key, content]);

  if (!target || content === null) return null;
  if (!loaded || loaded.key !== key || loaded.content !== content) return { load: 'loading', document: null };
  return { load: loaded.document === null ? 'error' : '', document: loaded.document };
}
