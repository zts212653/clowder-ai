import { WATCHER_SEALING_DEFAULT_THRESHOLD } from '@cat-cafe/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/utils/api-client';

interface SealingView {
  revision: number;
  enabled: boolean;
  effectiveEnabled: boolean;
  expired: boolean;
  thresholdTokens: number;
  endsAt?: number;
}
interface Snapshot {
  study: SealingView | null;
  available?: boolean;
}
async function read(signal?: AbortSignal): Promise<Snapshot> {
  const response = await apiFetch('/api/watcher/session-sealing', signal ? { signal } : undefined);
  if (!response.ok) throw new Error('加载会话封存设置失败');
  return response.json();
}
const message = (error: unknown) => (error instanceof Error ? error.message : '保存失败');

export function useWatcherSealing() {
  const [study, setStudy] = useState<SealingView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [available, setAvailable] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState(String(WATCHER_SEALING_DEFAULT_THRESHOLD));
  const pending = useRef(false);
  const apply = useCallback((snapshot: Snapshot) => {
    setStudy(snapshot.study);
    setDraft(String(snapshot.study?.thresholdTokens ?? WATCHER_SEALING_DEFAULT_THRESHOLD));
    setAvailable(snapshot.available !== false);
    setLoaded(true);
  }, []);
  useEffect(() => {
    const abort = new AbortController();
    read(abort.signal)
      .then((snapshot) => {
        if (!abort.signal.aborted) apply(snapshot);
      })
      .catch((failure) => {
        if (!abort.signal.aborted) setError(message(failure));
      });
    return () => abort.abort();
  }, [apply]);
  async function refreshAfterUncertainWrite(failure: unknown) {
    try {
      apply(await read());
    } catch {
      setLoaded(false);
    }
    setError(message(failure));
  }
  async function save(enabled: boolean, thresholdTokens: number) {
    if (!loaded || pending.current) return;
    pending.current = true;
    setSaving(true);
    setError(null);
    try {
      const response = await apiFetch('/api/watcher/session-sealing', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedRevision: study?.revision ?? 0, enabled, thresholdTokens }),
      });
      if (!response.ok) throw new Error((await response.json()).error ?? '保存会话封存设置失败');
      apply(await response.json());
    } catch (failure) {
      // A transport error does not prove whether the control was committed.
      await refreshAfterUncertainWrite(failure);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }
  return { study, loaded, available, saving, error, draft, setDraft, save };
}
