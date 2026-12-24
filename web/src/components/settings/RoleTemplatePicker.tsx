import { useEffect, useState } from "react";
import { hasTemplateTargetFields } from "../../lib/agentTemplates";
import { api, type AgentProfile, type RoleTemplate } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import "./AgentTemplates.css";

interface RoleTemplatePickerProps {
  currentProfile?: Partial<AgentProfile> | null;
  submitLabel: string;
  submitting?: boolean;
  onApply: (role: RoleTemplate) => Promise<void> | void;
  onCancel?: () => void;
  rolesOverride?: RoleTemplate[];
}

export function RoleTemplatePicker({
  currentProfile,
  submitLabel,
  submitting = false,
  onApply,
  onCancel,
  rolesOverride,
}: RoleTemplatePickerProps) {
  const { L } = useI18n();
  const [roles, setRoles] = useState<RoleTemplate[]>(rolesOverride ?? []);
  const [selectedId, setSelectedId] = useState<string>(rolesOverride?.[0]?.id ?? "");
  const [loading, setLoading] = useState(!rolesOverride);
  const [error, setError] = useState("");
  const [confirmReplace, setConfirmReplace] = useState(false);

  useEffect(() => {
    if (rolesOverride) {
      setRoles(rolesOverride);
      setSelectedId((prev) => (prev && rolesOverride.some((r) => r.id === prev) ? prev : rolesOverride[0]?.id ?? ""));
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    setError("");
    api
      .getAgentTemplates()
      .then((cat) => {
        if (!alive) return;
        setRoles(cat.roles);
        setSelectedId((prev) => (prev && cat.roles.some((r) => r.id === prev) ? prev : cat.roles[0]?.id ?? ""));
      })
      .catch((e) => {
        if (!alive) return;
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [rolesOverride]);

  const selected = roles.find((r) => r.id === selectedId) ?? roles[0] ?? null;
  const needsConfirm = hasTemplateTargetFields(currentProfile);
  const sameContent = Boolean(
    selected &&
      currentProfile &&
      (currentProfile.summary ?? "").trim() === selected.summary.trim() &&
      (currentProfile.strengths ?? "").trim() === selected.strengths.trim() &&
      (currentProfile.cautions ?? "").trim() === selected.cautions.trim(),
  );

  useEffect(() => {
    setConfirmReplace(false);
  }, [selectedId]);

  if (loading) {
    return <p className="tpl-note">{L("正在加载角色模板…", "Loading role templates…")}</p>;
  }
  if (error) {
    return <div className="tpl-error">{error}</div>;
  }
  if (!selected) {
    return <p className="tpl-note">{L("暂无可用角色模板", "No role templates available")}</p>;
  }

  return (
    <div className="tpl-picker">
      <div className="tpl-chip-row" role="radiogroup" aria-label={L("角色模板", "Role template")}>
        {roles.map((role) => (
          <button
            key={role.id}
            type="button"
            role="radio"
            aria-checked={selected.id === role.id}
            className={`tpl-chip${selected.id === role.id ? " is-active" : ""}`}
            onClick={() => setSelectedId(role.id)}
          >
            {role.shortLabel || role.label}
          </button>
        ))}
      </div>

      <div className="tpl-preview-card">
        <div className="tpl-preview-row">
          <span className="tpl-preview-key">{L("一句话定位", "Summary")}</span>
          <span className="tpl-preview-val">{selected.summary}</span>
        </div>
        <div className="tpl-preview-row">
          <span className="tpl-preview-key">{L("擅长", "Strengths")}</span>
          <span className="tpl-preview-val">{selected.strengths}</span>
        </div>
        <div className="tpl-preview-row">
          <span className="tpl-preview-key">{L("注意", "Cautions")}</span>
          <span className="tpl-preview-val">{selected.cautions}</span>
        </div>
      </div>

      <p className="tpl-note">
        {L(
          "仅更新以上三项，保留个性、共同记忆与自动更新设置。选择 PM 不会自动成为话题统筹。",
          "Only these three fields are updated. Personality, memories, and auto-update stay intact. Selecting PM does not grant topic leadership.",
        )}
      </p>

      {needsConfirm && !sameContent && (
        <div className="tpl-compare-box" role="region" aria-label={L("替换前对比", "Before and after comparison")}>
          <div className="tpl-compare-title">
            {L("当前画像非空，替换前请核对：", "Existing profile is non-empty. Review before replacing:")}
          </div>
          <div className="tpl-compare-grid">
            <div className="tpl-compare-col">
              <div className="tpl-compare-col-head">{L("当前内容", "Current")}</div>
              <div className="tpl-compare-line">{currentProfile?.summary?.trim() || "—"}</div>
              <div className="tpl-compare-line">{currentProfile?.strengths?.trim() || "—"}</div>
              <div className="tpl-compare-line">{currentProfile?.cautions?.trim() || "—"}</div>
            </div>
            <div className="tpl-compare-col">
              <div className="tpl-compare-col-head">{L(`替换为 · ${selected.label}`, `Replace with · ${selected.label}`)}</div>
              <div className="tpl-compare-line">{selected.summary}</div>
              <div className="tpl-compare-line">{selected.strengths}</div>
              <div className="tpl-compare-line">{selected.cautions}</div>
            </div>
          </div>
          <label className="tpl-confirm-check">
            <input
              type="checkbox"
              checked={confirmReplace}
              onChange={(e) => setConfirmReplace(e.target.checked)}
            />
            <span>{L("确认替换上述三项内容", "Confirm replacing these three fields")}</span>
          </label>
        </div>
      )}

      <div className="tpl-actions">
        {onCancel && (
          <button type="button" className="btn" onClick={onCancel} disabled={submitting}>
            {L("取消", "Cancel")}
          </button>
        )}
        <button
          type="button"
          className="btn primary"
          disabled={submitting || sameContent || (needsConfirm && !confirmReplace)}
          onClick={() => void onApply(selected)}
        >
          {submitting ? L("应用中…", "Applying…") : sameContent ? L("已是当前模板", "Already applied") : submitLabel}
        </button>
      </div>
    </div>
  );
}
