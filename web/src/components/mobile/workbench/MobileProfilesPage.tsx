import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { api, type Agent } from "../../../lib/api";
import { AVATAR_SIZE, AgentAvatar } from "../../../ui/AgentAvatar";
import { MobileVersionedEditorCard } from "./MobileSnapshotHistoryPanel";

interface Props {
  agents: Agent[];
  L: (zh: string, en: string) => string;
  showToast: (msg: string) => void;
  onAgentUpdated: (agent: Agent) => void;
}

function ProfileEditor({
  agent,
  L,
  showToast,
  onSaved,
  onCancel,
}: {
  agent: Agent;
  L: (zh: string, en: string) => string;
  showToast: (msg: string) => void;
  onSaved: (updated: Agent) => void;
  onCancel: () => void;
}) {
  const p = agent.profile;
  const [summary, setSummary] = useState(p?.summary ?? "");
  const [strengths, setStrengths] = useState(p?.strengths ?? "");
  const [cautions, setCautions] = useState(p?.cautions ?? "");
  const [personality, setPersonality] = useState(p?.personality ?? "");
  const [autoUpdate, setAutoUpdate] = useState(p?.autoUpdate ?? true);

  const loadHistoryItems = async () => {
    try {
      const h = await api.getAgentProfileHistory(agent.id);
      return (h.history ?? []).map((snap) => ({
        version: snap.version, savedAt: snap.savedAt, reason: snap.reason,
        preview: snap.summary || snap.strengths,
      }));
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("加载历史快照失败", "Failed to load history"));
      return [];
    }
  };

  const handleSave = async () => {
    try {
      const updated = await api.updateAgentProfile(agent.id, {
        summary, strengths, cautions, personality, autoUpdate, expectedVersion: p?.version,
      });
      showToast(L(`已保存「${agent.displayName}」画像`, `Saved ${agent.displayName}'s profile`));
      onSaved(updated);
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("保存画像失败", "Save failed"));
    }
  };

  const handleRestore = async (snapshotVersion: number) => {
    try {
      const updated = await api.restoreAgentProfile(agent.id, {
        snapshotVersion, expectedVersion: p?.version ?? 0,
      });
      showToast(L(`已恢复到 v${snapshotVersion}`, `Restored v${snapshotVersion}`));
      onSaved(updated);
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("恢复失败", "Restore failed"));
    }
  };

  return (
    <MobileVersionedEditorCard
      autoUpdateLabel={L("允许主猫自动迭代该画像", "Allow auto profile evolution")}
      autoUpdate={autoUpdate} onToggleAutoUpdate={() => setAutoUpdate((v) => !v)}
      historyTitle={L("历史快照", "Snapshots")} L={L}
      loadHistory={loadHistoryItems} onRestore={handleRestore} onCancel={onCancel} onSave={handleSave}
    >
      <div className="m-wb-agent-hd">
        <AgentAvatar agent={agent} size={AVATAR_SIZE.control} showHarnessCorner />
        <div className="m-bs-row-main">
          <span className="m-bs-row-title">{agent.displayName}</span>
          <span className="m-bs-row-sub">
            {agent.adapter}
            {agent.model ? ` · ${agent.model}` : ""}
          </span>
        </div>
        <span className="m-wb-badge">v{p?.version ?? 1}</span>
      </div>

      <label className="m-form-field">
        <span className="m-form-label">{L("一句话分工", "Role summary")}</span>
        <input
          type="text"
          className="m-form-input"
          value={summary}
          onChange={(e) => setSummary(e.target.value)}
        />
      </label>

      <label className="m-form-field">
        <span className="m-form-label">{L("擅长", "Strengths")}</span>
        <textarea
          className="m-wb-textarea"
          rows={3}
          value={strengths}
          onChange={(e) => setStrengths(e.target.value)}
        />
      </label>

      <label className="m-form-field">
        <span className="m-form-label">{L("注意与红线", "Cautions")}</span>
        <textarea
          className="m-wb-textarea"
          rows={3}
          value={cautions}
          onChange={(e) => setCautions(e.target.value)}
        />
      </label>

      <label className="m-form-field">
        <span className="m-form-label">{L("性格与口吻", "Personality")}</span>
        <textarea
          className="m-wb-textarea"
          rows={2}
          value={personality}
          onChange={(e) => setPersonality(e.target.value)}
        />
      </label>
    </MobileVersionedEditorCard>
  );
}

export function MobileProfilesPage({ agents, L, showToast, onAgentUpdated }: Props) {
  const [editing, setEditing] = useState<Agent | null>(null);

  if (editing) {
    return (
      <ProfileEditor
        agent={editing}
        L={L}
        showToast={showToast}
        onCancel={() => setEditing(null)}
        onSaved={(updated) => {
          onAgentUpdated(updated);
          setEditing(null);
        }}
      />
    );
  }

  return (
    <div className="m-wb-pad">
      <div className="m-bs-sec">
        <span>{L("团队成员与协作画像", "Members & profiles")}</span>
        <span>{agents.length}</span>
      </div>
      <div className="m-bs-group">
        {agents.map((ag, idx) => (
          <div key={ag.id}>
            {idx > 0 && <div className="m-bs-div" />}
            <button type="button" className="m-bs-row" onClick={() => setEditing(ag)}>
              <AgentAvatar agent={ag} size={AVATAR_SIZE.control} showHarnessCorner />
              <span className="m-bs-row-main">
                <span className="m-bs-row-title">{ag.displayName}</span>
                <span className="m-bs-row-sub">
                  {ag.profile?.summary ||
                    ag.profile?.strengths ||
                    `${ag.adapter}${ag.model ? ` · ${ag.model}` : ""}`}
                </span>
              </span>
              <ChevronRight size={15} className="m-wb-chev" />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
