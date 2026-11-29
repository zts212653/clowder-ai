'use client';
import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/utils/api-client';
import { SettingsField, SettingsText } from './primitives';

interface Study {
  revision: number;
  enabled: boolean;
}
export function WatcherShadowSettings() {
  const [study, setStudy] = useState<Study | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [available, setAvailable] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  useEffect(() => {
    const abort = new AbortController();
    apiFetch('/api/watcher/shadow-study', { signal: abort.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('加载收网实验失败');
        const result: { study: Study | null; available?: boolean } = await response.json();
        if (!abort.signal.aborted) {
          setStudy(result.study ?? null);
          setLoaded(true);
          setAvailable(result.available !== false);
        }
      })
      .catch((failure) => {
        if (!abort.signal.aborted) setError(failure instanceof Error ? failure.message : '加载失败');
      });
    return () => abort.abort();
  }, []);
  async function toggle() {
    if (!loaded || pending.current) return;
    pending.current = true;
    setSaving(true);
    setError(null);
    try {
      const response = await apiFetch('/api/watcher/shadow-study', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedRevision: study?.revision ?? 0, enabled: !study?.enabled }),
      });
      if (!response.ok) throw new Error(response.status === 409 ? '实验状态已改变，请重试' : '保存收网实验失败');
      setStudy((await response.json()).study);
    } catch (failure) {
      // A lost response does not prove the write failed. Read current state before another click.
      try {
        const current = await apiFetch('/api/watcher/shadow-study');
        if (current.ok) setStudy((await current.json()).study);
        else setLoaded(false);
      } catch {
        setLoaded(false);
      }
      setError(failure instanceof Error ? failure.message : '保存失败');
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }
  return (
    <SettingsField label={`收网实验：${!loaded ? '未读取' : study?.enabled ? '开' : '关'}`}>
      <button
        type="button"
        role="switch"
        aria-label="收网实验"
        aria-checked={study?.enabled ?? false}
        disabled={!loaded || !available || saving}
        onClick={() => void toggle()}
        className="inline-flex items-center justify-center"
      >
        <span aria-hidden="true" className={`watcher-switch ${study?.enabled ? 'is-on' : ''}`} />
      </button>
      <SettingsText tone="muted">
        暂存部分线程的第一条提醒，观察后续。关闭后按原设置恢复值守，分组和病例记录保留。
      </SettingsText>
      {!loaded && !error && <SettingsText tone="muted">加载中…</SettingsText>}
      {!available && <SettingsText tone="muted">实验记录暂时无法持久保存，尚不能开启。</SettingsText>}
      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}
    </SettingsField>
  );
}
