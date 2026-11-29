'use client';
import { useCatData } from '@/hooks/useCatData';
import { useWatcher } from '@/hooks/useWatcher';
import { AppTooltip } from '../AppTooltip';
import { useShellPresentation } from '../shell/shell-presentation';
import { SuggestionAvatar } from '../suggestions/SuggestionAvatar';

function pauseTime(until: number) {
  return new Date(until).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}
function resolveWatcherMembers(state: NonNullable<ReturnType<typeof useWatcher>['state']>): string[] {
  if (state.reviewingCatIds?.length) return [...new Set(state.reviewingCatIds)];
  if (state.config.routing) return [state.config.routing.primary.catId];
  if (state.config.panel?.enabled) return state.config.panel.members.map(({ catId }) => catId);
  return [state.config.memberCatId];
}

function resolveWatcherStatus(state: NonNullable<ReturnType<typeof useWatcher>['state']>): {
  dotTone: 'is-paused' | 'is-muted' | 'is-reviewing' | 'is-watching';
  suffix?: string;
} {
  if (state.pausedUntil) return { dotTone: 'is-paused', suffix: `已暂停至 ${pauseTime(state.pausedUntil)}` };
  if (state.labelMuted) return { dotTone: 'is-muted', suffix: '免打扰' };
  if (state.reviewing) return { dotTone: 'is-reviewing', suffix: '查看中' };
  return { dotTone: 'is-watching' };
}

export function WatcherChip({ threadId }: { threadId: string }) {
  const isV2 = useShellPresentation() === 'v2';
  const { state, error } = useWatcher(threadId);
  const { getCatById } = useCatData();
  const hasWatcherTarget = Boolean(
    state?.config.routing || state?.config.panel?.enabled || state?.capability.supported,
  );
  if (!state || error || !state.rolloutEnabled || !state.enabled || !hasWatcherTarget) return null;
  const members = resolveWatcherMembers(state);
  const names = members
    .map((catId) => {
      const cat = getCatById(catId);
      return cat?.nickname ?? cat?.displayName ?? catId;
    })
    .join('、');
  const { dotTone, suffix } = resolveWatcherStatus(state);
  const headline = `守望猫 · ${members.length > 1 ? `${members.length} 只` : names}`;
  const tooltipLabel = members.length > 1 ? `守望猫 · ${members.length} 只（${names}）` : `守望猫 · ${names}`;
  const accessibleLabel = suffix ? `${tooltipLabel} · ${suffix}` : tooltipLabel;
  const chip = (
    <span
      className={isV2 ? 'w-chip shell-focusable' : 'w-chip'}
      role="status"
      tabIndex={isV2 ? 0 : undefined}
      aria-label={accessibleLabel}
      data-testid="watcher-chip"
      title={isV2 ? undefined : accessibleLabel}
    >
      <span className="w-chip-avatars">
        {members.map((catId) => (
          <SuggestionAvatar key={catId} catId={catId} watcher />
        ))}
      </span>
      <span className="w-chip-label">{headline}</span>
      <span className={`w-dot ${dotTone}`} data-testid="watcher-status-dot" aria-hidden="true" />
      {suffix && <span className="w-chip-suffix text-cafe-secondary">{suffix}</span>}
    </span>
  );
  return isV2 ? (
    <AppTooltip label={tooltipLabel} detail={suffix} side="bottom" multiline showOnClick>
      {chip}
    </AppTooltip>
  ) : (
    chip
  );
}
export function WatcherThreadCard({ threadId }: { threadId: string }) {
  const { state, error, saving, update } = useWatcher(threadId);
  const selected =
    state &&
    (state.config.routing || state.config.scope === 'all'
      ? state.control.enabled !== false
      : state.control.enabled === true);
  return (
    <div
      className="watcher-thread-card mb-2 rounded-xl border border-cafe-subtle px-3 py-2"
      data-testid="watcher-thread-card"
    >
      <button
        type="button"
        role="switch"
        aria-checked={selected ?? false}
        aria-label="守望这条对话"
        disabled={!state || saving}
        onClick={() => void update({ enabled: !selected })}
        className="flex w-full items-center justify-between rounded text-left text-sm text-cafe-primary disabled:opacity-50"
      >
        <span>守望这条对话</span>
        <span aria-hidden="true" className={`watcher-switch ${selected ? 'is-on' : ''}`} />
      </button>
      <a href="/settings?s=concierge#watcher" className="mt-1 block text-xs text-cafe-secondary">
        {!state?.config?.routing && state?.config?.panel?.enabled
          ? `守望猫 · ${state.config.panel.members.length} 只`
          : state
            ? state.memberName || '选择主守望猫'
            : '加载中'}{' '}
        ›
      </a>
      {state?.pausedUntil && (
        <button
          type="button"
          disabled={saving}
          className="mt-2 text-xs text-cafe-muted"
          onClick={() => void update({ pausedUntil: null })}
        >
          已暂停至 {pauseTime(state.pausedUntil)} · 恢复
        </button>
      )}
      {state && !state.config.enabled && <p className="mt-1 text-xs text-cafe-muted">总开关已关闭</p>}
      {error && (
        <p role="alert" className="mt-1 text-xs text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
