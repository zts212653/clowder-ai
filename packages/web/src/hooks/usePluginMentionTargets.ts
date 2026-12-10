'use client';

import type { PluginMentionTarget } from '@cat-cafe/shared';
import { useEffect, useState } from 'react';
import { apiFetch } from '@/utils/api-client';

export interface PluginTargets {
  /** Enabled instances that can be addressed now (@alias). */
  targets: PluginMentionTarget[];
  /** Every instance that has an address, for receipts and replies of earlier messages. */
  knownTargets: PluginMentionTarget[];
}

/** Addressed plugin instances, read while a view shows them; re-read when a plugin operation or address changes. */
export function usePluginTargets(needed: unknown): PluginTargets | undefined {
  const [targets, setTargets] = useState<PluginTargets>();
  useEffect(() => {
    if (!needed) return;
    const abort = new AbortController();
    const read = async () => {
      const response = await apiFetch('/api/plugin-manager/addressed-targets', { signal: abort.signal });
      if (!response.ok || abort.signal.aborted) return;
      const body = (await response.json()) as Partial<PluginTargets>;
      if (!abort.signal.aborted)
        setTargets({ targets: body.targets ?? [], knownTargets: body.knownTargets ?? body.targets ?? [] });
    };
    const reread = () => void read().catch(() => undefined);
    const frame = requestAnimationFrame(reread);
    window.addEventListener('cat-cafe:plugin-operation-changed', reread);
    window.addEventListener('plugin-targets-changed', reread);
    return () => {
      abort.abort();
      cancelAnimationFrame(frame);
      window.removeEventListener('cat-cafe:plugin-operation-changed', reread);
      window.removeEventListener('plugin-targets-changed', reread);
    };
  }, [needed]);
  return targets;
}
