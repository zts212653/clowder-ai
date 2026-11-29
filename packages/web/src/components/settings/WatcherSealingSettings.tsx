'use client';
import { WATCHER_SEALING_DEFAULT_THRESHOLD, watcherSealingThresholdSchema } from '@cat-cafe/shared';
import { SettingsField, SettingsText } from './primitives';
import { useWatcherSealing } from './useWatcherSealing';

export function WatcherSealingSettings({ watcherEnabled }: { watcherEnabled: boolean }) {
  const { study, loaded, available, saving, error, draft, setDraft, save } = useWatcherSealing();
  const threshold = watcherSealingThresholdSchema.safeParse(Number(draft));
  const { editable, switchReady, mayTurnOn, changed, status } = controls(
    { study, loaded, available, saving },
    watcherEnabled,
    threshold.success,
    Number(draft),
  );
  const submit = (enabled: boolean) => {
    if (threshold.success) void save(enabled, threshold.data);
  };
  return (
    <SettingsField label={`会话封存对照：${status}`}>
      <button
        type="button"
        role="switch"
        aria-label="会话封存对照"
        aria-checked={study?.effectiveEnabled ?? false}
        disabled={!switchReady || (!study?.enabled && !mayTurnOn)}
        onClick={() => submit(!study?.enabled)}
        className="inline-flex items-center justify-center"
      >
        <span aria-hidden="true" className={`watcher-switch ${study?.effectiveEnabled ? 'is-on' : ''}`} />
      </button>
      <label className="mt-2 flex flex-wrap items-center gap-2 text-sm">
        <span>封存阈值（token）</span>
        <input
          aria-label="封存阈值 token"
          type="number"
          min={10000}
          max={1000000}
          step={10000}
          value={draft}
          disabled={!editable}
          onChange={(event) => setDraft(event.target.value)}
          className="w-32 rounded-md border border-cafe bg-cafe-surface px-2 py-1 text-cafe"
        />
        <button
          type="button"
          disabled={!editable || !threshold.success || !changed}
          onClick={() => submit(false)}
          className="rounded-md border border-cafe px-2 py-1 disabled:opacity-50"
        >
          保存阈值
        </button>
      </label>
      <SettingsText tone="muted">
        随机选取20%的工作线程试用一周。上下文达到阈值时，下一轮开启新会话，其余线程照旧。
        关闭只停止自动封存，守望继续按原设置值守；分组和旧会话记录保留。
      </SettingsText>
      {!watcherEnabled && <SettingsText tone="muted">守望猫目前关闭，重开后才可开始对照。</SettingsText>}
      {study?.endsAt && (
        <SettingsText tone="muted">
          本次对照结束时间：{new Date(study.endsAt).toLocaleString()}。结束后自动停用这一档。
        </SettingsText>
      )}
      {!available && <SettingsText tone="muted">记录暂时无法持久保存，尚不能开启。</SettingsText>}
      {!loaded && !error && <SettingsText tone="muted">加载中…</SettingsText>}
      {error && (
        <p role="alert" className="text-sm text-semantic-critical">
          {error}
        </p>
      )}
    </SettingsField>
  );
}

function controls(
  state: Pick<ReturnType<typeof useWatcherSealing>, 'study' | 'loaded' | 'available' | 'saving'>,
  watcherEnabled: boolean,
  valid: boolean,
  draft: number,
) {
  const { study, loaded, available, saving } = state;
  const editable = loaded && available && !saving && !study?.effectiveEnabled && !study?.expired;
  const switchReady = loaded && available && !saving && !study?.expired;
  const mayTurnOn = watcherEnabled && valid;
  const changed = draft !== (study?.thresholdTokens ?? WATCHER_SEALING_DEFAULT_THRESHOLD);
  return { editable, switchReady, mayTurnOn, changed, status: statusText(loaded, study) };
}
function statusText(loaded: boolean, study: ReturnType<typeof useWatcherSealing>['study']) {
  if (!loaded) return '未读取';
  if (study?.expired) return '已结束';
  return study?.effectiveEnabled ? '开' : '关';
}
