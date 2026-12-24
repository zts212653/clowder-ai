import { WorkingIndicator } from "../ui/WorkingIndicator";
import {
  AlertCircle,
  Check,
  Copy,
  ExternalLink,
  Github,
  MessageSquarePlus,
  Sparkles,
  Users,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import type { Agent } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { openExternalLink } from "../lib/openRouter";
import {
  feedbackTypeLabel,
  type FeedbackDraft,
  type FeedbackRecord,
  type FeedbackType,
} from "../lib/feedback.ts";
import { writeTextToClipboard } from "../lib/messageCopy";
import { AVATAR_SIZE, AgentAvatar } from "../ui/AgentAvatar";

export interface FallbackResult {
  openOk: boolean;
  copyOk: boolean;
  bodyIncluded: boolean;
  url: string;
  markdown: string;
}

const TYPE_TONE_CLASS: Record<FeedbackType, string> = {
  bug: "is-tone-bug",
  feature: "is-tone-feature",
  ux: "is-tone-ux",
};

function formatRecordTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function IssueLink({
  rec,
  className,
  label,
  ariaLabel,
}: {
  rec: FeedbackRecord;
  className: string;
  label: string;
  ariaLabel?: string;
}) {
  const { L } = useI18n();
  const [copyState, setCopyState] = useState<"idle" | "ok" | "failed" | null>(null);
  return (
    <>
      <a
        href={rec.url}
        target="_blank"
        rel="noopener noreferrer"
        className={className}
        style={{ textDecoration: "none" }}
        aria-label={ariaLabel}
        onClick={(e) => {
          e.preventDefault();
          setCopyState(null);
          void openExternalLink(rec.url)
            .catch(() => false)
            .then((ok) => {
              if (!ok) setCopyState("idle");
            });
        }}
      >
        <ExternalLink size={12} aria-hidden="true" />
        <span>{label}</span>
      </a>
      {copyState && (
        <div className="msg-error" role="alert">
          <span>
            {L(
              `未能打开 #${rec.number}，请重试或检查系统默认浏览器。`,
              `Failed to open #${rec.number}. Please retry or check your default browser.`,
            )}
          </span>
          {copyState === "ok" ? (
            <span role="status">{L("已复制链接", "Link copied")}</span>
          ) : (
            <button
              type="button"
              className="feedback-error-action"
              onClick={() =>
                void writeTextToClipboard(rec.url).then((ok) => setCopyState(ok ? "ok" : "failed"))
              }
            >
              <Copy size={12} aria-hidden="true" />
              <span>
                {copyState === "failed"
                  ? L("复制失败，点此重试", "Copy failed — click to retry")
                  : L("复制链接", "Copy link")}
              </span>
            </button>
          )}
        </div>
      )}
    </>
  );
}

function ResultLine({ ok, text, children }: { ok: boolean; text: string; children?: ReactNode }) {
  return (
    <div className="feedback-result-line">
      {ok ? (
        <Check size={14} className="feedback-ok" aria-hidden="true" />
      ) : (
        <AlertCircle size={14} className="feedback-danger" aria-hidden="true" />
      )}
      <span>{text}</span>
      {children}
    </div>
  );
}

interface FeedbackLinkedTopicBannerProps {
  draft: FeedbackDraft;
  busy: string;
  notice: string;
  onOpenTopic: (topicId: string) => void;
  onAdoptAnalysis: () => void;
  onUnlink: () => void;
}

export function FeedbackLinkedTopicBanner({
  draft,
  busy,
  notice,
  onOpenTopic,
  onAdoptAnalysis,
  onUnlink,
}: FeedbackLinkedTopicBannerProps) {
  const { L } = useI18n();
  if (!draft.analysisTopicId) return null;
  return (
    <div className="feedback-linked">
      <div className="feedback-linked-info">
        <MessageSquarePlus size={14} aria-hidden="true" />
        <span>{L("分析话题：", "Analysis topic:")}</span>
        <strong title={draft.analysisTopicTitle || draft.analysisTopicId}>
          {draft.analysisTopicTitle || draft.analysisTopicId}
        </strong>
      </div>
      <div className="feedback-linked-actions">
        <button type="button" className="btn btn-sm" onClick={() => onOpenTopic(draft.analysisTopicId)}>
          <ExternalLink size={12} aria-hidden="true" />
          <span>{L("打开分析话题", "Open topic")}</span>
        </button>
        <button
          type="button"
          className="btn btn-sm feedback-adopt-btn"
          disabled={Boolean(busy)}
          onClick={onAdoptAnalysis}
        >
          {busy === "adopt" ? (
            <WorkingIndicator tone="inherit" size={12} />
          ) : (
            <Sparkles size={12} aria-hidden="true" />
          )}
          <span>{busy === "adopt" ? L("正在读取…", "Loading…") : L("采用分析结果", "Use analysis")}</span>
        </button>
        <button type="button" className="feedback-link-btn" disabled={Boolean(busy)} onClick={onUnlink}>
          {L("取消关联", "Unlink")}
        </button>
      </div>
      {notice && <div className="feedback-notice" role="status">{notice}</div>}
    </div>
  );
}

interface FeedbackResultBannersProps {
  error: string;
  submitFailed: boolean;
  ghReady: boolean;
  provider?: string;
  isGitHub?: boolean;
  submitSuccess: { record: FeedbackRecord; historySaved: boolean } | null;
  fallbackResult: FallbackResult | null;
  onSubmitBrowser: () => void;
  onRetryFallbackOpen: () => void;
  onRetryFallbackCopy: () => void;
}

function FeedbackFallbackBanner({
  fallbackResult,
  provider = "GitHub",
  isGitHub = true,
  onRetryFallbackOpen,
  onRetryFallbackCopy,
}: {
  fallbackResult: FallbackResult;
  provider?: string;
  isGitHub?: boolean;
  onRetryFallbackOpen: () => void;
  onRetryFallbackCopy: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="feedback-result" role="status">
      <ResultLine
        ok={fallbackResult.openOk}
        text={
          fallbackResult.openOk
            ? isGitHub
              ? L(`已在系统默认浏览器打开预填的 ${provider} Issue 页面`, `Opened prefilled ${provider} issue page in your browser`)
              : L(
                  `已在系统默认浏览器打开 ${provider} 新建 Issue 页面（如尚未登录请先登录，再粘贴下方正文）`,
                  `Opened ${provider} new issue page in your browser (sign in if prompted, then paste the copied body)`,
                )
            : L("未能打开系统默认浏览器", "Could not open default browser")
        }
      >
        {!fallbackResult.openOk && (
          <button type="button" className="btn btn-sm" onClick={onRetryFallbackOpen}>
            {L("重试打开", "Retry open")}
          </button>
        )}
      </ResultLine>
      <ResultLine
        ok={fallbackResult.copyOk}
        text={
          fallbackResult.copyOk
            ? L("已复制完整脱敏 Markdown", "Copied sanitized Markdown")
            : L("未能复制 Markdown", "Could not copy Markdown")
        }
      >
        {!fallbackResult.copyOk && (
          <button type="button" className="btn btn-sm" onClick={onRetryFallbackCopy}>
            <Copy size={12} aria-hidden="true" />
            <span>{L("重试复制", "Retry copy")}</span>
          </button>
        )}
      </ResultLine>
      {!fallbackResult.bodyIncluded && (
        <div className="feedback-result-hint">
          {fallbackResult.copyOk
            ? L(
                "正文较长，链接已保留标题；请把已复制 Markdown 粘贴到打开的 Issue 正文框。",
                "Body is long, so the link only includes the title. Paste the copied Markdown into the issue body.",
              )
            : L(
                "正文较长，链接已保留标题；请把完整 Markdown 粘贴到打开的 Issue 正文框。",
                "Body is long, so the link only includes the title. Paste the full Markdown below into the issue body.",
              )}
        </div>
      )}
      {!fallbackResult.copyOk && (
        <textarea
          className="feedback-manual-copy"
          readOnly
          rows={5}
          value={fallbackResult.markdown}
          aria-label={L("手动复制完整脱敏 Markdown", "Copy full sanitized Markdown manually")}
          onFocus={(e) => e.currentTarget.select()}
        />
      )}
    </div>
  );
}

export function FeedbackResultBanners({
  error,
  submitFailed,
  ghReady,
  provider = "GitHub",
  isGitHub = true,
  submitSuccess,
  fallbackResult,
  onSubmitBrowser,
  onRetryFallbackOpen,
  onRetryFallbackCopy,
}: FeedbackResultBannersProps) {
  const { L } = useI18n();
  return (
    <>
      {error && (
        <div className="msg-error" role="alert">
          <span>{error}</span>
          {submitFailed && ghReady && (
            <button type="button" className="feedback-error-action" onClick={onSubmitBrowser}>
              <ExternalLink size={12} aria-hidden="true" />
              <span>{L("改用浏览器打开并复制 Markdown", "Open in browser & copy Markdown instead")}</span>
            </button>
          )}
        </div>
      )}
      {submitSuccess && (
        <div className={`feedback-result${submitSuccess.historySaved ? " is-success" : ""}`} role="status">
          <div className="feedback-result-line">
            <Check size={14} className="feedback-ok" aria-hidden="true" />
            <span>
              {L(
                `已创建 ${provider} Issue #${submitSuccess.record.number}`,
                `Created ${provider} Issue #${submitSuccess.record.number}`,
              )}
            </span>
            <IssueLink
              key={submitSuccess.record.url}
              rec={submitSuccess.record}
              className="btn btn-sm"
              label={L(
                `在浏览器打开 #${submitSuccess.record.number}`,
                `Open #${submitSuccess.record.number} in browser`,
              )}
            />
          </div>
          {!submitSuccess.historySaved && (
            <div className="feedback-result-warn" role="alert">
              {L(
                "Issue 已成功创建，但本地已提交记录未保存；请用上面的链接浏览或留存，勿重复提交。",
                "The issue was created, but local history could not be saved. Use the link above and avoid submitting again.",
              )}
            </div>
          )}
        </div>
      )}
      {fallbackResult && (
        <FeedbackFallbackBanner
          fallbackResult={fallbackResult}
          provider={provider}
          isGitHub={isGitHub}
          onRetryFallbackOpen={onRetryFallbackOpen}
          onRetryFallbackCopy={onRetryFallbackCopy}
        />
      )}
    </>
  );
}

interface FeedbackAnalysisCardProps {
  readyAgents: Agent[];
  selectedAgent: Agent | null;
  busy: string;
  statusLoading: boolean;
  analysisError: string;
  onSelectAgent: (id: string) => void;
  onStartAnalysis: () => void;
  onOpenMemberSettings: () => void;
}

export function FeedbackAnalysisCard({
  readyAgents,
  selectedAgent,
  busy,
  statusLoading,
  analysisError,
  onSelectAgent,
  onStartAnalysis,
  onOpenMemberSettings,
}: FeedbackAnalysisCardProps) {
  const { L } = useI18n();
  return (
    <div className="inset-group feedback-card feedback-analysis-card" aria-label={L("让本地猫猫先分析", "Analyze with a local agent first")}>
      {readyAgents.length > 0 ? (
        <>
          <div className="feedback-agent-row">
            <div className="feedback-agent-picker" role="group" aria-label={L("选择本地猫", "Choose a local agent")}>
              {readyAgents.map((agent) => {
                const name = agent.displayName || agent.name;
                const active = selectedAgent?.id === agent.id;
                return (
                  <button
                    key={agent.id}
                    type="button"
                    className={`feedback-agent-btn${active ? " is-active" : ""}`}
                    disabled={Boolean(busy)}
                    aria-pressed={active}
                    title={L(`选择 ${name} 先分析`, `Analyze with ${name}`)}
                    aria-label={L(`选择 ${name} 先分析`, `Analyze with ${name}`)}
                    onClick={() => onSelectAgent(agent.id)}
                  >
                    <AgentAvatar agent={agent} size={AVATAR_SIZE.control} />
                  </button>
                );
              })}
            </div>
            {selectedAgent && (
              <span className="feedback-agent-selected">
                {L(
                  `已选 ${selectedAgent.displayName || selectedAgent.name}`,
                  `Selected: ${selectedAgent.displayName || selectedAgent.name}`,
                )}
              </span>
            )}
            <button
              type="button"
              className="btn btn-sm feedback-analysis-btn"
              disabled={Boolean(busy) || statusLoading || !selectedAgent}
              aria-busy={busy === "analysis"}
              onClick={onStartAnalysis}
            >
              {busy === "analysis" ? (
                <WorkingIndicator tone="inherit" size={14} />
              ) : (
                <Sparkles size={14} aria-hidden="true" />
              )}
              <span>
                {busy === "analysis"
                  ? L("正在创建分析话题…", "Creating analysis topic…")
                  : L("让本地猫猫先分析", "Analyze with local agent")}
              </span>
            </button>
          </div>
          <div className="feedback-section-sub">
            {L(
              "标题、描述、勾选环境与脱敏日志仅发给本地猫猫分析，不会自动提交",
              "Title, description, selected environment info, and sanitized logs are sent only to the local agent — nothing is submitted automatically.",
            )}
          </div>
        </>
      ) : (
        <div className="feedback-no-agent">
          <span>{L("当前团队还没有可用的本地猫", "No ready local agents in your team yet")}</span>
          <button type="button" className="btn btn-sm" onClick={onOpenMemberSettings}>
            <Users size={13} aria-hidden="true" />
            <span>{L("去设置添加成员", "Add members in Settings")}</span>
          </button>
        </div>
      )}
      {analysisError && <div className="msg-error" role="alert">{analysisError}</div>}
    </div>
  );
}

interface FeedbackRecordsCardProps {
  records: FeedbackRecord[];
  isGitHub?: boolean;
  onOpenTopic: (topicId: string) => void;
}

export function FeedbackRecordsCard({ records, isGitHub = true, onOpenTopic }: FeedbackRecordsCardProps) {
  const { L } = useI18n();
  return (
    <div className="inset-group feedback-card" aria-label={L("提交记录", "Submitted history")}>
      <div className="feedback-section-title">
        {isGitHub ? (
          <Github size={14} aria-hidden="true" />
        ) : (
          <MessageSquarePlus size={14} aria-hidden="true" />
        )}
        <span>{L("提交记录", "Submitted history")}</span>
      </div>
      {records.length === 0 ? (
        <div className="feedback-empty">{L("暂无提交记录", "No submissions yet")}</div>
      ) : (
        <div className="feedback-records">
          {records.map((rec) => (
            <div className="feedback-record-row" key={`${rec.number}-${rec.url}-${rec.createdAt}`}>
              <div className="feedback-record-main">
                <span className="feedback-record-title" title={rec.title}>{rec.title}</span>
                <div className="feedback-record-meta">
                  <span className={`feedback-record-type ${TYPE_TONE_CLASS[rec.type] ?? "is-tone-bug"}`}>
                    {feedbackTypeLabel(rec.type)}
                  </span>
                  <IssueLink
                    rec={rec}
                    className="feedback-record-number"
                    label={`#${rec.number}`}
                    ariaLabel={L(`在浏览器打开 #${rec.number}`, `Open #${rec.number} in browser`)}
                  />
                  <span className="feedback-record-time">{formatRecordTime(rec.createdAt)}</span>
                </div>
              </div>
              {rec.analysisTopicId && (
                <div className="feedback-record-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    title={rec.analysisTopicTitle || L("打开关联分析话题", "Open linked analysis topic")}
                    onClick={() => onOpenTopic(rec.analysisTopicId!)}
                  >
                    <MessageSquarePlus size={12} aria-hidden="true" />
                    <span>{L("分析话题", "Analysis topic")}</span>
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
