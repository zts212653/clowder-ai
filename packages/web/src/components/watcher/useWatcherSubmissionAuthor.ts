'use client';

import type { ConnectorSource, MessageFrom, RichBlock } from '@cat-cafe/shared';
import { useEffect, useMemo, useState } from 'react';
import { apiFetch } from '@/utils/api-client';

const TASTE_BLOCK_PREFIX = 'taste-proposal-';
const PROFILE_BLOCK_PREFIX = 'profile-update-';

function resolveWatcherSubmissionEndpoint(
  from: MessageFrom | undefined,
  source: ConnectorSource,
  blocks: readonly RichBlock[],
): string | null {
  if (
    from?.kind !== 'system' ||
    from.service !== 'watcher-panel' ||
    source.connector !== 'watcher-panel' ||
    typeof source.meta?.roundId === 'string'
  ) {
    return null;
  }

  for (const block of blocks) {
    const approval =
      'meta' in block && block.meta && typeof block.meta === 'object' && 'approval' in block.meta
        ? (block.meta.approval as { producerId?: unknown; canonicalProposalId?: unknown } | undefined)
        : undefined;
    if (approval && typeof approval.canonicalProposalId === 'string' && approval.canonicalProposalId.trim()) {
      if (approval.producerId === 'F221') {
        return `/api/taste-proposals/${encodeURIComponent(approval.canonicalProposalId)}`;
      }
      if (approval.producerId === 'F231') {
        return `/api/profile-updates/${encodeURIComponent(approval.canonicalProposalId)}`;
      }
    }
    if (block.id.startsWith(TASTE_BLOCK_PREFIX) && block.id.length > TASTE_BLOCK_PREFIX.length) {
      return `/api/taste-proposals/${encodeURIComponent(block.id.slice(TASTE_BLOCK_PREFIX.length))}`;
    }
    if (block.id.startsWith(PROFILE_BLOCK_PREFIX) && block.id.length > PROFILE_BLOCK_PREFIX.length) {
      return `/api/profile-updates/${encodeURIComponent(block.id.slice(PROFILE_BLOCK_PREFIX.length))}`;
    }
  }
  return null;
}

/**
 * Resolves the underlying cat for an owner-authenticated watcher memory submission card
 * without persisting cat identity onto the anonymous thread message read by working cats.
 */
export function useWatcherSubmissionAuthor(
  from: MessageFrom | undefined,
  source: ConnectorSource,
  blocks: readonly RichBlock[],
): string | undefined {
  const endpoint = useMemo(() => resolveWatcherSubmissionEndpoint(from, source, blocks), [from, source, blocks]);
  const [identity, setIdentity] = useState<{ endpoint: string; catId: string }>();

  useEffect(() => {
    if (!endpoint) return;
    const abort = new AbortController();
    void apiFetch(endpoint, { signal: abort.signal })
      .then(async (response) => {
        if (!response.ok || abort.signal.aborted) return;
        const payload = (await response.json().catch(() => null)) as {
          sourceRole?: unknown;
          catId?: unknown;
          sourceCatId?: unknown;
        } | null;
        if (abort.signal.aborted || payload?.sourceRole !== 'watcher') return;
        const catId =
          typeof payload.catId === 'string' && payload.catId.trim()
            ? payload.catId.trim()
            : typeof payload.sourceCatId === 'string' && payload.sourceCatId.trim()
              ? payload.sourceCatId.trim()
              : '';
        if (catId) setIdentity({ endpoint, catId });
      })
      .catch(() => {
        // Unavailable owner attribution degrades cleanly to the anonymous watcher label.
      });
    return () => abort.abort();
  }, [endpoint]);

  return endpoint && identity?.endpoint === endpoint ? identity.catId : undefined;
}
