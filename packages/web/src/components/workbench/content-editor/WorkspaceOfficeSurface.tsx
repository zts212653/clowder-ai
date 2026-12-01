'use client';

import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { useShellCopy } from '@/components/shell/shell-copy';
import { useShellPresentation } from '@/components/shell/shell-presentation';
import type { WorkspaceFileNavigationOrigin } from '@/stores/chat-types';
import { apiFetch } from '@/utils/api-client';
import { ContentLandingHeader } from '../content-review/ContentLandingHeader';
import { ContentEditorOwnerSurface } from './ContentEditorOwnerSurface';
import { workspaceOfficeCopy } from './workspace-office.shell-copy';

interface EditorTarget {
  readonly contentRef: string;
  readonly sessionRef: string;
  readonly ownerRevision: number | null;
}

/** The F063 source is imported once; subsequent opens resume the durable content owner. */
export function WorkspaceOfficeSurface({
  worktreeId,
  path,
  navigationOrigin,
  onBack,
  embedded = false,
}: {
  readonly worktreeId: string;
  readonly path: string;
  readonly navigationOrigin?: WorkspaceFileNavigationOrigin;
  readonly onBack?: () => void;
  readonly embedded?: boolean;
}) {
  const localized = useShellCopy(workspaceOfficeCopy);
  const copy = useShellPresentation() === 'v2' ? localized : workspaceOfficeCopy.zh;
  const [target, setTarget] = useState<EditorTarget | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [confirmReopen, setConfirmReopen] = useState(false);
  const open = useCallback(() => setAttempt((value) => value + 1), []);
  const requestOpen = () => (target ? setConfirmReopen(true) : open());

  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    setConfirmReopen(false);
    setError(null);
    setTarget(null);
    void apiFetch('/api/workspace/content-editor', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ worktreeId, path }),
      signal: abort.signal,
    })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok)
          throw new Error(typeof body.error?.code === 'string' ? body.error.code : 'document_unavailable');
        if (typeof body.contentRef !== 'string' || typeof body.sessionRef !== 'string')
          throw new Error('document_unavailable');
        const ownerRevision =
          typeof body.ownerRevision === 'number' && Number.isSafeInteger(body.ownerRevision) && body.ownerRevision > 0
            ? body.ownerRevision
            : null;
        if (!abort.signal.aborted)
          setTarget({ contentRef: body.contentRef, sessionRef: body.sessionRef, ownerRevision });
      })
      .catch((cause: unknown) => {
        if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : 'document_unavailable');
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [attempt, path, worktreeId]);

  const reopen = (
    <button
      type="button"
      className="shrink-0 text-xs text-cafe-accent hover:underline"
      onClick={requestOpen}
      disabled={loading}
    >
      {copy.reopen}
    </button>
  );
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col" data-testid="workspace-office-surface">
      {!embedded && (
        <>
          <ContentLandingHeader
            title={path.split('/').at(-1) || path}
            navigationOrigin={navigationOrigin}
            onBack={onBack}
            versionControl={reopen}
          />
          <p className="px-3 py-2 text-xs text-cafe-muted">
            {copy.copyNotice}
            {target?.ownerRevision ? ` ${copy.openedVersion(target.ownerRevision)}` : ''}
          </p>
        </>
      )}
      {target ? (
        <ContentEditorOwnerSurface target={target} title={path.split('/').at(-1) || path} onRetry={requestOpen} />
      ) : (
        <div className="grid flex-1 place-items-center p-6 text-center">
          <div className="max-w-sm space-y-3">
            <p className="text-sm font-semibold text-cafe">{loading ? copy.opening : copy.collaborate}</p>
            <p className="text-xs leading-5 text-cafe-muted">
              {error ? ((copy.errors as Readonly<Record<string, string>>)[error] ?? copy.unavailable) : copy.firstOpen}
            </p>
            {!loading && (
              <div className="flex flex-wrap justify-center gap-4">
                <button type="button" onClick={open} className="rounded-lg bg-cafe-accent px-4 py-2 text-sm text-white">
                  {error ? copy.retry : copy.openSaved}
                </button>
                {error && (
                  <a href="/settings?s=plugins" className="self-center text-sm text-cafe-accent hover:underline">
                    {copy.settings}
                  </a>
                )}
              </div>
            )}
          </div>
        </div>
      )}
      {embedded && <WorkspaceOfficeStatus revision={target?.ownerRevision ?? null} reopen={reopen} copy={copy} />}
      <ConfirmDialog
        open={confirmReopen}
        title={copy.reopenTitle}
        message={copy.reopenWarning}
        confirmLabel={copy.discardReopen}
        cancelLabel={copy.keepCurrent}
        variant="danger"
        onCancel={() => setConfirmReopen(false)}
        onConfirm={() => {
          setConfirmReopen(false);
          open();
        }}
      />
    </div>
  );
}

function WorkspaceOfficeStatus({
  revision,
  reopen,
  copy,
}: {
  readonly revision: number | null;
  readonly reopen: ReactNode;
  readonly copy: typeof workspaceOfficeCopy.zh;
}) {
  const version = copy.copyVersion(revision);
  return (
    <div
      role="group"
      aria-label={copy.status}
      className="flex min-h-9 shrink-0 items-center gap-3 border-t border-cafe-subtle bg-cafe-surface px-3 text-xs text-cafe-muted"
    >
      <span className="min-w-0 flex-1 truncate" title={version}>
        {version}
      </span>
      <details className="relative shrink-0">
        <summary className="cursor-pointer">{copy.copyInfo}</summary>
        <p className="absolute bottom-full right-0 z-10 mb-2 w-60 max-w-[80vw] rounded-lg border border-cafe-subtle bg-cafe-surface p-3 text-cafe shadow-lg">
          {copy.copyNotice}
        </p>
      </details>
      {reopen}
    </div>
  );
}
