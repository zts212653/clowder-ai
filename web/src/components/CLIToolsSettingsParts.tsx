import {
  AlertTriangle,
  ArrowUp,
  Check,
  Copy,
  Download,
  ExternalLink,
  RefreshCw,
  X,
} from "lucide-react";
import type { Agent, CLIUpdateSnapshot, CLIUpdateStatus, CLIWorkingTopicRef } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { openExternalLink } from "../lib/openRouter";
import { AVATAR_SIZE, AgentAvatar, HarnessGlyph } from "../ui/AgentAvatar";
import { ProgressFill, WorkingIndicator } from "../ui/WorkingIndicator";

function CLIBusyActionButton({
  c, isCancelling, onCancel,
}: {
  c: CLIUpdateStatus;
  isCancelling: boolean;
  onCancel: () => void;
}) {
  const { L } = useI18n();
  if (c.state === "verifying") {
    return (
      <button type="button" className="btn soft btn-sm" disabled>
        <WorkingIndicator tone="inherit" size={12} />
        <span>{L("校验中", "Verifying")}</span>
      </button>
    );
  }
  return (
    <button type="button" className="btn soft btn-sm" disabled={isCancelling} onClick={onCancel}>
      {isCancelling ? <WorkingIndicator tone="inherit" size={12} /> : <X size={12} />}
      <span>{isCancelling ? L("取消中…", "Canceling…") : L("取消", "Cancel")}</span>
    </button>
  );
}

export function CLIBatchSummaryBanners({
  actionError, batch, busyCLIs, updatable, anyBusy,
  showBatchRunning, showBatchResult, showBatchPrompt, onUpgradeAll,
}: {
  actionError: string;
  batch: CLIUpdateSnapshot["batch"];
  busyCLIs: CLIUpdateStatus[];
  updatable: CLIUpdateStatus[];
  anyBusy: boolean;
  showBatchRunning: boolean;
  showBatchResult: boolean;
  showBatchPrompt: boolean;
  onUpgradeAll: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      {actionError && (
        <div className="cli-summary-bar is-err" role="alert">
          <div className="cli-summary-line is-danger">
            <AlertTriangle size={13} />
            <span>{actionError}</span>
          </div>
        </div>
      )}

      {showBatchRunning && batch && (
        <div className="cli-summary-bar" role="status">
          <div className="cli-summary-copy">
            <div className="cli-summary-line is-blue">
              <WorkingIndicator tone="inherit" size={13} />
              <span>
                {busyCLIs.length > 1
                  ? L(
                      `正在并行升级 ${busyCLIs.map((c) => c.label).join("、")}（已完成 ${batch.done}/${Math.max(1, batch.total)}）`,
                      `Upgrading ${busyCLIs.map((c) => c.label).join(", ")} (${batch.done}/${Math.max(1, batch.total)} done)`,
                    )
                  : L(
                      `正在升级 ${busyCLIs[0]?.label || batch.currentLabel || "CLI"}（${Math.min(batch.done + 1, Math.max(1, batch.total))}/${Math.max(1, batch.total)}）`,
                      `Upgrading ${busyCLIs[0]?.label || batch.currentLabel || "CLI"} (${Math.min(batch.done + 1, Math.max(1, batch.total))}/${Math.max(1, batch.total)})`,
                    )}
              </span>
            </div>
            <div className="cli-progress-track">
              <div
                className="cli-progress-fill"
                style={{
                  width: `${Math.min(96, Math.max(12, Math.round(((batch.done + Math.max(1, busyCLIs.length) * 0.5) / Math.max(1, batch.total)) * 100)))}%`,
                }}
              />
            </div>
          </div>
        </div>
      )}

      {showBatchResult && batch && (
        <div className={`cli-summary-bar${batch.failed && batch.failed.length > 0 ? " is-err" : " is-done"}`} role="status">
          <div className={`cli-summary-line${batch.failed && batch.failed.length > 0 ? " is-danger" : " is-green"}`}>
            {batch.failed && batch.failed.length > 0 ? <AlertTriangle size={13} /> : <Check size={13} />}
            <span>
              {[
                batch.changed && batch.changed.length > 0 ? L(`已升级 ${batch.changed.join("、")}`, `Upgraded ${batch.changed.join(", ")}`) : "",
                batch.skipped && batch.skipped.length > 0 ? L(`跳过 ${batch.skipped.join("、")}`, `Skipped ${batch.skipped.join(", ")}`) : "",
                batch.failed && batch.failed.length > 0 ? L(`${batch.failed.length} 个失败`, `${batch.failed.length} failed`) : "",
              ].filter(Boolean).join(" · ")}
            </span>
          </div>
          {updatable.length >= 2 && (
            <button type="button" className="btn primary btn-sm" disabled={anyBusy} onClick={onUpgradeAll}>
              <ArrowUp size={12} />
              <span>{L(`升级剩余 (${updatable.length})`, `Upgrade remaining (${updatable.length})`)}</span>
            </button>
          )}
        </div>
      )}

      {showBatchPrompt && (
        <div className="cli-summary-bar" role="status">
          <div className="cli-summary-line is-blue">
            <ArrowUp size={13} />
            <span>
              {L(
                `${updatable.map((u) => u.label).join("、")} 有新版本`,
                `Updates available for ${updatable.map((u) => u.label).join(", ")}`,
              )}
            </span>
          </div>
          <button type="button" className="btn primary btn-sm" disabled={anyBusy} onClick={onUpgradeAll}>
            <ArrowUp size={12} />
            <span>{L(`全部升级 (${updatable.length})`, `Upgrade all (${updatable.length})`)}</span>
          </button>
        </div>
      )}
    </>
  );
}

