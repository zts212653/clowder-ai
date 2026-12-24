import { useEffect, useState } from "react";
import { api, type TelemetryPayload, type TelemetryStatus } from "../../lib/api";
import { useI18n } from "../../lib/i18n";

function formatTelemetryHint(
  status: TelemetryStatus | null,
  error: string,
  L: (zh: string, en: string) => string,
): string {
  if (error) return error;
  if (!status) {
    return L(
      "每天最多一次，仅上报随机匿名 ID、版本、系统、已启用 CLI 及会话/Token 汇总数字",
      "At most once every 24h: random anonymous ID, version, OS, enabled CLIs, and aggregated topic/token totals",
    );
  }
  if (status.envDisabled) {
    return L(
      `已由环境变量 ${status.envDisabledReason || "DO_NOT_TRACK"} 禁用`,
      `Disabled by environment variable ${status.envDisabledReason || "DO_NOT_TRACK"}`,
    );
  }
  if (status.policyDisabled) {
    return L(
      "已由当前宿主插件策略禁用（不向公网发送任何统计）",
      "Disabled by host plugin policy (no public telemetry sent)",
    );
  }
  return L(
    "每天最多一次，仅含随机匿名 ID、版本、系统、已启用 CLI 及会话/Token 汇总，不含对话、路径或个人数据",
    "At most once per 24h: random ID, version, OS, enabled CLIs, and session/token totals — never prompts, paths, or personal data",
  );
}

export function TelemetryRow() {
  const { L } = useI18n();
  const [status, setStatus] = useState<TelemetryStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [preview, setPreview] = useState<TelemetryPayload | null>(null);

  useEffect(() => {
    let active = true;
    void api.getTelemetry().then(
      (res) => {
        if (active) setStatus(res);
      },
      () => {
        /* Keep default fallback copy when offline. */
      },
    );
    return () => {
      active = false;
    };
  }, []);

  const enabled = status ? status.enabled && !status.envDisabled && !status.policyDisabled : true;
  const locked = Boolean(status?.envDisabled || status?.policyDisabled);

  const handleToggle = async (next: boolean) => {
    if (saving || locked || !status || next === status.enabled) return;
    setSaving(true);
    setError("");
    try {
      const updated = await api.setTelemetryEnabled(next);
      setStatus(updated);
    } catch {
      setError(L("保存失败，请重试", "Failed to save. Please try again."));
    } finally {
      setSaving(false);
    }
  };

  const handleTogglePreview = async () => {
    if (previewOpen) {
      setPreviewOpen(false);
      return;
    }
    setPreviewOpen(true);
    setPreviewLoading(true);
    setPreviewError("");
    try {
      const data = await api.getTelemetryPreview();
      setPreview(data);
    } catch {
      setPreviewError(L("读取预览失败", "Failed to load preview"));
    } finally {
      setPreviewLoading(false);
    }
  };

  return (
    <div className="general-inset-row telemetry-row">
      <div className="telemetry-row-top">
        <div className="general-row-copy">
          <div className="general-row-inline">
            <span className="general-row-title">{L("匿名用量统计", "Anonymous usage stats")}</span>
            <button
              type="button"
              className="general-reset-link"
              onClick={() => void handleTogglePreview()}
            >
              {previewOpen ? L("收起样本", "Hide sample") : L("查看发送内容", "Inspect payload")}
            </button>
          </div>
          <span className="general-row-hint telemetry-row-hint" aria-live="polite">
            {formatTelemetryHint(status, error, L)}
          </span>
        </div>
        <div className="general-row-ctrl">
          <div className="seg" role="group" aria-label={L("匿名用量统计", "Anonymous usage stats")}>
            {[true, false].map((val) => (
              <button
                key={String(val)}
                type="button"
                className={`seg-btn${enabled === val ? " is-active" : ""}`}
                aria-pressed={enabled === val}
                disabled={saving || locked || !status}
                onClick={() => void handleToggle(val)}
              >
                <span>{val ? L("开启", "On") : L("关闭", "Off")}</span>
              </button>
            ))}
          </div>
        </div>
      </div>

      {previewOpen ? (
        <div className="telemetry-preview-box">
          {previewLoading ? (
            <span className="general-row-hint">{L("正在生成当前样本…", "Building payload sample…")}</span>
          ) : previewError ? (
            <span className="general-profile-err">{previewError}</span>
          ) : preview ? (
            <pre className="telemetry-preview-pre">{JSON.stringify(preview, null, 2)}</pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
