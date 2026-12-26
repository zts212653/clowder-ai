import { Lock, RefreshCw, Sparkles, Unlock } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  api,
  type CompanionMemory,
  type CompanionOpenLoop,
  type CompanionSnapshot,
} from "../../../lib/api";
import {
  MobileSwitchRow,
  MobileVersionedEditorCard,
} from "./MobileSnapshotHistoryPanel";

interface Props {
  L: (zh: string, en: string) => string;
  showToast: (msg: string) => void;
}

function MemoryEditor({
  memory,
  L,
  showToast,
  onSaved,
  onCancel,
}: {
  memory: CompanionMemory;
  L: (zh: string, en: string) => string;
  showToast: (msg: string) => void;
  onSaved: (updated: CompanionMemory) => void;
  onCancel: () => void;
}) {
  const [content, setContent] = useState(memory.content);
  const [pinned, setPinned] = useState(Boolean(memory.pinned));
  const [autoUpdate, setAutoUpdate] = useState(memory.autoUpdate);

  const loadHistoryItems = async () => {
    try {
      const h = await api.getCompanionMemoryHistory(memory.id);
      return (h.history ?? []).map((snap) => ({
        version: snap.version, savedAt: snap.savedAt, reason: snap.reason, preview: snap.content,
      }));
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("加载历史版本失败", "Failed to load history"));
      return [];
    }
  };

  const handleSave = async () => {
    try {
      const updated = await api.updateCompanionMemory(memory.id, {
        content, pinned, autoUpdate, expectedVersion: memory.version,
      });
      showToast(L(`已保存 v${updated.version ?? ""}`, `Saved v${updated.version ?? ""}`));
      onSaved(updated);
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("保存失败", "Save failed"));
    }
  };

  const handleRestore = async (snapshotVersion: number) => {
    try {
      const updated = await api.restoreCompanionMemory(memory.id, {
        snapshotVersion, expectedVersion: memory.version ?? 0,
      });
      setContent(updated.content);
      showToast(L(`已恢复到 v${snapshotVersion}`, `Restored v${snapshotVersion}`));
      onSaved(updated);
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("恢复失败", "Restore failed"));
    }
  };

  return (
    <MobileVersionedEditorCard
      autoUpdateLabel={L("允许后台自动整理更新", "Allow auto-organize updates")}
      autoUpdate={autoUpdate} onToggleAutoUpdate={() => setAutoUpdate((v) => !v)}
      historyTitle={L("历史快照（最多保留 10 版）", "Snapshots")} L={L}
      loadHistory={loadHistoryItems} onRestore={handleRestore} onCancel={onCancel} onSave={handleSave}
    >
      <div className="m-wb-card-hd">
        <span className="m-wb-card-title">{memory.title}</span>
        <span className="m-wb-badge">
          v{memory.version ?? 1} · {content.length}/{memory.maxChars}
        </span>
      </div>

      <textarea
        className="m-wb-textarea"
        rows={7}
        value={content}
        onChange={(e) => setContent(e.target.value)}
        placeholder={L("输入活记忆内容…", "Edit living memory…")}
      />

      <MobileSwitchRow
        label={L("锁定（禁止 Agent 自动改写）", "Lock (block agent auto-edits)")}
        checked={pinned}
        ariaLabel={L("切换锁定", "Toggle lock")}
        onToggle={() => setPinned((v) => !v)}
      />
    </MobileVersionedEditorCard>
  );
}