function CLIInstalledRightControl({
  c, isBusy, isCancelling, hasTopPrimaryCTA, isWorking, onCancel, onUpgrade,
}: {
  c: CLIUpdateStatus;
  isBusy: boolean;
  isCancelling: boolean;
  hasTopPrimaryCTA: boolean;
  isWorking: boolean;
  onCancel: () => void;
  onUpgrade: () => void;
}) {
  const { L } = useI18n();
  if (isBusy) return <CLIBusyActionButton c={c} isCancelling={isCancelling} onCancel={onCancel} />;
  if (c.updateAvailable) {
    return (
      <button
        type="button"
        className={hasTopPrimaryCTA || isWorking ? "btn soft btn-sm" : "btn primary btn-sm"}
        title={c.command ? L(`执行 ${c.command}`, `Run ${c.command}`) : L(`升级 ${c.label}`, `Upgrade ${c.label}`)}
        onClick={onUpgrade}
      >
        <ArrowUp size={12} />
        <span>{L("升级", "Upgrade")}</span>
      </button>
    );
  }
  if (c.latest && c.version) {
    return (
      <span className="cli-status-ok">
        <Check size={12} />
        <span>{L("已最新", "Up to date")}</span>
      </span>
    );
  }
  if (c.command) {
    return (
      <button
        type="button" className="btn btn-sm"
        title={L(`无法确认是否有新版，点击将直接运行 ${c.command} 检查并升级`, `Can't tell whether an update is available. Click to run \`${c.command}\` directly.`)}
        onClick={onUpgrade}
      >
        <RefreshCw size={11} />
        <span>{L("检查并升级", "Check & upgrade")}</span>
      </button>
    );
  }
  return (
    <span className="cli-status-muted" title={L("未识别安装来源或无公开升级入口，请按原安装方式手动更新", "Install source not recognized or no public upgrade command. Update manually.")}>
      {L("需手动更新", "Manual update")}
    </span>
  );
}

export interface CLIInstalledRowProps {
  c: CLIUpdateStatus;
  idx: number;
  expanded: boolean;
  isFocused: boolean;
  focusRow: (row: HTMLDivElement | null) => void;
  rowAgents: Agent[];
  hasTopPrimaryCTA: boolean;
  isCancelling: boolean;
  copiedId: string | null;
  warnTopics: CLIWorkingTopicRef[] | null;
  onToggleExpand: () => void;
  onCancel: () => void;
  onUpgrade: (force: boolean) => void;
  onDismissWarn: () => void;
  onCopy: (id: string, text: string) => void;
}

