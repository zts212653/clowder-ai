import { Terminal, X } from "lucide-react";
import { useMemo, useState } from "react";
import {
  api,
  type LibraryMcpObservation,
  type LibraryMcpObservationSource,
  type LibraryTargetInfo,
  type LibraryViewData,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { DetectedAgentBadges } from "./DiscoveredMcpSection";
import type { LibraryNotice } from "./helpers";
import { sourceStateTags } from "./mcpSourceObservation";

interface PendingDisable {
  name: string;
  source: LibraryMcpObservationSource;
  error?: string;
}

function sourceDisplayName(source: LibraryMcpObservationSource, targetById: Map<string, LibraryTargetInfo>): string {
  const ids = source.agents?.length ? source.agents : [source.agentId];
  return ids.map((id) => targetById.get(id)?.name ?? id).join(" · ");
}

function formatDisableError(err: unknown, L: (zh: string, en: string) => string): string {
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();
  if (lower.includes("parse incomplete")) {
    return L(
      "文件解析不完整，无法确认目标，未写入任何修改。",
      "Config file parse is incomplete; nothing was modified.",
    );
  }
  if (lower.includes("back up") || lower.includes("backup")) {
    return L(
      "指纹复核通过，但备份失败，已中止，未写入任何修改。",
      "Fingerprint matched, but backup failed; aborted without modifying files.",
    );
  }
  if (lower.includes("changed") || lower.includes("409")) {
    return L(
      "409 · 外部配置已变化，指纹不匹配，未写入。请刷新后重试。",
      "409 · External config changed (fingerprint mismatch). Nothing was modified; refresh and retry.",
    );
  }
  return raw;
}

function DisableExternalModal({
  pending,
  sourceLabel,
  busy,
  submitting,
  onClose,
  onConfirm,
}: {
  pending: PendingDisable;
  sourceLabel: string;
  busy: boolean;
  submitting: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const { L } = useI18n();
  return (
    <div className="lib-modal-scrim" onClick={() => !submitting && onClose()}>
      <div
        className="lib-modal"
        style={{ width: "min(460px, 100%)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="lib-modal-head">
          <span className="lib-modal-title">
            {L(`备份并接管停用 ${pending.name}`, `Back up & disable ${pending.name}`)}
          </span>
          <button
            type="button"
            className="lib-icon-btn"
            disabled={submitting}
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>
        <div className="lib-modal-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="lib-summary-box">
            <div>
              {L(
                `• 仅从 ${sourceLabel} 移除 ${pending.name}，会影响使用这份配置的其他软件。`,
                `• Only removes ${pending.name} from ${sourceLabel}. Other software sharing this config will be affected.`,
              )}
            </div>
            <div>
              {L(
                "• 操作前会先复核文件指纹并保留备份，不改动其他 MCP 服务、环境变量或凭据；猫咖库内停用状态保持不变。",
                "• Verifies file fingerprint and saves a backup first. Other MCP servers, env vars, and credentials are preserved; library disabled state stays unchanged.",
              )}
            </div>
            <div className="lib-mono" style={{ wordBreak: "break-all" }}>
              {pending.source.configPaths.join("\n")}
            </div>
          </div>
          {pending.error ? (
            <div className="lib-summary-box" role="alert" style={{ color: "var(--danger, #c62828)" }}>
              {pending.error}
            </div>
          ) : null}
        </div>
        <div className="lib-modal-foot">
          <button
            type="button"
            className="btn ghost btn-sm"
            disabled={submitting}
            onClick={onClose}
          >
            {L("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="btn danger-fill btn-sm"
            disabled={submitting || busy}
            onClick={() => void onConfirm()}
          >
            {submitting ? L("处理中…", "Working…") : L("确认备份并移除", "Confirm backup & remove")}
          </button>
        </div>
      </div>
    </div>
  );
}

export function McpObservationPanel({
  observations,
  targets = [],
  busy = false,
  setBusy,
  setNotice,
  applyView,
}: {
  observations?: LibraryMcpObservation[];
  targets?: LibraryTargetInfo[];
  busy?: boolean;
  setBusy?: (v: boolean) => void;
  setNotice?: (n: LibraryNotice | null) => void;
  applyView?: (v: LibraryViewData, resetDrafts?: boolean) => void;
}) {
  const { L } = useI18n();
  const [pending, setPending] = useState<PendingDisable | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const targetById = useMemo(() => {
    const map = new Map<string, LibraryTargetInfo>();
    for (const t of targets) map.set(t.id, t);
    return map;
  }, [targets]);

  const rows = observations?.map((row) => ({ row, tags: sourceStateTags(row, L) }))
    .filter(({ tags }) => tags.length > 0);
  if (!rows?.length) return null;

  const canInteract = Boolean(setBusy && setNotice && applyView);

  async function handleConfirm() {
    if (!pending || !setBusy || !setNotice || !applyView) return;
    setSubmitting(true);
    setBusy(true);
    setPending((prev) => (prev ? { ...prev, error: undefined } : null));
    try {
      const res = await api.disableExternalMCP(pending.name, pending.source.agentId, pending.source.fingerprint);
      applyView(res.view);
      const label = sourceDisplayName(pending.source, targetById);
      const verifiedGone = res.result.verifications?.every((v) => !v.observedAfter) ?? true;
      const backups = res.result.backupPaths ?? [];
      const backupText = backups.length > 0
        ? L(`；备份：${backups.join(", ")}`, `; backup: ${backups.join(", ")}`)
        : "";
      setNotice({
        kind: verifiedGone ? "ok" : "warn",
        text: verifiedGone
          ? L(
              `指纹复核通过 → 已备份 → 已接管并移除 ${pending.name}（${label}）→ 回读确认条目不存在${backupText}`,
              `Fingerprint matched → backed up → removed ${pending.name} from ${label} → verified absent${backupText}`,
            )
          : L(
              `已尝试移除 ${pending.name}（${label}），但回读仍检测到条目${backupText}`,
              `Tried to remove ${pending.name} from ${label}, but readback still found an entry${backupText}`,
            ),
      });
      setPending(null);
    } catch (err) {
      setPending((prev) => (prev ? { ...prev, error: formatDisableError(err, L) } : null));
    } finally {
      setSubmitting(false);
      setBusy(false);
    }
  }

  return (
    <>
      <div className="lib-group-head">
        <span className="lib-group-label">{L("需要关注的配置", "Configurations to check")}</span>
      </div>
      <div className="lib-card">
        {rows.map(({ row, tags }) => {
          const disableableSources =
            canInteract && row.inLibrary && row.disabled
              ? (row.sources ?? []).filter((src) => src.configPaths?.length > 0 && src.fingerprint)
              : [];
          return (
            <div className="lib-row is-stacked lib-mcp-row lib-set" key={row.name}>
              <div className="lib-row-main">
                <span className="lib-glyph"><Terminal size={14} /></span>
                <div className="lib-who">
                  <div className="lib-name-line">
                    <span className="lib-name is-mono-name" title={row.name}>{row.name}</span>
                    {tags.map(({ label, warn }) => (
                      <span key={label} className={warn ? "lib-tag is-warn" : "lib-tag"}>{label}</span>
                    ))}
                  </div>
                  {!disableableSources.length && row.agents?.length ? (
                    <div className="lib-sub is-mono" title={row.configPath}>{row.agents.join(" · ")}</div>
                  ) : null}
                </div>
              </div>
              {disableableSources.length > 0 ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
                  {disableableSources.map((src) => {
                    const label = sourceDisplayName(src, targetById);
                    const fileSummary = src.configPaths.length > 1
                      ? L(`${src.configPaths.length} 份配置文件`, `${src.configPaths.length} config files`)
                      : src.configPaths[0];
                    return (
                      <div
                        key={src.agentId}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 8,
                          flexWrap: "wrap",
                          justifyContent: "space-between",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flexWrap: "wrap" }}>
                          <DetectedAgentBadges
                            agentIds={src.agents?.length ? src.agents : [src.agentId]}
                            targetById={targetById}
                            labelSuffix={L("仍在外部配置", "Still configured externally")}
                          />
                          <span className="lib-sub" style={{ margin: 0 }}>{label}</span>
                          <span className="lib-sub is-mono" style={{ margin: 0 }} title={src.configPaths.join("\n")}>
                            {fileSummary}
                          </span>
                          {src.parseIncomplete ? (
                            <span className="lib-tag is-warn">{L("解析不完整", "Parse incomplete")}</span>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          className="btn danger-ghost btn-sm"
                          disabled={busy || submitting || Boolean(src.parseIncomplete)}
                          onClick={() => setPending({ name: row.name, source: src })}
                        >
                          {L("备份并接管停用", "Back up & disable")}
                        </button>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      {pending ? (
        <DisableExternalModal
          pending={pending}
          sourceLabel={sourceDisplayName(pending.source, targetById)}
          busy={busy}
          submitting={submitting}
          onClose={() => setPending(null)}
          onConfirm={handleConfirm}
        />
      ) : null}
    </>
  );
}
