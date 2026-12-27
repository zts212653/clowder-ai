import {
  Clock,
  Compass,
  CornerDownRight,
  ExternalLink,
  FileText,
  Film,
  Webhook,
} from "lucide-react";
import { useRef, type ReactNode } from "react";
import { isAutoAuthorizedGroupReply, type Agent, type Approval, type ApprovalResolveDecision, type Attachment, type Message, type Work } from "../../lib/api";
import { AutoAllowWarningBadge } from "../../ui/OutboundSafetyUI";
import { parseProactiveRoutingNote } from "../../lib/companionDisplay";
import { classifyFileRefMediaKind } from "../../lib/fileRef";
import { formatLocaleTag, useI18n } from "../../lib/i18n";
import { humanizeCron } from "../../lib/scheduleCron";
import { getUserPrimaryCopyMode } from "../../lib/messageCopy";
import { requiresDesktopFileViewer } from "../../lib/mobileSheet";
import {
  buildMobileQuoteDraft,
  mobileBubbleGroupClass,
  shouldIgnoreBubbleTap,
  type MobileBubbleGroupPosition,
} from "../../lib/mobileTimeline";
import { buildMessageTimeline } from "../../lib/messageTimeline";
import { formatDrawerModelLine } from "../../lib/topicEffort";
import type { EffortTier } from "../../lib/topicEffort";
import { collectMessageWorkRefs } from "../../lib/works";
import {
  AVATAR_SIZE,
  AgentAvatar,
  AgentRuntimeBadges,
  resolveFormattedAgentRuntime,
  resolveMessageRuntime,
} from "../../ui/AgentAvatar";
import { InlineApprovalCard } from "../InlineApprovalCard";
import { MarkdownContent } from "../markdown/MarkdownContent";
import { MessageWorkCard, type OpenWork } from "../../ui/MessageWorkCard";
import { ProcessSteps } from "../ProcessSteps";
import { RelayImage } from "../../ui/RelayImage";
import { useTopicLinkContext } from "../../ui/TopicLinkContext";
import { isRichSystemMessageContent, RichSystemNotice } from "../RichSystemNotice";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import { MobileCatMessageFooter, MobileMessageActionPopover } from "./MobileMessagePopover";

export interface AgentRuntimeBadgeMeta {
  line: string;
  modelBadge: string;
  effortBadge: string;
  effortTier: EffortTier | null;
  effortOverridden: boolean;
}

export function formatMsgTime(iso?: string): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString(formatLocaleTag(), {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return "";
  }
}

