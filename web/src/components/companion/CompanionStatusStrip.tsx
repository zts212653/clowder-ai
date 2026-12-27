import { AlertCircle, Check, ChevronDown, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import type { Agent } from "../../lib/api";
import { sanitizeCompanionReadinessReason } from "../../lib/companionDisplay";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { RefreshSpinner } from "../../ui/WorkingIndicator";

interface CompanionStatusStripProps {
  missingMembers: boolean;
  mainAgent?: Agent;
  mainAgentUnavailable: boolean;
  readyAgents: Agent[];
  organizing: boolean;
  pendingCaptures?: number;
  organizeError: string;
  organizeErrorDetail: string;
  showReason: boolean;
  onToggleReason: () => void;
  onOpenMemberSettings: () => void;
  onSwitchMainAgent: (agentId: string) => void;
  onRetryOrganize: () => void;
}

function UnreadyMainAgentStrip({
  mainAgent,
  readyAgents,
  onOpenMemberSettings,
  onSwitchMainAgent,
}: {
  mainAgent?: Agent;
  readyAgents: Agent[];
  onOpenMemberSettings: () => void;
  onSwitchMainAgent: (agentId: string) => void;
}) {
  const { L, isEn } = useI18n();
  const [switcherOpen, setSwitcherOpen] = useState(false);

  useEffect(() => {
    setSwitcherOpen(false);
  }, [mainAgent?.id]);

  const reason = mainAgent?.available === false
    ? L("该成员已停用", "This member is disabled")
    : sanitizeCompanionReadinessReason(mainAgent?.runtimeUnavailableReason, isEn) ||
      L("未登录或缺少有效凭证", "Not signed in or missing valid credentials");

  return (
    <div className="comp-reflect-strip comp-unready" role="status">
      <div className="comp-unready-head">
        <span className="comp-unready-title">
          <AlertCircle size={13} />
          <span>{L("主猫当前未就绪，自动整理已暂停", "Main Cat isn't ready — auto-organize paused")}</span>
        </span>
        <span className="comp-unready-sub">
          {mainAgent?.displayName ? `${mainAgent.displayName} · ${reason}` : reason}
        </span>
      </div>
      <div className="comp-unready-actions">
        {readyAgents.length > 0 && (
          <button
            type="button"
            className="comp-tiny-btn is-accent"
            aria-expanded={switcherOpen}
            onClick={() => setSwitcherOpen((open) => !open)}
          >
            <span>{L("切换主猫", "Switch Main Cat")}</span>
            <ChevronDown size={11} />
          </button>
        )}
        <button
          type="button"
          className={`comp-tiny-btn${readyAgents.length === 0 ? " is-accent" : ""}`}
          onClick={onOpenMemberSettings}
        >
          {L("去配置账号", "Configure account")}
        </button>
      </div>
      {switcherOpen && readyAgents.length > 0 && (
        <div className="comp-unready-switcher" role="menu" aria-label={L("选择已就绪主猫", "Choose a ready Main Cat")}>
          {readyAgents.map((ag) => (
            <button
              key={ag.id}
              type="button"
              className="comp-unready-switcher-row"
              onClick={() => {
                setSwitcherOpen(false);
                onSwitchMainAgent(ag.id);
              }}
            >
              <AgentAvatar agent={ag} size={AVATAR_SIZE.compact} />
              <span className="comp-unready-switcher-name">{ag.displayName}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function CompanionStatusStrip({
  missingMembers,
  mainAgent,
  mainAgentUnavailable,
  readyAgents,
  organizing,
  pendingCaptures = 0,
  organizeError,
  organizeErrorDetail,
  showReason,
  onToggleReason,
  onOpenMemberSettings,
  onSwitchMainAgent,
  onRetryOrganize,
}: CompanionStatusStripProps) {
  const { L } = useI18n();
  const [copiedDiag, setCopiedDiag] = useState(false);

  useEffect(() => {
    setCopiedDiag(false);
  }, [organizeError, organizeErrorDetail, showReason]);

  const handleCopyDiagnostic = async () => {
    if (!organizeErrorDetail) return;
    try {
      await navigator.clipboard.writeText(organizeErrorDetail);
      setCopiedDiag(true);
      window.setTimeout(() => setCopiedDiag(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  if (missingMembers) {
    return (
      <div className="comp-reflect-strip" role="status">
        <span>{L("还没有成员，暂无法整理", "Add a member to organize memory")}</span>
        <button type="button" className="comp-tiny-btn is-accent" onClick={onOpenMemberSettings}>
          {L("添加成员", "Add member")}
        </button>
      </div>
    );
  }
  if (mainAgentUnavailable) {
    return (
      <UnreadyMainAgentStrip
        mainAgent={mainAgent}
        readyAgents={readyAgents}
        onOpenMemberSettings={onOpenMemberSettings}
        onSwitchMainAgent={onSwitchMainAgent}
      />
    );
  }
  if (organizing) {
    return (
      <div className="comp-reflect-strip comp-busy" role="status">
        <RefreshSpinner active size={13} />
        {L("正在整理记忆…", "Organizing memory…")}
      </div>
    );
  }
  if (organizeError) {
    return (
      <div className="comp-reflect-strip comp-failure" role="status">
        <span>
          <AlertCircle size={13} />
          {L("上次整理失败", "Organization failed")}
        </span>
        <button type="button" aria-expanded={showReason} onClick={onToggleReason}>
          {showReason ? L("收起", "Hide") : L("原因", "Details")}
          <ChevronDown size={12} />
        </button>
        <button type="button" onClick={onRetryOrganize}>
          {L("重试", "Retry")}
        </button>
        {showReason && (
          <div className="comp-error-detail">
            <div className="comp-error-message">{organizeError}</div>
            <div className="comp-error-actions">
              <button type="button" onClick={onOpenMemberSettings}>
                {L("前往成员设置", "Open member settings")}
              </button>
              {organizeErrorDetail && (
                <button type="button" onClick={() => void handleCopyDiagnostic()}>
                  {copiedDiag ? <Check size={11} /> : <Copy size={11} />}
                  <span>{copiedDiag ? L("已复制诊断信息", "Diagnostics copied") : L("复制诊断信息", "Copy diagnostics")}</span>
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }
  if (pendingCaptures > 0) {
    return (
      <div className="comp-reflect-strip" role="status">
        <span>
          {L(
            `待消化 ${pendingCaptures} 条外部投喂`,
            `${pendingCaptures} clipped ${pendingCaptures === 1 ? "item" : "items"} queued for digestion`,
          )}
        </span>
        <button type="button" className="comp-tiny-btn" onClick={onRetryOrganize}>
          {L("立即消化", "Digest now")}
        </button>
      </div>
    );
  }
  return null;
}
