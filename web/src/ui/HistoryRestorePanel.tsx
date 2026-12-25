import { AlertTriangle, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { countRunes, createLatestRequestGuard, formatSnapshotTimestamp, historyReasonText, resolveConflictLabels } from "../lib/historyConflict";
import { useI18n } from "../lib/i18n";
import "./HistoryRestorePanel.css";

export interface HistorySnapshotItem {
  version: number;
  savedAt: string;
  reason?: string;
  preview: string;
}

export function useVersionHistory(entityKey: string, fetchItems: () => Promise<HistorySnapshotItem[]>) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<HistorySnapshotItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [restoringVersion, setRestoringVersion] = useState<number | null>(null);
  const guardRef = useRef<ReturnType<typeof createLatestRequestGuard> | null>(null);
  if (!guardRef.current) guardRef.current = createLatestRequestGuard(entityKey);
  const openRef = useRef(false);
  openRef.current = open;
  const fetchRef = useRef(fetchItems);
  fetchRef.current = fetchItems;

  useEffect(() => {
    guardRef.current!.reset(entityKey);
    setOpen(false);
    setItems([]);
    setLoading(false);
    setError("");
    setRestoringVersion(null);
  }, [entityKey]);

  const load = useCallback(async () => {
    const token = guardRef.current!.begin();
    setLoading(true);
    setError("");
    try {
      const next = await fetchRef.current();
      if (guardRef.current!.isCurrent(token)) setItems(next);
    } catch (e) {
      if (guardRef.current!.isCurrent(token)) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (guardRef.current!.isCurrent(token)) setLoading(false);
    }
  }, []);

  const toggle = useCallback(() => {
    const next = !openRef.current;
    setOpen(next);
    if (next) void load();
  }, [load]);
  const refreshIfOpen = useCallback(() => {
    if (openRef.current) void load();
  }, [load]);
  return { open, setOpen, items, loading, error, restoringVersion, setRestoringVersion, load, toggle, refreshIfOpen };
}

export function VersionConflictBox({
  kind = "restore",
  title,
  currentLabel,
  currentText,
  targetLabel,
  targetText,
  busy = false,
  onKeepCurrent,
  onOverwriteWithSnapshot,
}: {
  kind?: "patch" | "restore";
  title: string;
  currentLabel: string;
  currentText: string;
  targetLabel: string;
  targetText: string;
  busy?: boolean;
  onKeepCurrent: () => void;
  onOverwriteWithSnapshot: () => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const labels = resolveConflictLabels(kind, resolvedLocale);
  const pane = (label: string, text: string) => (
    <div className="hist-conflict-pane">
      <div className="hist-conflict-label">{label} · {L(`${countRunes(text)} 字`, `${countRunes(text)} chars`)}</div>
      <div className="hist-conflict-text">{text || L("（空内容）", "(Empty)")}</div>
    </div>
  );
  return (
    <div className="hist-conflict" role="alert">
      <div className="hist-conflict-title"><AlertTriangle size={14} /><span>{title}</span></div>
      <div className="hist-conflict-grid">{pane(currentLabel, currentText)}{pane(targetLabel, targetText)}</div>
      <div className="hist-conflict-foot">
        <span className="hist-conflict-hint">{L("写入前会先把当前内容存成新快照，两版都不丢", "Current text is snapshotted first so nothing is lost")}</span>
        <div className="hist-conflict-btns">
          <button type="button" className="btn subtle btn-sm" disabled={busy} onClick={onKeepCurrent}>{labels.keep}</button>
          <button type="button" className="btn primary btn-sm" disabled={busy} onClick={onOverwriteWithSnapshot}>{labels.overwrite}</button>
        </div>
      </div>
    </div>
  );
}

export function HistoryRestorePanel({
  title,
  items,
  loading,
  error,
  restoringVersion = null,
  restoreDisabled = false,
  restoreDisabledTitle,
  onRetry,
  onClose,
  onRestore,
}: {
  title: string;
  items: HistorySnapshotItem[];
  loading: boolean;
  error?: string;
  restoringVersion?: number | null;
  restoreDisabled?: boolean;
  restoreDisabledTitle?: string;
  onRetry: () => void;
  onClose: () => void;
  onRestore: (item: HistorySnapshotItem) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <div className="hist-panel" role="region" aria-label={title}>
      <div className="hist-panel-head">
        <span className="hist-panel-title">{title}</span>
        <button type="button" className="hist-panel-link" onClick={onClose}>{L("收起", "Collapse")}</button>
      </div>
      {loading ? (
        <div className="hist-state">{L("正在加载历史快照…", "Loading version history…")}</div>
      ) : error ? (
        <div className="hist-state is-error">
          <strong>{L("读取历史快照失败", "Failed to load history")}</strong>
          <p>{error}</p>
          <button type="button" className="btn subtle btn-sm" onClick={onRetry}>{L("重试", "Retry")}</button>
        </div>
      ) : items.length === 0 ? (
        <div className="hist-state">
          <strong>{L("还没有历史版本", "No snapshots yet")}</strong>
          <p>{L("以后每次更新或精简前都会自动存一份快照，随时可以安全恢复。", "Snapshots are saved automatically before future edits so you can restore anytime.")}</p>
        </div>
      ) : (
        items.map((item) => (
          <div key={item.version} className="hist-item">
            <div className="hist-item-top">
              <span className="hist-item-left">
                <span className="hist-ver">v{item.version}</span>
                <span className="hist-reason">{historyReasonText(item.reason, resolvedLocale)}</span>
              </span>
              <span className="hist-time">{formatSnapshotTimestamp(item.savedAt)}</span>
            </div>
            <div className="hist-preview">{item.preview}</div>
            <div className="hist-item-foot">
              <button
                type="button"
                className="btn subtle btn-sm"
                disabled={restoreDisabled || restoringVersion !== null}
                title={restoreDisabled ? restoreDisabledTitle : undefined}
                onClick={() => onRestore(item)}
              >
                <RotateCcw size={12} />
                <span>{restoringVersion === item.version ? L("恢复中…", "Restoring…") : L("恢复此版", "Restore")}</span>
              </button>
            </div>
          </div>
        ))
      )}
    </div>
  );
}