function CLIInstalledRowExtras({
  c, expanded, pathDisplay, copiedId, warnTopics, onUpgrade, onDismissWarn, onCopy,
}: {
  c: CLIUpdateStatus;
  expanded: boolean;
  pathDisplay: string;
  copiedId: string | null;
  warnTopics: CLIWorkingTopicRef[] | null;
  onUpgrade: (force: boolean) => void;
  onDismissWarn: () => void;
  onCopy: (id: string, text: string) => void;
}) {
  const { L } = useI18n();
  return (
    <>
      {warnTopics && (
        <div className="cli-warn-strip" role="alert">
          <span className="cli-warn-text">
            <AlertTriangle size={12} />
            <span>
              {L(
                `${warnTopics.map((t) => `「${t.title}」`).join("、")} 正在使用 ${c.label}，建议空闲后再升级`,
                `${warnTopics.map((t) => `“${t.title}”`).join(", ")} currently using ${c.label}. Recommended to upgrade when idle.`,
              )}
            </span>
          </span>
          <span className="cli-warn-actions">
            <button type="button" className="btn btn-sm" onClick={onDismissWarn}>{L("稍后", "Later")}</button>
            <button type="button" className="btn primary btn-sm" onClick={() => onUpgrade(true)}>{L("仍要升级", "Upgrade anyway")}</button>
          </span>
        </div>
      )}

      {c.state === "error" && c.error && (
        <div className="cli-err-strip" role="alert">
          <div className="cli-err-head">
            <span className="cli-err-title"><AlertTriangle size={12} /><span>{c.error}</span></span>
            <span className="cli-warn-actions">
              {c.command && (
                <button type="button" className="btn btn-sm" onClick={() => onCopy(c.id, c.command || "")}>
                  <Copy size={11} /><span>{copiedId === c.id ? L("已复制", "Copied") : L("复制命令", "Copy command")}</span>
                </button>
              )}
              <button type="button" className="btn primary btn-sm" onClick={() => onUpgrade(false)}>{L("重试", "Retry")}</button>
            </span>
          </div>
          {c.errorOutput && <pre className="cli-err-log">{c.errorOutput}</pre>}
        </div>
      )}

      {expanded && (
        <div className="cli-detail">
          {pathDisplay && (
            <div className="cli-detail-row">
              <span className="cli-detail-lbl">{L("路径", "Path")}</span>
              <span className="cli-detail-val" title={pathDisplay}>{pathDisplay}</span>
            </div>
          )}
          <div className="cli-detail-row">
            <span className="cli-detail-lbl">{L("命令", "Command")}</span>
            <span className="cli-detail-val" title={c.command || L("未识别安装来源，请按原方式手动更新", "Install source unrecognized — update manually")}>
              {c.command || L("未识别安装来源，请按原方式手动更新", "Install source unrecognized — update manually")}
            </span>
            {c.command && (
              <button type="button" className="btn ghost btn-sm" onClick={() => onCopy(c.id, c.command || "")}>
                <Copy size={11} /><span>{copiedId === c.id ? L("已复制", "Copied") : L("复制", "Copy")}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}

export function CLIInstalledRow({
  c, idx, expanded, isFocused, focusRow, rowAgents, hasTopPrimaryCTA,
  isCancelling, copiedId, warnTopics,
  onToggleExpand, onCancel, onUpgrade, onDismissWarn, onCopy,
}: CLIInstalledRowProps) {
  const { L } = useI18n();
  const isBusy = c.state === "updating" || c.state === "verifying";
  const isWorking = Boolean(c.workingTopics && c.workingTopics.length > 0);
  const pathDisplay = c.realPath && c.realPath !== c.path ? `${c.path} → ${c.realPath}` : c.path || "";

  return (
    <div className="cli-row-wrap" ref={isFocused ? focusRow : undefined} tabIndex={isFocused ? -1 : undefined}>
      {idx > 0 && <div className="cli-inset-div" />}
      <div
        className="cli-row is-clickable" role="button" tabIndex={0} aria-expanded={expanded}
        onClick={onToggleExpand}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onToggleExpand(); } }}
      >
        <span className="cli-icon-box"><HarnessGlyph adapter={c.id} size={16} /></span>
        <div className="cli-main">
          <div className="cli-name-line">
            <span className="cli-name">{c.label}</span>
            {c.via && c.via !== "unknown" && c.viaLabel && <span className="cli-via">{c.viaLabel}</span>}
            {rowAgents.length > 0 && (
              <span className="cli-ava-stack">
                {rowAgents.map((ag) => (
                  <span
                    key={ag.id} className="cli-ava-item"
                    title={isWorking ? L(`${ag.displayName || ag.name}（${c.workingTopics?.length} 个话题干活中）`, `${ag.displayName || ag.name} (${c.workingTopics?.length} active topic(s))`) : ag.displayName || ag.name}
                  >
                    <AgentAvatar agent={ag} size={AVATAR_SIZE.compact} />
                    {isWorking && <span className="cli-ava-work-dot" aria-hidden="true" />}
                  </span>
                ))}
              </span>
            )}
          </div>
          <div className="cli-ver-line">
            <span>{c.version || L("未知版本", "Unknown version")}</span>
            {c.updateAvailable && c.latest && (
              <>
                <span className="cli-ver-arrow">→</span>
                <span className="cli-ver-new">{c.latest}</span>
              </>
            )}
            {isBusy && c.step && <span className="cli-ver-step">· {c.step}</span>}
          </div>
        </div>
        <div className="cli-right" onClick={(e) => e.stopPropagation()}>
          <CLIInstalledRightControl
            c={c} isBusy={isBusy} isCancelling={isCancelling}
            hasTopPrimaryCTA={hasTopPrimaryCTA} isWorking={isWorking}
            onCancel={onCancel} onUpgrade={() => onUpgrade(false)}
          />
        </div>
      </div>

      <CLIInstalledRowExtras
        c={c} expanded={expanded} pathDisplay={pathDisplay} copiedId={copiedId}
        warnTopics={warnTopics} onUpgrade={onUpgrade} onDismissWarn={onDismissWarn} onCopy={onCopy}
      />
    </div>
  );
}

function CLIMissingRowActions({
  c, isInstalling, isCancelling, isConfirming, copiedId, copyCmd, terminalLabel,
  onCancel, onCopy, onToggleConfirm,
}: {
  c: CLIUpdateStatus;
  isInstalling: boolean;
  isCancelling: boolean;
  isConfirming: boolean;
  copiedId: string | null;
  copyCmd: string;
  terminalLabel: string;
  onCancel: () => void;
  onCopy: (id: string, text: string) => void;
  onToggleConfirm: () => void;
}) {
  const { L } = useI18n();
  const inst = c.install;
  if (isInstalling) return <CLIBusyActionButton c={c} isCancelling={isCancelling} onCancel={onCancel} />;
  if (inst?.canInstall) {
    return (
      <>
        {copyCmd && (
          <button
            type="button" className="btn ghost btn-sm cli-copy-icon-btn"
            title={copiedId === c.id ? L("已复制安装命令", "Install command copied") : L(`复制${terminalLabel ? ` ${terminalLabel} ` : ""}安装命令`, `Copy${terminalLabel ? ` ${terminalLabel}` : ""} install command`)}
            aria-label={L(`复制 ${c.label} 安装命令`, `Copy ${c.label} install command`)}
            onClick={() => onCopy(c.id, copyCmd)}
          >
            {copiedId === c.id ? <Check size={12} /> : <Copy size={12} />}
          </button>
        )}
        <button type="button" className={isConfirming ? "btn soft btn-sm" : "btn primary btn-sm"} onClick={onToggleConfirm}>
          <Download size={12} /><span>{L("下载安装", "Install")}</span>
        </button>
      </>
    );
  }
  if (inst?.missingPrereq) {
    return (
      <>
        {copyCmd && (
          <button
            type="button" className="btn ghost btn-sm cli-copy-icon-btn"
            title={copiedId === c.id ? L("已复制安装命令", "Install command copied") : L(`复制${terminalLabel ? ` ${terminalLabel} ` : ""}命令`, `Copy${terminalLabel ? ` ${terminalLabel}` : ""} command`)}
            aria-label={L(`复制 ${c.label} 命令`, `Copy ${c.label} command`)}
            onClick={() => onCopy(c.id, copyCmd)}
          >
            {copiedId === c.id ? <Check size={12} /> : <Copy size={12} />}
          </button>
        )}
        {inst.prereqUrl ? (
          <button
            type="button" className="btn btn-sm"
            title={L(`需先安装 ${inst.missingPrereq}，点击打开官方下载页`, `Requires ${inst.missingPrereq}. Click to open official download page.`)}
            onClick={() => void openExternalLink(inst.prereqUrl!)}
          >
            <ExternalLink size={11} /><span>{L(`安装 ${inst.missingPrereq}`, `Install ${inst.missingPrereq}`)}</span>
          </button>
        ) : (
          <span className="cli-status-muted">{L(`缺少 ${inst.missingPrereq}`, `Missing ${inst.missingPrereq}`)}</span>
        )}
      </>
    );
  }
  return (
    <>
      {copyCmd && (
        <button
          type="button" className="btn btn-sm"
          title={L(`复制${terminalLabel ? ` ${terminalLabel} ` : ""}命令`, `Copy${terminalLabel ? ` ${terminalLabel}` : ""} command`)}
          onClick={() => onCopy(c.id, copyCmd)}
        >
          {copiedId === c.id ? <Check size={11} /> : <Copy size={11} />}
          <span>{copiedId === c.id ? L("已复制", "Copied") : L("复制命令", "Copy command")}</span>
        </button>
      )}
      {inst?.url ? (
        <button type="button" className="btn btn-sm" title={L(`打开 ${c.label} 官方下载页`, `Open ${c.label} download page`)} onClick={() => void openExternalLink(inst.url!)}>
          <ExternalLink size={11} /><span>{inst.urlLabel || L("官方下载页", "Download page")}</span>
        </button>
      ) : !copyCmd ? (
        <span className="cli-status-muted">{L("需手动安装", "Manual install")}</span>
      ) : null}
    </>
  );
}

export interface CLIMissingRowProps {
  c: CLIUpdateStatus;
  idx: number;
  isFocused: boolean;
  focusRow: (row: HTMLDivElement | null) => void;
  isCancelling: boolean;
  isConfirming: boolean;
  copiedId: string | null;
  onCancel: () => void;
  onCopy: (id: string, text: string) => void;
  onToggleConfirm: () => void;
  onCancelConfirm: () => void;
  onInstall: () => void;
}

function CLIMissingRowStrips({
  c, isConfirming, copyCmd, terminalLabel, copiedId, onCancelConfirm, onInstall, onCopy,
}: {
  c: CLIUpdateStatus;
  isConfirming: boolean;
  copyCmd: string;
  terminalLabel: string;
  copiedId: string | null;
  onCancelConfirm: () => void;
  onInstall: () => void;
  onCopy: (id: string, text: string) => void;
}) {
  const { L } = useI18n();
  const inst = c.install;
  return (
    <>
      {isConfirming && inst?.canInstall && (
        <div className="cli-confirm-strip" role="region" aria-label={L("确认安装来源", "Confirm install source")}>
          <div className="cli-confirm-copy">
            <span className="cli-confirm-title">
              {L(
                `通过 ${inst.methodLabel || "官方方式"} 安装 ${c.label}${inst.source ? `（来源：${inst.source}）` : ""}`,
                `Install ${c.label} via ${inst.methodLabel || "official installer"}${inst.source ? ` (source: ${inst.source})` : ""}`,
              )}
            </span>
            {copyCmd && <span className="cli-confirm-cmd" title={copyCmd}>{terminalLabel ? `${terminalLabel} · ` : ""}{copyCmd}</span>}
          </div>
          <span className="cli-warn-actions">
            <button type="button" className="btn btn-sm" onClick={onCancelConfirm}>{L("取消", "Cancel")}</button>
            <button type="button" className="btn primary btn-sm" onClick={onInstall}>{L("确认安装", "Confirm install")}</button>
          </span>
        </div>
      )}

      {c.state === "error" && c.error && (
        <div className="cli-err-strip" role="alert">
          <div className="cli-err-head">
            <span className="cli-err-title"><AlertTriangle size={12} /><span>{c.error}</span></span>
            <span className="cli-warn-actions">
              {copyCmd && (
                <button type="button" className="btn btn-sm" onClick={() => onCopy(c.id, copyCmd)}>
                  <Copy size={11} /><span>{copiedId === c.id ? L("已复制", "Copied") : L("复制命令", "Copy command")}</span>
                </button>
              )}
              {inst?.canInstall ? (
                <button type="button" className="btn primary btn-sm" onClick={onInstall}>{L("重试", "Retry")}</button>
              ) : inst?.url ? (
                <button type="button" className="btn btn-sm" onClick={() => void openExternalLink(inst.url!)}>
                  <ExternalLink size={11} /><span>{inst.urlLabel || L("官方下载页", "Download page")}</span>
                </button>
              ) : null}
            </span>
          </div>
          {c.errorOutput && <pre className="cli-err-log">{c.errorOutput}</pre>}
        </div>
      )}
    </>
  );
}

export function CLIMissingRow({
  c, idx, isFocused, focusRow, isCancelling, isConfirming, copiedId,
  onCancel, onCopy, onToggleConfirm, onCancelConfirm, onInstall,
}: CLIMissingRowProps) {
  const { L } = useI18n();
  const inst = c.install;
  const isInstalling = c.state === "installing" || c.state === "verifying";
  const copyCmd = inst?.command || "";
  const terminalLabel = inst?.terminalLabel || "";
  const noteText = inst?.note || (!copyCmd ? c.installHint || "" : "");
  const pct = typeof c.progress === "number" && c.progress > 0 ? Math.min(100, c.progress) : 0;

  return (
    <div className="cli-row-wrap" ref={isFocused ? focusRow : undefined} tabIndex={isFocused ? -1 : undefined}>
      {idx > 0 && <div className="cli-inset-div" />}
      <div className="cli-row">
        <span className="cli-icon-box"><HarnessGlyph adapter={c.id} size={16} /></span>
        <div className="cli-main">
          <div className="cli-name-line">
            <span className="cli-name">{c.label}</span>
            {inst?.methodLabel && <span className={`cli-via${inst.missingPrereq ? " is-warn" : ""}`}>{inst.methodLabel}</span>}
          </div>
          {isInstalling ? (
            <div className="cli-install-progress">
              <span className="cli-ver-step">
                {c.step || (c.state === "verifying" ? L("校验安装结果…", "Verifying installation…") : L("正在安装…", "Installing…"))}
              </span>
              <div className="cli-progress-track"><ProgressFill pct={pct} /></div>
            </div>
          ) : copyCmd ? (
            <div className="cli-missing-sub">
              {terminalLabel && <span className="cli-term-tag">{terminalLabel}</span>}
              <span className="cli-missing-cmd" title={copyCmd}>{copyCmd}</span>
            </div>
          ) : noteText ? (
            <span className="cli-missing-note" title={noteText}>{noteText}</span>
          ) : null}
        </div>

        <div className="cli-right">
          <CLIMissingRowActions
            c={c} isInstalling={isInstalling} isCancelling={isCancelling}
            isConfirming={isConfirming} copiedId={copiedId} copyCmd={copyCmd}
            terminalLabel={terminalLabel} onCancel={onCancel} onCopy={onCopy} onToggleConfirm={onToggleConfirm}
          />
        </div>
      </div>

      <CLIMissingRowStrips
        c={c} isConfirming={isConfirming} copyCmd={copyCmd} terminalLabel={terminalLabel}
        copiedId={copiedId} onCancelConfirm={onCancelConfirm} onInstall={onInstall} onCopy={onCopy}
      />
    </div>
  );
}