export function MobileCompanionMemoryPage({ L, showToast }: Props) {
  const [snap, setSnap] = useState<CompanionSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<CompanionMemory | null>(null);
  const [organizing, setOrganizing] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setSnap(await api.getCompanion());
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("加载活记忆失败", "Failed to load companion"));
    } finally {
      setLoading(false);
    }
  }, [L, showToast]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleToggleAutoOrganize = async () => {
    if (!snap) return;
    try {
      const next = await api.updateCompanionConfig({ autoOrganize: !snap.config.autoOrganize });
      setSnap(next);
      showToast(
        next.config.autoOrganize
          ? L("已开启自动整理活记忆", "Auto-organize enabled")
          : L("已暂停自动整理活记忆", "Auto-organize paused"),
      );
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("更新失败", "Update failed"));
    }
  };

  const handleOrganizeNow = async () => {
    if (organizing) return;
    setOrganizing(true);
    try {
      await api.organizeCompanion(true);
      showToast(L("已触发后台整理", "Background organize started"));
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("触发整理失败", "Organize failed"));
    } finally {
      setOrganizing(false);
    }
  };

  const handleToggleLoop = async (loop: CompanionOpenLoop) => {
    try {
      const nextStatus = loop.status === "done" ? "pending" : "done";
      const updated = await api.updateCompanionLoop(loop.id, { status: nextStatus });
      setSnap((prev) =>
        prev
          ? { ...prev, loops: prev.loops.map((it) => (it.id === loop.id ? updated : it)) }
          : prev,
      );
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("更新挂念失败", "Failed to update loop"));
    }
  };

  if (editing) {
    return (
      <MemoryEditor
        memory={editing}
        L={L}
        showToast={showToast}
        onCancel={() => setEditing(null)}
        onSaved={(updated) => {
          setSnap((prev) =>
            prev
              ? { ...prev, memories: prev.memories.map((m) => (m.id === updated.id ? updated : m)) }
              : prev,
          );
          setEditing(null);
        }}
      />
    );
  }

  if (loading && !snap) {
    return <div className="m-bs-empty">{L("加载主猫活记忆中…", "Loading living memories…")}</div>;
  }
  if (!snap) {
    return (
      <div className="m-bs-empty">
        <button type="button" className="btn subtle btn-sm" onClick={() => void load()}>
          <RefreshCw size={13} />
          <span>{L("重新加载", "Reload")}</span>
        </button>
      </div>
    );
  }

  return (
    <div className="m-wb-pad">
      <div className="m-bs-group m-wb-card">
        <MobileSwitchRow
          label={L("自动整理活记忆", "Auto-organize memories")}
          sub={L(`每 ${snap.config.intervalHours} 小时静默整理`, `Every ${snap.config.intervalHours}h`)}
          checked={snap.config.autoOrganize}
          ariaLabel={L("切换自动整理", "Toggle auto-organize")}
          onToggle={() => void handleToggleAutoOrganize()}
        />
        <div className="m-wb-actions">
          <span className="m-wb-sub">{L("永久删除记忆保持仅本机操作", "Permanent delete stays local-only")}</span>
          <button
            type="button"
            className="btn subtle btn-sm"
            disabled={organizing}
            onClick={() => void handleOrganizeNow()}
          >
            <Sparkles size={13} />
            <span>{organizing ? L("整理中…", "Running…") : L("立即整理", "Organize now")}</span>
          </button>
        </div>
      </div>

      <div className="m-bs-sec">
        <span>{L("活记忆条目（点按编辑或恢复历史）", "Living memories")}</span>
        <span>{snap.memories.length}</span>
      </div>
      <div className="m-bs-group">
        {snap.memories.map((mem, idx) => (
          <div key={mem.id}>
            {idx > 0 && <div className="m-bs-div m-bs-div-full" />}
            <button type="button" className="m-bs-row" onClick={() => setEditing(mem)}>
              <span className="m-bs-row-main">
                <span className="m-bs-row-title-line">
                  <span className="m-bs-row-title">{mem.title}</span>
                  {mem.pinned ? <Lock size={12} className="m-wb-lock-ico" /> : <Unlock size={12} className="m-wb-unlock-ico" />}
                </span>
                <span className="m-bs-row-sub">
                  {mem.content || L("（暂无内容，点击编辑）", "(Empty — tap to edit)")}
                </span>
              </span>
              <span className="m-wb-badge">v{mem.version ?? 1}</span>
            </button>
          </div>
        ))}
      </div>

      {snap.loops.length > 0 && (
        <>
          <div className="m-bs-sec">
            <span>{L("主猫挂念", "Open loops")}</span>
            <span>{snap.loops.length}</span>
          </div>
          <div className="m-bs-group">
            {snap.loops.map((loop, idx) => (
              <div key={loop.id}>
                {idx > 0 && <div className="m-bs-div m-bs-div-full" />}
                <button
                  type="button"
                  className="m-bs-row"
                  onClick={() => void handleToggleLoop(loop)}
                >
                  <span className="m-bs-row-main">
                    <span className={`m-bs-row-title${loop.status === "done" ? " is-done-line" : ""}`}>
                      {loop.title}
                    </span>
                    <span className="m-bs-row-sub">
                      {loop.whenLabel ? `${loop.whenLabel} · ` : ""}
                      {loop.desc}
                    </span>
                  </span>
                  <span className={`m-wb-badge${loop.status === "done" ? "" : " is-accent"}`}>
                    {loop.status === "done" ? L("已完成", "Done") : L("进行中", "Pending")}
                  </span>
                </button>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