export function formatAttSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export interface MobileUserMessageProps {
  msg: Message;
  topicId: string;
  agents: Agent[];
  worksList?: Work[];
  copied: boolean;
  groupPosition?: MobileBubbleGroupPosition;
  tightFollow?: boolean;
  isActionOpen?: boolean;
  workPreview: ReactNode;
  openWork: OpenWork;
  onToggleAction?: () => void;
  onCloseAction?: () => void;
  onOpenFile: (path: string) => void;
  onFillComposer: (text: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onCopyText: (text: string) => void;
  onCopyUserMsg: (atts: Attachment[]) => void;
  onToast?: (msg: string) => void;
}

export function MobileMessageAttachments({
  attachments,
  onOpenLightbox,
  onOpenFile,
  onCopyText,
}: {
  attachments: readonly Attachment[];
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onOpenFile: (path: string) => void;
  onCopyText: (text: string) => void;
}) {
  const { L } = useI18n();
  const imageAtts: Attachment[] = [];
  const fileAtts: Attachment[] = [];
  for (const att of attachments) {
    if (att.isImage && att.url) imageAtts.push(att);
    else fileAtts.push(att);
  }
  return (
    <>
      {imageAtts.length > 0 && (
        <div className={`m-user-att-imgs${imageAtts.length === 1 ? " is-single" : ""}`}>
          {imageAtts.map((a) => (
            <button
              key={a.id}
              type="button"
              className="m-user-att-img-btn"
              onClick={() => { if (a.url) onOpenLightbox({ src: a.url, alt: a.name, fileRef: a.path }); }}
            >
              <RelayImage src={a.url} alt={a.name} className="m-user-att-img" />
            </button>
          ))}
        </div>
      )}
      {fileAtts.length > 0 && (
        <div className="m-user-att-files">
          {fileAtts.map((a) => (
            <button
              key={a.id}
              type="button"
              disabled={requiresDesktopFileViewer(a)}
              className="m-user-att-chip"
              onClick={() => (a.path ? onOpenFile(a.path) : onCopyText(a.name))}
            >
              {a.mimeType?.startsWith("video/") || classifyFileRefMediaKind(a.name) === "video" ? (
                <Film size={12.5} />
              ) : (
                <FileText size={12.5} />
              )}
              <span className="m-user-att-chip-name">{a.name}</span>
              <span className="m-user-att-chip-meta">
                {requiresDesktopFileViewer(a)
                  ? L("请在电脑端查看", "View on desktop")
                  : a.lines && a.lines > 0
                  ? L(`${a.lines} 行`, `${a.lines} ${a.lines === 1 ? "line" : "lines"}`)
                  : formatAttSize(a.size)}
              </span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}

export function MobileUserMessage({
  msg,
  topicId,
  agents,
  worksList,
  copied,
  groupPosition = "single",
  tightFollow = false,
  isActionOpen = false,
  workPreview,
  openWork,
  onToggleAction,
  onCloseAction,
  onOpenFile,
  onFillComposer,
  onOpenLightbox,
  onCopyText,
  onCopyUserMsg,
  onToast,
}: MobileUserMessageProps) {
  const { L, resolvedLocale } = useI18n();
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const atts: Attachment[] = msg.attachments ?? [];
  const canCopyUserMessage = getUserPrimaryCopyMode(msg.content, atts) !== "none";
  const hasText = Boolean(msg.content?.trim());
  const timeLabel = formatMsgTime(msg.createdAt);
  const rowCls = `m-msg-row${tightFollow ? " is-tight-follow" : ""}${isActionOpen ? " is-popover-host" : ""}`;
  const bubbleCls = `m-msg-user is-tappable${mobileBubbleGroupClass(groupPosition)}${isActionOpen ? " is-action-open" : ""}`;

  return (
    <div className={rowCls} id={`msg-${msg.id}`}>
      <div className="m-msg-user-wrap">
        <div
          ref={bubbleRef}
          className={bubbleCls}
          onClick={(e) => {
            if (!onToggleAction || shouldIgnoreBubbleTap(e.target)) return;
            e.stopPropagation();
            onToggleAction();
          }}
        >
          <MobileMessageAttachments
            attachments={atts}
            onOpenLightbox={onOpenLightbox}
            onOpenFile={onOpenFile}
            onCopyText={onCopyText}
          />
          {msg.content && (
            <div className="m-user-md">
              <MarkdownContent
                content={msg.content} topicId={topicId} agents={agents} works={worksList}
                compact onOpenFile={onOpenFile} onOpenWork={openWork} onOpenLightbox={onOpenLightbox}
              />
            </div>
          )}
        </div>
        {workPreview}
        {msg.routingNote && <div className="m-msg-route-note is-user">{msg.routingNote}</div>}
      </div>
      {timeLabel && (
        <span className="m-swipe-time" aria-hidden="true">
          {timeLabel}
        </span>
      )}
      {isActionOpen && (
        <MobileMessageActionPopover
          align="self"
          timeLabel={timeLabel}
          copied={copied}
          canCopy={canCopyUserMessage}
          anchorRef={bubbleRef}
          onCopy={() => {
            onCopyUserMsg(atts);
            onCloseAction?.();
          }}
          onEdit={
            hasText
              ? () => {
                  onFillComposer(msg.content);
                  onCloseAction?.();
                  onToast?.(L("已装入输入框", "Loaded into composer"));
                }
              : undefined
          }
          onQuote={
            hasText
              ? () => {
                  const quote = buildMobileQuoteDraft(L("我", "Me"), msg.content, resolvedLocale);
                  if (quote) onFillComposer(quote);
                  onCloseAction?.();
                  onToast?.(L("已引用到输入框", "Quoted into composer"));
                }
              : undefined
          }
        />
      )}
    </div>
  );
}

export function MobileEventMessage({
  msg,
  topicId,
  agents,
  worksList,
  workPreview,
  openWork,
  onOpenFile,
  onFillComposer,
  onOpenLightbox,
}: {
  msg: Message;
  topicId: string;
  agents: Agent[];
  worksList?: Work[];
  workPreview: ReactNode;
  openWork: OpenWork;
  onOpenFile: (path: string) => void;
  onFillComposer: (text: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
}) {
  const { L } = useI18n();
  const srcLabel =
    msg.eventMeta?.sourceName ||
    msg.eventMeta?.sourceId ||
    msg.senderName ||
    L("外部事件", "External Event");
  const evType = msg.eventMeta?.eventType;
  const evUrl = msg.eventMeta?.url;
  return (
    <article className="m-msg-event" id={`msg-${msg.id}`}>
      <div className="m-msg-event-head">
        <span className="m-msg-event-badge">
          <Webhook size={11.5} />
          <span>{srcLabel}</span>
        </span>
        {evType && <span className="m-msg-event-type">{evType}</span>}
        {evUrl && (
          <a href={evUrl} target="_blank" rel="noreferrer" className="m-msg-event-link">
            <span>{L("链接", "Link")}</span>
            <ExternalLink size={10.5} />
          </a>
        )}
        <span className="m-msg-agent-time">{formatMsgTime(msg.createdAt)}</span>
      </div>
      {msg.content && (
        <div className="m-msg-body">
          <MarkdownContent
            content={msg.content}
            topicId={topicId}
            agents={agents}
            works={worksList}
            compact
            untrusted={!msg.eventMeta?.local}
            onOpenFile={onOpenFile}
            onOpenWork={openWork}
            onFillComposer={onFillComposer}
            onOpenLightbox={onOpenLightbox}
          />
        </div>
      )}
      {workPreview}
      {msg.routingNote && <div className="m-msg-route-note">{msg.routingNote}</div>}
    </article>
  );
}

export function MobileScheduleMessage({
  msg,
  topicId,
  agents,
  worksList,
  workPreview,
  openWork,
  onOpenFile,
  onFillComposer,
  onOpenLightbox,
}: {
  msg: Message;
  topicId: string;
  agents: Agent[];
  worksList?: Work[];
  workPreview: ReactNode;
  openWork: OpenWork;
  onOpenFile: (path: string) => void;
  onFillComposer: (text: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const schedName = msg.scheduleMeta?.scheduleName || msg.senderName || L("定时任务", "Schedule");
  const checkLineCount = msg.scheduleMeta?.checkOutput
    ? msg.scheduleMeta.checkOutput.split("\n").length
    : 0;
  return (
    <article className="m-msg-event" id={`msg-${msg.id}`}>
      <div className="m-msg-event-head">
        <span className="m-msg-event-badge">
          <Clock size={11.5} />
          <span>{L(`定时 · ${schedName}`, `Schedule · ${schedName}`)}</span>
        </span>
        {msg.scheduleMeta?.cronExpr && (
          <span className="m-msg-event-type" title={msg.scheduleMeta.cronExpr}>
            {humanizeCron(msg.scheduleMeta.cronExpr, resolvedLocale)}
          </span>
        )}
        <span className="m-msg-agent-time">{formatMsgTime(msg.createdAt)}</span>
      </div>
      {msg.content && (
        <div className="m-msg-body">
          <MarkdownContent
            content={msg.content}
            topicId={topicId}
            agents={agents}
            works={worksList}
            compact
            onOpenFile={onOpenFile}
            onOpenWork={openWork}
            onFillComposer={onFillComposer}
            onOpenLightbox={onOpenLightbox}
          />
        </div>
      )}
      {workPreview}
      {msg.scheduleMeta?.checkOutput && (
        <details className="m-msg-sched-check">
          <summary>
            {L(
              `前置检查输出（${checkLineCount} 行）`,
              `Pre-check output (${checkLineCount} ${checkLineCount === 1 ? "line" : "lines"})`,
            )}
          </summary>
          <pre className="m-msg-sched-check-pre">{msg.scheduleMeta.checkOutput}</pre>
        </details>
      )}
      {msg.routingNote && <div className="m-msg-route-note">{msg.routingNote}</div>}
    </article>
  );
}

export function MobileSystemMessage({
  msg,
  topicId,
  agents,
  agentById,
  worksById,
  worksList,
  approval,
  workPreview,
  openWork,
  onResolveApproval,
  onOpenFile,
  onFillComposer,
  onOpenLightbox,
}: {
  msg: Message;
  topicId: string;
  agents: Agent[];
  agentById: Map<string, Agent>;
  worksById?: Map<string, Work>;
  worksList?: Work[];
  approval?: Approval;
  workPreview: ReactNode;
  openWork: OpenWork;
  onResolveApproval: (
    approvalId: string,
    body: { decision: ApprovalResolveDecision; option?: string; reason?: string },
  ) => Promise<void>;
  onOpenFile: (path: string) => void;
  onFillComposer: (text: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
}) {
  const { L } = useI18n();
  const sysWorks = collectMessageWorkRefs(msg);
  const publisherName =
    (msg.agentId ? agentById.get(msg.agentId)?.displayName : undefined) || msg.senderName || "";
  return (
    <div className="m-msg-sys-wrap" id={`msg-${msg.id}`}>
      {msg.content &&
        (isRichSystemMessageContent(msg.content) ? (
          <RichSystemNotice
            content={msg.content}
            label={msg.senderName || L("系统通知", "System")}
            timeText={formatMsgTime(msg.createdAt)}
            topicId={topicId}
            agents={agents}
            works={worksList}
            mobile
            onOpenFile={onOpenFile}
            onOpenWork={openWork}
            onFillComposer={onFillComposer}
            onOpenLightbox={onOpenLightbox}
          />
        ) : (
          <div className="m-msg-system">{msg.content}</div>
        ))}
      {workPreview}
      {sysWorks.length > 0 && (
        <div className="msg-work-list">
          {sysWorks.map((wr) => (
            <MessageWorkCard
              key={`${wr.workId}-${wr.version}`}
              workRef={wr}
              work={worksById?.get(wr.workId)}
              onOpenWork={openWork}
              publisherName={publisherName}
            />
          ))}
        </div>
      )}
      {approval && (
        <InlineApprovalCard
          onFillComposer={onFillComposer}
          approval={approval}
          agents={agents}
          onResolve={onResolveApproval}
        />
      )}
    </div>
  );
}

interface MobileAgentMessageHeaderProps {
  msg: Message;
  agent?: Agent;
  isLead: boolean;
  msgRuntime: ReturnType<typeof resolveMessageRuntime>;
  showSilenceInHead: boolean;
  silentHint?: string;
}

function MobileAgentMessageHeader({
  msg,
  agent,
  isLead,
  msgRuntime,
  showSilenceInHead,
  silentHint,
}: MobileAgentMessageHeaderProps) {
  const { L } = useI18n();
  const showAutoWarn = isAutoAuthorizedGroupReply(msg);
  const showSilent = Boolean(showSilenceInHead && silentHint);
  const isInterrupted = msg.status === "interrupted";
  const hasRightStatus = showAutoWarn || showSilent || isInterrupted;

  return (
    <div className="m-msg-agent-head">
      <div className="m-msg-agent-who">
        <span className="msg-author-group">
          {agent ? (
            <AgentAvatar agent={agent} size={AVATAR_SIZE.compact} showHarnessCorner />
          ) : (
            <span className="m-sys-av">{L("猫", "C")}</span>
          )}
          <span className="m-msg-agent-name">
            {agent?.displayName || msg.senderName || L("系统", "System")}
          </span>
          {isLead && (
            <span
              className="m-msg-lead-ico"
              title={L("本话题统筹", "Topic lead")}
              aria-label={L("本话题统筹", "Topic lead")}
            >
              <Compass size={11.5} />
            </span>
          )}
        </span>
        <AgentRuntimeBadges msgRuntime={msgRuntime} modelClassName="m-msg-model-kbd" />
      </div>

      {hasRightStatus && (
        <div className="m-msg-agent-acts">
          {showAutoWarn && <AutoAllowWarningBadge kind="group" />}
          {showSilent && <span className="m-msg-agent-time">{silentHint}</span>}
          {isInterrupted && (
            <span className="m-msg-interrupted">{L("已中断", "Interrupted")}</span>
          )}
        </div>
      )}
    </div>
  );
}

function MobileAgentTimelineBlocks({
  msg,
  timelineBlocks,
  topicId,
  agents,
  worksList,
  modelLine,
  silentHint,
  openWork,
  onOpenFile,
  onFillComposer,
  onOpenLightbox,
}: {
  msg: Message;
  timelineBlocks: ReturnType<typeof buildMessageTimeline>;
  topicId: string;
  agents: Agent[];
  worksList?: Work[];
  modelLine: string;
  silentHint?: string;
  openWork: OpenWork;
  onOpenFile: (path: string) => void;
  onFillComposer: (text: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
}) {
  const { L } = useI18n();
  return (
    <>
      {timelineBlocks.map((block, blockIdx) => {
        const isTrailingBlock = blockIdx === timelineBlocks.length - 1;
        if (block.kind === "steps") {
          const blockLive = msg.status === "streaming" && (isTrailingBlock || block.hasPendingTools);
          return (
            <ProcessSteps
              key={block.id}
              message={msg}
              topicId={topicId}
              agents={agents}
              drawerModelLine={modelLine}
              onOpenFile={onOpenFile}
              onOpenLightbox={onOpenLightbox}
              eventsOverride={block.events}
              includeLegacyThinking={block.includeLegacyThinking}
              streamingOverride={blockLive}
              hasBodyAfter={block.hasTrailingContent}
              showFooterMeta={block.isLastSteps}
              elapsedMs={block.elapsedMs}
              silentHint={blockLive ? silentHint : undefined}
            />
          );
        }
        if (block.kind === "steer") {
          const steerLabel = block.senderName
            ? L(`${block.senderName} 插话`, `${block.senderName} steered`)
            : L("中途插话", "Mid-turn steer");
          return (
            <div key={block.id} className="m-steer-break">
              <span className="m-steer-rule" aria-hidden="true" />
              <span className="m-steer-chip">
                <CornerDownRight size={11} />
                <span>{steerLabel}</span>
                {block.preview && (
                  <span className="m-steer-preview">
                    {L(`「${block.preview}」`, `“${block.preview}”`)}
                  </span>
                )}
              </span>
              <span className="m-steer-rule" aria-hidden="true" />
            </div>
          );
        }
        const showCaret = msg.status === "streaming" && isTrailingBlock;
        return (
          <div key={block.id} className={`m-msg-body${showCaret ? " is-streaming" : ""}`}>
            <MarkdownContent
              content={block.text}
              topicId={topicId}
              agents={agents}
              works={worksList}
              streaming={showCaret}
              onOpenFile={onOpenFile}
              onOpenWork={openWork}
              onFillComposer={onFillComposer}
              onOpenLightbox={onOpenLightbox}
            />
          </div>
        );
      })}
    </>
  );
}

interface MobileMessageSharedProps {
  msg: Message;
  topicId: string;
  agents: Agent[];
  worksList?: Work[];
  workPreview: ReactNode;
  openWork: OpenWork;
  onOpenFile: (path: string) => void;
  onFillComposer: (text: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
}

function resolveAgentRuntimeWithFallback(
  msg: Message,
  agent?: Agent,
  runtimeMeta?: AgentRuntimeBadgeMeta,
) {
  const fallback = agent ? resolveFormattedAgentRuntime(agent) : null;
  return resolveMessageRuntime(msg.usage, agent, undefined, {
    line: runtimeMeta?.line ?? fallback?.fullText ?? "",
    modelBadge: runtimeMeta?.modelBadge ?? fallback?.modelShortLabel ?? (agent?.model?.trim() ?? ""),
    effortBadge: runtimeMeta?.effortBadge ?? fallback?.effortPart ?? "",
    effortTier: runtimeMeta ? runtimeMeta.effortTier : (fallback?.effortTier ?? null),
    effortOverridden: Boolean(runtimeMeta?.effortOverridden),
  });
}

export type MobileAgentMessageProps = MobileMessageSharedProps & {
  agent?: Agent;
  isLead: boolean;
  runtimeMeta?: AgentRuntimeBadgeMeta;
  worksById?: Map<string, Work>;
  approval?: Approval;
  copied: boolean;
  infoOpen: boolean;
  silentHint?: string;
  onToggleInfo: () => void;
  onCopyText: (text: string) => void;
  onResolveApproval: (
    approvalId: string,
    body: { decision: ApprovalResolveDecision; option?: string; reason?: string },
  ) => Promise<void>;
};

export function MobileAgentMessage(props: MobileAgentMessageProps) {
  const {
    msg, agent, isLead, runtimeMeta, topicId, agents, worksById, worksList, approval,
    copied, infoOpen, silentHint, workPreview, openWork, onToggleInfo, onCopyText,
    onResolveApproval, onOpenFile, onFillComposer, onOpenLightbox,
  } = props;
  const { L } = useI18n();
  const topicLinkCtx = useTopicLinkContext();
  const routing = parseProactiveRoutingNote(msg.routingNote, topicLinkCtx);
  const timelineBlocks = buildMessageTimeline(msg);
  const isWaitingFirstToken = msg.status === "streaming" && timelineBlocks.length === 0;
  const trailingBlock = timelineBlocks.length > 0 ? timelineBlocks[timelineBlocks.length - 1] : null;
  const hasLiveTrailingSteps = Boolean(
    msg.status === "streaming" && trailingBlock && trailingBlock.kind === "steps",
  );
  const msgRuntime = resolveAgentRuntimeWithFallback(msg, agent, runtimeMeta);
  const inTok = msg.usage?.inputTokens ?? 0;
  const outTok = msg.usage?.outputTokens ?? 0;
  const hasUsage = Boolean(msg.usage && (inTok || outTok));
  const hasMetaInfo = Boolean(msgRuntime.modelDetails.length || hasUsage);
  const agentWorkRefs = collectMessageWorkRefs(msg);

  const timeLabel = formatMsgTime(msg.createdAt);

  return (
    <article className="m-msg-agent" id={`msg-${msg.id}`}>
      <MobileAgentMessageHeader
        msg={msg} agent={agent} isLead={isLead} msgRuntime={msgRuntime}
        showSilenceInHead={msg.status === "streaming" && !isWaitingFirstToken && !hasLiveTrailingSteps}
        silentHint={silentHint}
      />
      {routing.plainNote && <div className="m-msg-route-note">{routing.plainNote}</div>}
      {routing.isProactive && routing.cue && (
        <div className="m-msg-route-note">
          {L("来自：", "From: ")}{routing.cue}
        </div>
      )}
      {isWaitingFirstToken && (
        <div className="m-msg-thinking">
          <WorkingIndicator size={12} />
          <span>
            {silentHint
              ? L(`正在思考… · ${silentHint}`, `Thinking… · ${silentHint}`)
              : L("正在思考…", "Thinking…")}
          </span>
        </div>
      )}
      <MobileAgentTimelineBlocks
        msg={msg} timelineBlocks={timelineBlocks} topicId={topicId} agents={agents}
        worksList={worksList} modelLine={formatDrawerModelLine(msgRuntime)} silentHint={silentHint}
        openWork={openWork} onOpenFile={onOpenFile} onFillComposer={onFillComposer}
        onOpenLightbox={onOpenLightbox}
      />
      {infoOpen && hasMetaInfo && (
        <div className="m-msg-info-strip">
          {msgRuntime.modelDetails.map((detail) => <span key={detail}>{detail}</span>)}
          {hasUsage && (
            <span>
              {L(
                `输入 ${inTok.toLocaleString()} · 输出 ${outTok.toLocaleString()} tokens`,
                `In ${inTok.toLocaleString()} · Out ${outTok.toLocaleString()} tokens`,
              )}
            </span>
          )}
        </div>
      )}
      {msg.status !== "streaming" && (
        <MobileCatMessageFooter
          hasCopyableBody={Boolean(msg.content?.trim())}
          hasMetaInfo={hasMetaInfo}
          copied={copied}
          infoOpen={infoOpen}
          onCopy={() => onCopyText(msg.content)}
          onToggleInfo={onToggleInfo}
        />
      )}
      {workPreview}
      {agentWorkRefs.length > 0 && (
        <div className="msg-work-list">
          {agentWorkRefs.map((wr) => (
            <MessageWorkCard
              key={`${wr.workId}-${wr.version}`}
              workRef={wr}
              work={worksById?.get(wr.workId)}
              onOpenWork={openWork}
            />
          ))}
        </div>
      )}
      {approval && (
        <InlineApprovalCard
          onFillComposer={onFillComposer}
          approval={approval}
          agents={agents}
          onResolve={onResolveApproval}
        />
      )}
      {msg.errorText && <div className="msg-error">{msg.errorText}</div>}
      {timeLabel && (
        <span className="m-swipe-time is-cat-head" aria-hidden="true">
          {timeLabel}
        </span>
      )}
    </article>
  );
}
