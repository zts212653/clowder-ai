'use client';
import type { SelfEffortMemberStatus } from '@cat-cafe/shared';
import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/utils/api-client';
import { HelpTip } from '../HelpTip';

const TITLE = '允许猫自己设下一轮思考档位';

export function MemberSelfEffort({ catId }: { catId: string }) {
  const [status, setStatus] = useState<SelfEffortMemberStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const generation = useRef(0);
  const pending = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: retry is the manual "read again" trigger, not read inside the effect.
  useEffect(() => {
    let disposed = false;
    setStatus(null);
    setError(null);
    const load = async () => {
      const started = generation.current;
      try {
        const response = await apiFetch(`/api/cats/${encodeURIComponent(catId)}/self-effort`);
        if (!response.ok) throw new Error('读取设置失败');
        const value: SelfEffortMemberStatus = await response.json();
        if (!disposed && started === generation.current && !pending.current) {
          setStatus(value);
          setError(null);
        }
      } catch {
        if (!disposed && started === generation.current && !pending.current) setError('读取设置失败');
      }
    };
    void load();
    const timer = setInterval(() => void load(), 30_000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [catId, retry]);
  if (status && !status.supported) return null;
  const save = async () => {
    if (!status || busy) return;
    generation.current++;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      const response = await apiFetch(`/api/cats/${encodeURIComponent(catId)}/self-effort`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: !status.enabled }),
      });
      if (!response.ok) throw new Error('保存失败');
      setStatus(await response.json());
    } catch {
      setError('保存结果未确认，请重新读取设置。');
    } finally {
      setBusy(false);
      generation.current++;
      pending.current = false;
    }
  };
  return (
    <section className="mt-6 border-t border-[var(--console-border-soft)] pt-5" aria-label="猫自设思考档位">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-medium text-cafe-primary">
            {TITLE}
            <HelpTip topic="猫自己设档位">
              猫可以在一轮结束前，为自己下一次启动选一档思考强度（最高到 xhigh）。只管下一次，一次性，用完回到默认。
              你在线程里手动设过档位的话，以你为准。换档不会让缓存作废（只对已验证的模型开放）。
              关闭后猫不能再设，已设未用的会被丢弃。
            </HelpTip>
          </div>
          <p className="mt-1 text-xs text-cafe-secondary">更改立即生效。试用中，只对 Sonnet 5.5 / Opus 5.5 开放。</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-label={TITLE}
          aria-checked={status?.enabled ?? false}
          disabled={!status || busy}
          onClick={() => void save()}
          className="flex min-h-11 w-11 shrink-0 items-center justify-center disabled:opacity-50"
        >
          <span
            className={`relative h-4 w-[26px] rounded-full border transition-colors ${status?.enabled ? 'border-[var(--cafe-text)] bg-[var(--cafe-text)]' : 'border-[var(--cafe-text-muted)] bg-[var(--console-card-bg)]'}`}
          >
            <span
              className={`absolute left-px top-px h-3 w-3 rounded-full transition-transform ${status?.enabled ? 'translate-x-[10px] bg-[var(--console-card-bg)]' : 'bg-[var(--cafe-text-muted)]'}`}
            />
          </span>
        </button>
      </div>
      {!status && !error && <p className="mt-2 text-xs text-cafe-secondary">正在读取设置…</p>}
      {error && (
        <p role="alert" className="mt-2 text-xs text-cafe-secondary">
          {error}{' '}
          <button type="button" onClick={() => setRetry((n) => n + 1)} className="underline">
            重试
          </button>
        </p>
      )}
    </section>
  );
}
