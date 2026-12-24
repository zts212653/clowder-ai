import { Terminal, X } from "lucide-react";
import { useMemo, useState } from "react";
import {
  api,
  ApiError,
  type LibraryMCPDisableResult,
  type LibraryMcpObservation,
  type LibraryMcpObservationSource,
  type LibraryTargetInfo,
  type LibraryViewData,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { DetectedAgentBadges } from "./DiscoveredMcpSection";
import type { LibraryNotice } from "./helpers";
import { canDisableObservationRow, sourceStateTags } from "./mcpSourceObservation";

interface PendingDisable {
  name: string;
  source: LibraryMcpObservationSource;
  error?: string;
  conflict?: boolean;
  notice?: string;
}

function sourceDisplayName(source: LibraryMcpObservationSource, targetById: Map<string, LibraryTargetInfo>): string {
  const ids = source.agents?.length ? source.agents : [source.agentId];
  return ids.map((id) => targetById.get(id)?.name ?? id).join(" · ");
}

function formatDisableError(
  err: unknown,
  L: (zh: string, en: string) => string,
): { message: string; conflict: boolean } {
  if (err instanceof ApiError) {
    if (err.code === "external_parse_incomplete") {
      return {
        conflict: false,
        message: L(
          "文件解析不完整，无法确认目标，未写入任何修改。",
          "Config file parse is incomplete; nothing was modified.",
        ),
      };
    }
    if (err.code === "external_conflict" || err.status === 409) {
      return {
        conflict: true,
        message: L(
          "409 · 外部配置已变化，指纹不匹配，未写入。请点击「重新扫描」获取最新指纹。",
          "409 · External config changed (fingerprint mismatch). Nothing was modified; click Rescan to refresh.",
        ),
      };
    }
    if (err.code === "external_backup_failed") {
      return {
        conflict: false,
        message: L(
          "备份阶段失败，已中止，未写入任何修改。",
          "Backup failed before any edit; aborted without modifying files.",
        ),
      };
    }
    if (err.code === "external_remove_failed") {
      const partial = err.data?.result as LibraryMCPDisableResult | undefined;
      const done = partial?.verifications?.length ?? 0;
      const backups = partial?.backupPaths?.length ?? 0;
      return {
        conflict: false,
        message: L(
          `移除阶段中断（已处理 ${done} 份文件，已落盘 ${backups} 份备份）：${err.message}`,
          `Removal stopped partway (${done} file(s) processed, ${backups} backup(s) saved): ${err.message}`,
        ),
      };
    }
    return { conflict: false, message: err.message };
  }
  return { conflict: false, message: err instanceof Error ? err.message : String(err) };
}

function DisableExternalModal({
  pending,
  sourceLabel,
  busy,
  submitting,
  rescanning,
  onClose,
  onRescan,
  onConfirm,
}: {
  pending: PendingDisable;
  sourceLabel: string;
  busy: boolean;
  submitting: boolean;
  rescanning: boolean;
  onClose: () => void;
  onRescan: () => Promise<void>;
  onConfirm: () => Promise<void>;
}) {
  const { L } = useI18n();
  const locked = submitting || rescanning;
  return (
    <div className="lib-modal-scrim" onClick={() => !locked && onClose()}>
      <div
        className="lib-modal"
        style={{ width: "min(460px, 100%)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="lib-modal-head">
          <span className="lib-modal-title">
            {L(`备份并接管停用 ${pending.name}`, `Back up & disable ${pending.name}`)}
          </span>
          <button type="button" className="lib-icon-btn" disabled={locked} onClick={onClose}>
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
                "• 会先完成全部目标文件备份再移除，不改动其他 MCP 服务、环境变量或凭据；猫咖库内停用状态保持不变。",
                "• Backs up all target files before removing any entry. Other MCP servers, env vars, and credentials are preserved; library disabled state stays unchanged.",
              )}
            </div>
            <div className="lib-mono" style={{ overflowWrap: "anywhere", wordBreak: "break-all" }}>
              {pending.source.configPaths.join("\n")}
            </div>
          </div>
          {pending.notice ? (
            <div className="lib-summary-box" role="status">{pending.notice}</div>
          ) : null}
          {pending.error ? (
            <div className="lib-summary-box" role="alert" style={{ color: "var(--danger, #c62828)" }}>
              {pending.error}
            </div>
          ) : null}
        </div>
        <div className="lib-modal-foot">
          <button type="button" className="btn ghost btn-sm" disabled={locked} onClick={onClose}>
            {L("取消", "Cancel")}
          </button>
          {pending.conflict ? (
            <button
              type="button"
              className="btn ghost btn-sm"
              disabled={locked || busy}
              onClick={() => void onRescan()}
            >
              {rescanning ? L("扫描中…", "Scanning…") : L("重新扫描", "Rescan")}
            </button>
          ) : null}
          <button
            type="button"
            className="btn danger-fill btn-sm"
            disabled={locked || busy || Boolean(pending.conflict)}
            onClick={() => void onConfirm()}
          >
            {submitting ? L("处理中…", "Working…") : L("确认备份并移除", "Confirm backup & remove")}
          </button>
        </div>
      </div>
    </div>
  );
}

function DisableableSourceRows({
  rowName,
  sources,
  targetById,
  disabled,
  onPick,
}: {
  rowName: string;
  sources: LibraryMcpObservationSource[];
  targetById: Map<string, LibraryTargetInfo>;
  disabled: boolean;
  onPick: (pending: PendingDisable) => void;
}) {
  const { L } = useI18n();
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8, width: "100%", minWidth: 0 }}>
      {sources.map((src) => {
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
              minWidth: 0,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, flex: "1 1 200px", minWidth: 0, flexWrap: "wrap" }}>
              <DetectedAgentBadges
                agentIds={src.agents?.length ? src.agents : [src.agentId]}
                targetById={targetById}
                labelSuffix={L("仍在外部配置", "Still configured externally")}
              />
              <span className="lib-sub" style={{ margin: 0 }}>{label}</span>
              <span
                className="lib-sub is-mono"
                style={{ margin: 0, minWidth: 0, overflowWrap: "anywhere", wordBreak: "break-all" }}
                title={src.configPaths.join("\n")}
              >
                {fileSummary}
              </span>
              {src.parseIncomplete ? (
                <span className="lib-tag is-warn">{L("解析不完整", "Parse incomplete")}</span>
              ) : null}
            </div>
            <button
              type="button"
              className="btn danger-ghost btn-sm"
              style={{ marginLeft: "auto", flexShrink: 0 }}
              disabled={disabled || Boolean(src.parseIncomplete)}
              onClick={() => onPick({ name: rowName, source: src })}
            >
              {L("备份并接管停用", "Back up & disable")}
            </button>
          </div>
        );
      })}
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
  const [rescanning, setRescanning] = useState(false);

  const targetById = useMemo(() => {
    const map = new Map<string, LibraryTargetInfo>();
    for (const t of targets) map.set(t.id, t);
    return map;
  }, [targets]);

  const rows = observations?.map((row) => ({ row, tags: sourceStateTags(row, L) }))
    .filter(({ tags }) => tags.length > 0);
  if (!rows?.length) return null;

  const canInteract = Boolean(setBusy && setNotice && applyView);

  async function handleRescan() {
    if (!pending || !setBusy || !setNotice || !applyView) return;
    setRescanning(true);
    setBusy(true);
    try {
      const view = await api.getLibrary();
      applyView(view);
      const nextObs = view.mcpObservations?.find((o) => o.name === pending.name);
      const nextSrc = nextObs?.sources?.find((s) => s.agentId === pending.source.agentId);
      if (!nextObs || !nextSrc || !nextSrc.configPaths?.length || !nextSrc.fingerprint) {
        setNotice({
          kind: "ok",
          text: L(
            `已重新扫描，${pending.name} 在该来源的外部配置已不存在。`,
            `Rescanned: ${pending.name} is no longer present in this external source.`,
          ),
        });
        setPending(null);
        return;
      }
      setPending({
        name: pending.name,
        source: nextSrc,
        conflict: nextSrc.parseIncomplete,
        notice: nextSrc.parseIncomplete
          ? L("已刷新，但文件解析仍不完整，暂无法移除。", "Refreshed, but config file parse is still incomplete.")
          : L("已刷新配置与最新指纹，请确认后再移除。", "Config and fingerprint refreshed. Review and confirm again."),
      });
    } catch (err) {
      setPending((prev) => (prev ? { ...prev, error: err instanceof Error ? err.message : String(err) } : null));
    } finally {
      setRescanning(false);
      setBusy(false);
    }
  }

  async function handleConfirm() {
    if (!pending || !setBusy || !setNotice || !applyView) return;
    setSubmitting(true);
    setBusy(true);
    setPending((prev) => (prev ? { ...prev, error: undefined, notice: undefined } : null));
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
      const formatted = formatDisableError(err, L);
      setPending((prev) => (prev ? { ...prev, error: formatted.message, conflict: formatted.conflict } : null));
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
            canInteract && canDisableObservationRow(row)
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
                <DisableableSourceRows
                  rowName={row.name}
                  sources={disableableSources}
                  targetById={targetById}
                  disabled={busy || submitting}
                  onPick={setPending}
                />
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
          rescanning={rescanning}
          onClose={() => setPending(null)}
          onRescan={handleRescan}
          onConfirm={handleConfirm}
        />
      ) : null}
    </>
  );
}
