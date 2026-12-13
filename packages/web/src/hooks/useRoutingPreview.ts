'use client';

import {
  type RoutingPreviewReason,
  type RoutingPreviewResponse,
  routingPreviewResponseSchema,
} from '@cat-cafe/shared/routing-preview';
import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/utils/api-client';
import { API_HTTP_RECOVERED, type ApiSessionIdentity, apiSessionIdentity } from '@/utils/api-session-identity';

export type RoutingPreviewScope =
  | { scope: 'thread'; threadId: string }
  | { scope: 'new-thread'; preferredCats: readonly string[] };

export type ComposerRoutingPreviewReason = RoutingPreviewReason | { kind: 'whisper_recipients' };

export type RoutingPreviewState =
  | { status: 'idle'; targetCats: []; reason: null }
  | { status: 'loading'; targetCats: []; reason: null }
  | { status: 'error'; targetCats: []; reason: null }
  | {
      status: 'ready';
      targetCats: RoutingPreviewResponse['targetCats'];
      reason: ComposerRoutingPreviewReason;
      unavailableTargets?: RoutingPreviewResponse['unavailableTargets'];
      requiresConfirmation?: boolean;
    };

const pendingPreview: RoutingPreviewState = { status: 'loading', targetCats: [], reason: null };

function sameTargets(left: readonly string[] | undefined, right: readonly string[] | undefined) {
  return (
    left === right || (!!left && !!right && left.length === right.length && left.every((id, i) => id === right[i]))
  );
}

export function useRoutingPreview({
  enabled,
  content,
  scope,
  refreshKey = '',
  suspended = false,
  sessionIdentity,
}: {
  enabled: boolean;
  content: string;
  scope: RoutingPreviewScope | null;
  refreshKey?: string | number;
  suspended?: boolean;
  sessionIdentity?: ApiSessionIdentity;
}): RoutingPreviewState {
  const [readRevision, refresh] = useState(0);
  useEffect(() => {
    const changed = () => refresh((n) => n + 1);
    window.addEventListener('plugin-addresses-refreshed', changed);
    window.addEventListener('default-responder-changed', changed);
    return () => {
      window.removeEventListener('plugin-addresses-refreshed', changed);
      window.removeEventListener('default-responder-changed', changed);
    };
  }, []);
  const [state, setState] = useState<RoutingPreviewState>({ status: 'idle', targetCats: [], reason: null });
  const scopeKind = scope?.scope;
  const threadId = scope?.scope === 'thread' ? scope.threadId : '';
  const preferredCatsKey = scope?.scope === 'new-thread' ? scope.preferredCats.join('\u0000') : '';
  const scopeKey =
    scopeKind === 'thread'
      ? `thread:${threadId}`
      : scopeKind === 'new-thread'
        ? JSON.stringify(['new-thread', refreshKey, preferredCatsKey])
        : '';
  const previousScopeKey = useRef('');

  // `refreshKey` is an event identity rather than request payload: a reply or a
  // preferred-cat save must re-run the same draft projection without inventing
  // a wire field solely to satisfy dependency inference.
  // Keep `content` as a dependency even when its @ tokens are unchanged. The
  // canonical router also consumes #ideate and routing-policy intent words; a
  // mention-only client key would make this preview disagree with real send.
  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshKey deliberately retriggers an identical request.
  useEffect(() => {
    if (!enabled || !scopeKind) {
      previousScopeKey.current = '';
      setState((previous) =>
        previous.status === 'idle' ? previous : { status: 'idle', targetCats: [], reason: null },
      );
      return;
    }
    const scopeChanged = previousScopeKey.current !== scopeKey;
    previousScopeKey.current = scopeKey;
    if (scopeChanged) setState((previous) => (previous.status === 'loading' ? previous : pendingPreview));
    if (suspended) return;
    const controller = new AbortController();
    let current = true;
    const recover = () => {
      if (sessionIdentity === apiSessionIdentity.getSnapshot()) refresh((n) => n + 1);
    };
    setState((previous) =>
      scopeChanged || previous.status !== 'ready'
        ? previous.status === 'loading'
          ? previous
          : pendingPreview
        : previous,
    );
    const timer = window.setTimeout(() => {
      const body =
        scopeKind === 'thread'
          ? { scope: 'thread' as const, threadId, content }
          : {
              scope: 'new-thread' as const,
              preferredCats: preferredCatsKey ? preferredCatsKey.split('\u0000') : [],
              content,
            };
      void apiFetch(
        '/api/routing/preview',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal,
        },
        sessionIdentity ? { sessionIdentity } : undefined,
      )
        .then(async (response) => {
          if (!response.ok) throw new Error(`Routing preview failed: ${response.status}`);
          const parsed = routingPreviewResponseSchema.safeParse(await response.json());
          if (!parsed.success) throw new Error('Invalid routing preview response');
          if (current)
            setState((previous) =>
              previous.status === 'ready' &&
              previous.reason.kind === parsed.data.reason.kind &&
              (previous.reason.kind !== 'thread_policy' ||
                (parsed.data.reason.kind === 'thread_policy' &&
                  previous.reason.baseKind === parsed.data.reason.baseKind)) &&
              sameTargets(previous.targetCats, parsed.data.targetCats) &&
              previous.requiresConfirmation === parsed.data.requiresConfirmation &&
              sameTargets(previous.unavailableTargets, parsed.data.unavailableTargets)
                ? previous
                : { status: 'ready', ...parsed.data },
            );
        })
        .catch((error: unknown) => {
          if (!current || controller.signal.aborted) return;
          if (error instanceof DOMException && error.name === 'AbortError') return;
          if (sessionIdentity) window.addEventListener(API_HTTP_RECOVERED, recover, { once: true });
          setState((previous) =>
            previous.status === 'error' ? previous : { status: 'error', targetCats: [], reason: null },
          );
        });
    }, 150);
    return () => {
      current = false;
      window.clearTimeout(timer);
      controller.abort();
      window.removeEventListener(API_HTTP_RECOVERED, recover);
    };
  }, [
    content,
    enabled,
    readRevision,
    preferredCatsKey,
    refreshKey,
    scopeKey,
    scopeKind,
    sessionIdentity,
    suspended,
    threadId,
  ]);

  return enabled && scopeKind === 'new-thread' && previousScopeKey.current !== scopeKey ? pendingPreview : state;
}
