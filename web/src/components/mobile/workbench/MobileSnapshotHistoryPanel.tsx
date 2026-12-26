import { Check, History, RotateCcw } from "lucide-react";
import { useState, type ReactNode } from "react";

export interface MobileSnapshotItem {
  version: number;
  savedAt: string;
  reason?: string;
  preview: string;
}

export function MobileSwitchRow({
  label,
  sub,
  checked,
  ariaLabel,
  onToggle,
}: {
  label: string;
  sub?: string;
  checked: boolean;
  ariaLabel: string;
  onToggle: () => void;
}) {
  return (
    <div className="m-wb-toggle-row">
      {sub ? (
        <div>
          <div className="m-wb-card-title">{label}</div>
          <div className="m-wb-sub">{sub}</div>
        </div>
      ) : (
        <span>{label}</span>
      )}
      <button
        type="button"
        className={`m-wb-switch${checked ? " is-on" : ""}`}
        onClick={onToggle}
        aria-label={ariaLabel}
      />
    </div>
  );
}

export function MobileSnapshotHistoryEditorFooter({
  historyTitle,
  saving,
  L,
  loadHistory,
  onRestore,
  onCancel,
  onSave,
}: {
  historyTitle: string;
  saving: boolean;
  L: (zh: string, en: string) => string;
  loadHistory: () => Promise<MobileSnapshotItem[]>;
  onRestore: (version: number) => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [items, setItems] = useState<MobileSnapshotItem[] | null>(null);

  const toggleHistory = async () => {
    setOpen((v) => !v);
    if (items !== null || loading) return;
    setLoading(true);
    try {
      setItems(await loadHistory());
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      <div className="m-wb-actions">
        <button type="button" className="btn subtle btn-sm" onClick={() => void toggleHistory()}>
          <History size={13} />
          <span>{L("历史版本", "History")}</span>
        </button>
        <div className="m-wb-actions-r">
          <button type="button" className="btn subtle btn-sm" onClick={onCancel}>
            {L("取消", "Cancel")}
          </button>
          <button type="button" className="btn primary btn-sm" disabled={saving} onClick={onSave}>
            <Check size={13} />
            <span>{saving ? L("保存中…", "Saving…") : L("保存", "Save")}</span>
          </button>
        </div>
      </div>

      {open && (
        <div className="m-bs-group m-wb-card">
          <div className="m-wb-card-hd">
            <span className="m-wb-card-title">{historyTitle}</span>
          </div>
          {loading ? (
            <div className="m-bs-empty">{L("加载中…", "Loading…")}</div>
          ) : !items || items.length === 0 ? (
            <div className="m-bs-empty">{L("暂无历史快照", "No snapshots yet")}</div>
          ) : (
            items.map((snap, idx) => (
              <div key={`${snap.version}:${snap.savedAt}`}>
                {idx > 0 && <div className="m-bs-div m-bs-div-full" />}
                <div className="m-wb-snap-row">
                  <div className="m-wb-snap-meta">
                    <span className="m-wb-snap-ver">
                      v{snap.version}
                      {snap.reason ? ` · ${snap.reason}` : ""}
                    </span>
                    <span className="m-wb-snap-txt">{snap.preview || L("（空）", "(empty)")}</span>
                  </div>
                  <button
                    type="button"
                    className="btn subtle btn-sm"
                    disabled={saving}
                    onClick={() => onRestore(snap.version)}
                  >
                    <RotateCcw size={12} />
                    <span>{L("恢复", "Restore")}</span>
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </>
  );
}

export function MobileVersionedEditorCard({
  children,
  autoUpdateLabel,
  autoUpdate,
  onToggleAutoUpdate,
  historyTitle,
  L,
  loadHistory,
  onRestore,
  onCancel,
  onSave,
}: {
  children: ReactNode;
  autoUpdateLabel: string;
  autoUpdate: boolean;
  onToggleAutoUpdate: () => void;
  historyTitle: string;
  L: (zh: string, en: string) => string;
  loadHistory: () => Promise<MobileSnapshotItem[]>;
  onRestore: (version: number) => Promise<void>;
  onCancel: () => void;
  onSave: () => Promise<void>;
}) {
  const [saving, setSaving] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    if (saving) return;
    setSaving(true);
    try {
      await fn();
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="m-wb-pad">
      <div className="m-bs-group m-wb-card">
        {children}
        <MobileSwitchRow
          label={autoUpdateLabel}
          checked={autoUpdate}
          ariaLabel={autoUpdateLabel}
          onToggle={onToggleAutoUpdate}
        />
        <MobileSnapshotHistoryEditorFooter
          historyTitle={historyTitle}
          saving={saving}
          L={L}
          loadHistory={loadHistory}
          onRestore={(v) => void run(() => onRestore(v))}
          onCancel={onCancel}
          onSave={() => void run(onSave)}
        />
      </div>
    </div>
  );
}
