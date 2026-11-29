'use client';
import { useEffect, useState } from 'react';
import { apiFetch } from '@/utils/api-client';
import { MemoryReadState } from '../memory/page/MemoryReadState';
import { formatMemoryDate, useMemoryRead } from '../memory/page/use-memory-read';
import { SettingsResourceToggleSwitch } from '../SettingsResourceCard';

type Setting = {
  enabled: boolean;
  revision: number;
  effectiveAt: number;
  trialId: string | null;
  block: number | null;
  trialStart?: number | null;
};
function isSetting(value: unknown): value is Setting {
  const v = value as Partial<Setting> | null;
  return (
    !!v &&
    typeof v.enabled === 'boolean' &&
    Number.isSafeInteger(v.revision) &&
    typeof v.effectiveAt === 'number' &&
    Number.isFinite(v.effectiveAt) &&
    (v.trialId === null || typeof v.trialId === 'string') &&
    (v.block === null || (Number.isInteger(v.block) && Number(v.block) >= 0 && Number(v.block) < 8))
  );
}
export function IndexYieldSetting() {
  const path = '/api/config/index-yield';
  const read = useMemoryRead(path, isSetting);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const current = read.data;
  const refresh = read.retry;
  useEffect(() => {
    const onFocus = () => refresh();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refresh]);
  useEffect(() => {
    if (!current?.trialId || current.block === null || typeof current.trialStart !== 'number') return;
    const next = current.trialStart + (current.block + 1) * 3 * 60 * 60_000;
    const timer = setTimeout(refresh, Math.max(100, next - Date.now() + 100));
    return () => clearTimeout(timer);
  }, [current, refresh]);
  const change = async (enabled: boolean) => {
    if (!current || busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await apiFetch(path, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled, expectedRevision: current.revision, reason: 'settings' }),
      });
      if (!response.ok) setError(response.status === 409 ? '设置已在别处更新，请查看当前状态。' : '保存失败，请重试。');
      read.retry();
    } catch {
      setError('服务未确认修改，请刷新当前状态。');
      read.retry();
    } finally {
      setBusy(false);
    }
  };
  return (
    <section
      aria-label="后台索引按批让位"
      className="space-y-2 rounded-xl border border-cafe-subtle bg-[var(--console-card-bg)] p-5"
    >
      <div className="flex items-center justify-between gap-4">
        <div>
          <h3 className="text-base font-medium">后台索引按批让位</h3>
          <p className="mt-1 text-sm text-cafe-muted">
            自动补索引时，每次只提交一批。正在编码的一批会做完，成员查询可以在下一批前取得名额。
          </p>
        </div>
        <SettingsResourceToggleSwitch
          ariaLabel="后台索引按批让位"
          ariaPressed={current?.enabled ?? false}
          enabled={current?.enabled ?? false}
          busy={busy}
          disabled={!current || busy || read.loading || read.error}
          onClick={() => void change(!current?.enabled)}
        />
      </div>
      <MemoryReadState loading={read.loading} error={read.error} empty={false} noun="后台索引设置" retry={read.retry} />
      {current && (
        <p className="text-compact text-cafe-secondary">
          {current.enabled ? '已开启' : '已关闭'} · 生效于 {formatMemoryDate(current.effectiveAt)}
          {current.trialId && <> · 对照试行第 {(current.block ?? 0) + 1}/8 段。手动切换会结束试行。</>}
        </p>
      )}
      {current?.trialId && !current.enabled && (
        <button
          type="button"
          className="text-sm text-cafe-accent underline"
          disabled={busy}
          onClick={() => void change(false)}
        >
          结束试行并保持关闭
        </button>
      )}
      {error && (
        <p role="alert" className="text-sm text-cafe-secondary">
          {error}
        </p>
      )}
    </section>
  );
}
