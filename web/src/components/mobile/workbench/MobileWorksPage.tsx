import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type Agent, type Work } from "../../../lib/api";
import { registerHarmonyBack } from "../../../lib/harmonyBridge";
import { SearchField } from "../../../ui/SearchField";
import { WorkPreviewSurface } from "../../WorkPreviewSurface";

interface Props {
  agents: Agent[];
  hostId?: string;
  L: (zh: string, en: string) => string;
  showToast: (msg: string) => void;
  onSelectTopic: (topicId: string) => void;
}

export function MobileWorksPage({ agents, hostId, L, showToast, onSelectTopic }: Props) {
  const [works, setWorks] = useState<Work[]>([]);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState<Work | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listWorks({ limit: 80 });
      setWorks(res.works ?? []);
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("加载作品库失败", "Failed to load works"));
    } finally {
      setLoading(false);
    }
  }, [L, showToast]);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const trimmed = q.trim().toLowerCase();
    if (!trimmed) return works;
    return works.filter(
      (w) =>
        w.title.toLowerCase().includes(trimmed) ||
        (w.slug ?? "").toLowerCase().includes(trimmed) ||
        w.kind.toLowerCase().includes(trimmed),
    );
  }, [works, q]);

  useEffect(() => {
    if (selected) return registerHarmonyBack(() => { setSelected(null); return true; });
  }, [selected]);

  if (selected) {
    return (
      <div className="m-wb-work-wrap">
        <WorkPreviewSurface
          workId={selected.id}
          initialWork={selected}
          agents={agents}
          hostId={hostId}
          embedded
          onBack={() => setSelected(null)}
          onJumpToTopic={(tid) => onSelectTopic(tid)}
        />
      </div>
    );
  }

  return (
    <div className="m-wb-pad">
      <SearchField
        value={q}
        onChange={setQ}
        variant="card"
        size="lg"
        fullWidth
        placeholder={L("搜索作品标题或类型…", "Search works…")}
        ariaLabel={L("搜索作品", "Search works")}
      />

      {loading && works.length === 0 ? (
        <div className="m-bs-empty">{L("加载作品库中…", "Loading works…")}</div>
      ) : filtered.length === 0 ? (
        <div className="m-bs-empty">{L("暂无作品", "No works yet")}</div>
      ) : (
        <div className="m-bs-group">
          {filtered.map((w, idx) => (
            <div key={w.id}>
              {idx > 0 && <div className="m-bs-div m-bs-div-full" />}
              <button type="button" className="m-bs-row" onClick={() => setSelected(w)}>
                <span className="m-bs-row-main">
                  <span className="m-bs-row-title-line">
                    <span className="m-bs-row-title">{w.title}</span>
                    <span className="m-wb-badge">v{w.latestVersion || 1}</span>
                  </span>
                  <span className="m-bs-row-sub">
                    {w.kind}
                    {w.topicTitle ? ` · ${w.topicTitle}` : w.slug ? ` · ${w.slug}` : ""}
                  </span>
                </span>
                <ChevronRight size={15} className="m-wb-chev" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
