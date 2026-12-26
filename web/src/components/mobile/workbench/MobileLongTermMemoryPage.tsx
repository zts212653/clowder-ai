import { Check, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api, type MemoryItem, type MemoryKind, type MemoryStatus } from "../../../lib/api";
import { SearchField } from "../../../ui/SearchField";

interface Props {
  L: (zh: string, en: string) => string;
  showToast: (msg: string) => void;
}

export function MobileLongTermMemoryPage({ L, showToast }: Props) {
  const [status, setStatus] = useState<MemoryStatus | null>(null);
  const [items, setItems] = useState<MemoryItem[]>([]);
  const [q, setQ] = useState("");
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [newText, setNewText] = useState("");
  const [newKind, setNewKind] = useState<MemoryKind>("fact");
  const [saving, setSaving] = useState(false);

  const load = useCallback(
    async (query: string) => {
      setLoading(true);
      try {
        const [st, list] = await Promise.all([
          api.getMemoryStatus(),
          api.listMemoryItems(query),
        ]);
        setStatus(st);
        setItems(list.items ?? []);
      } catch (e) {
        showToast(e instanceof Error ? e.message : L("加载长期记忆失败", "Failed to load memory"));
      } finally {
        setLoading(false);
      }
    },
    [L, showToast],
  );

  useEffect(() => {
    const timer = window.setTimeout(() => void load(q), q ? 200 : 0);
    return () => window.clearTimeout(timer);
  }, [q, load]);

  const handleToggleEnabled = async () => {
    if (!status) return;
    try {
      const next = await api.updateMemoryConfig({
        ...status.config,
        enabled: !status.config.enabled,
      });
      setStatus(next);
      showToast(next.config.enabled ? L("已开启长期记忆", "Memory enabled") : L("已关闭长期记忆", "Memory disabled"));
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("更新失败", "Update failed"));
    }
  };

  const handleCreate = async () => {
    if (!newText.trim() || saving) return;
    setSaving(true);
    try {
      await api.createMemoryItem({
        text: newText.trim(),
        kind: newKind,
        scope: "global",
        projectId: "",
        agentId: "",
      });
      setNewText("");
      setAdding(false);
      showToast(L("已保存记忆条目", "Memory saved"));
      await load(q);
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("保存失败", "Save failed"));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await api.deleteMemoryItem(id);
      setItems((prev) => prev.filter((x) => x.id !== id));
      showToast(L("已删除条目", "Deleted"));
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("删除失败", "Delete failed"));
    }
  };

  return (
    <div className="m-wb-pad">
      {status && (
        <div className="m-bs-group m-wb-card">
          <div className="m-wb-toggle-row">
            <div>
              <div className="m-wb-card-title">{L("长期记忆服务", "Long-term memory")}</div>
              <div className="m-wb-sub">
                {L(`共 ${items.length} 条记录`, `${items.length} items`)}
              </div>
            </div>
            <button
              type="button"
              className={`m-wb-switch${status.config.enabled ? " is-on" : ""}`}
              onClick={() => void handleToggleEnabled()}
              aria-label={L("开关长期记忆", "Toggle memory")}
            />
          </div>
        </div>
      )}

      <div className="m-wb-toolbar">
        <SearchField
          value={q}
          onChange={setQ}
          variant="card"
          size="md"
          fullWidth
          placeholder={L("搜索长期记忆…", "Search memory…")}
          ariaLabel={L("搜索长期记忆", "Search memory")}
        />
        <button type="button" className="btn primary btn-sm" onClick={() => setAdding((v) => !v)}>
          <Plus size={13} />
          <span>{L("记录", "Add")}</span>
        </button>
      </div>

      {adding && (
        <div className="m-bs-group m-wb-card">
          <div className="m-filter-pills no-scrollbar">
            {(["fact", "preference", "decision", "source"] as MemoryKind[]).map((k) => (
              <button
                key={k}
                type="button"
                className={`m-filter-pill${newKind === k ? " is-active" : ""}`}
                onClick={() => setNewKind(k)}
              >
                {k}
              </button>
            ))}
          </div>
          <textarea
            className="m-wb-textarea"
            rows={3}
            value={newText}
            onChange={(e) => setNewText(e.target.value)}
            placeholder={L("写下值得长期记住的事实或偏好…", "Write a fact or preference…")}
          />
          <div className="m-wb-actions-r">
            <button type="button" className="btn subtle btn-sm" onClick={() => setAdding(false)}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn primary btn-sm"
              disabled={saving || !newText.trim()}
              onClick={() => void handleCreate()}
            >
              <Check size={13} />
              <span>{L("保存", "Save")}</span>
            </button>
          </div>
        </div>
      )}

      {loading && items.length === 0 ? (
        <div className="m-bs-empty">{L("加载中…", "Loading…")}</div>
      ) : items.length === 0 ? (
        <div className="m-bs-empty">{L("暂无长期记忆条目", "No memory items")}</div>
      ) : (
        <div className="m-bs-group">
          {items.map((item, idx) => (
            <div key={item.id}>
              {idx > 0 && <div className="m-bs-div m-bs-div-full" />}
              <div className="m-wb-mem-row">
                <div className="m-bs-row-main">
                  <span className="m-wb-mem-text">{item.text}</span>
                  <span className="m-bs-row-sub">
                    {item.kind} · {item.scope}
                  </span>
                </div>
                <button
                  type="button"
                  className="m-hdr-icon-btn"
                  onClick={() => void handleDelete(item.id)}
                  aria-label={L("删除", "Delete")}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
