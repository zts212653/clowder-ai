import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { dshAuthHint } from "../lib/dshAuth";
import {
  ChevronRight,
  Clock,
  Compass,
  CornerDownRight,
  ExternalLink,
  LogIn,
  Users,
  Webhook,
} from "lucide-react";
import type {
  Agent,
  Approval,
  Message,
  Topic,
  Work,
  WorkCardRef,
} from "../lib/api";
import { isProactiveRoutingNote, parseProactiveRoutingNote } from "../lib/companionDisplay";
import { useI18n } from "../lib/i18n";
import { parseFriendEventTopicKey } from "../lib/friendDm";
import { humanizeCron } from "../lib/scheduleCron";
import { isSettled, type ReplyFoldMode } from "../lib/messageFold";
import {
  formatStepDuration,
  partitionAgentProcessBlocks,
  splitLeadingProcessBlocks,
  type AgentProcessSegment,
  type MessageTimelineBlock,
} from "../lib/messageTimeline";
import { AgentRuntimeBadges, getHarnessInfo, type resolveMessageRuntime } from "../ui/AgentAvatar";
import {
  formatFullTime,
  formatTime,
  MessageTime,
  SpawnedTopicLinks,
} from "./ChatTimelineRowParts";
import { CollapsibleMessageBody } from "./CollapsibleMessageBody";
import { useFileActions } from "../ui/FileContextMenu";
import { HandoffNotice } from "./HandoffNotice";
import type { HarnessLoginRequest } from "../ui/HarnessLoginModal";
import { InlineApprovalCard } from "./InlineApprovalCard";
import type { ApprovalResolver } from "./ChatTimelineContext";
import { MarkdownContent } from "./markdown/MarkdownContent";
import { MessageWorkCard, type OpenWork } from "../ui/MessageWorkCard";
import { useTopicLinkContext } from "../ui/TopicLinkContext";
import { ProcessSteps } from "./ProcessSteps";
import { isRichSystemMessageContent, RichSystemNotice } from "./RichSystemNotice";
import { SystemMessageNotice } from "./SystemMessageNotice";

export function AgentMessageHeader({
  m,
  ag,
  isLead,
  msgRuntime,
  isWaitingFirstToken,
  hasLiveTrailingSteps,
  silentHint,
  autoAllowBadge,
}: {
  m: Message;
  ag?: Agent;
  isLead: boolean;
  msgRuntime: ReturnType<typeof resolveMessageRuntime>;
  isWaitingFirstToken: boolean;
  hasLiveTrailingSteps: boolean;
  silentHint?: string;
  autoAllowBadge?: React.ReactNode;
}) {
  const { L } = useI18n();
  return (
    <div className="msg-agent-head">
      <div className="msg-agent-head-left">
        <span className="msg-author-group">
          <span className="msg-sender">{ag?.displayName ?? m.senderName ?? m.agentId}</span>
          {isLead && (
            <span
              className="msg-lead-icon"
              title={L("本话题统筹", "Topic Lead")}
              aria-label={L("本话题统筹", "Topic Lead")}
            >
              <Compass size={12} />
            </span>
          )}
        </span>
        <AgentRuntimeBadges msgRuntime={msgRuntime} />
        {autoAllowBadge}
        <MessageTime iso={m.createdAt} className="msg-meta" />
        {m.status === "streaming" &&
          !isWaitingFirstToken &&
          !hasLiveTrailingSteps &&
          silentHint && <span className="msg-meta msg-silent-meta">{silentHint}</span>}
        {isProactiveRoutingNote(m.routingNote) && (
          <span className="msg-proactive-pill">{L("主动", "Proactive")}</span>
        )}
        {m.status === "interrupted" && (
          <span className="msg-meta" style={{ color: "var(--amber)" }}>
            {L("已中断", "Interrupted")}
          </span>
        )}
      </div>
    </div>
  );
}

function AgentSteerBreak({
  block,
  onJumpToMessage,
}: {
  block: Extract<MessageTimelineBlock, { kind: "steer" }>;
  onJumpToMessage: (targetId: string) => void;
}) {
  const { L } = useI18n();
  const steerLabel = block.senderName
    ? L(`${block.senderName} 插话`, `${block.senderName} steered`)
    : L("中途插话", "Mid-turn steer");
  const content = (
    <>
      <CornerDownRight size={11.5} className="msg-steer-ico" />
      <span className="msg-steer-label">{steerLabel}</span>
      {block.preview && (
        <span className="msg-steer-preview">
          {L(`「${block.preview}」`, `"${block.preview}"`)}
        </span>
      )}
    </>
  );

  return (
    <div className="msg-steer-break">
      <span className="msg-steer-rule" aria-hidden="true" />
      {block.refMessageId ? (
        <button
          type="button"
          className="msg-steer-chip is-clickable"
          title={block.preview || steerLabel}
          onClick={() => onJumpToMessage(block.refMessageId!)}
        >
          {content}
        </button>
      ) : (
        <span className="msg-steer-chip" title={block.preview || steerLabel}>
          {content}
        </span>
      )}
      <span className="msg-steer-rule" aria-hidden="true" />
    </div>
  );
}

interface AgentTimelineBlocksProps {
  m: Message;
  timelineBlocks: MessageTimelineBlock[];
  topicId: string;
  agents: Agent[];
  works?: readonly Work[];
  drawerModelLine: string;
  silentHint?: string;
  agentStartMs?: number | null;
  replyFoldMode: ReplyFoldMode;
  firstUnreadView: boolean;
  searchHit: boolean;
  onToggleBody: () => void;
  onOpenFile: (fileRef: string) => void;
  onOpenWork: OpenWork;
  onFillComposer: (text: string) => void;
  onSendFromVisual: (text: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onJumpToMessage: (targetId: string) => void;
}

function AgentTimelineBlockItem({
  block,
  isTrailingBlock,
  props,
}: {
  block: MessageTimelineBlock;
  isTrailingBlock: boolean;
  props: AgentTimelineBlocksProps;
}) {
  const { m } = props;
  if (block.kind === "steps") {
    const blockLive = m.status === "streaming" && (isTrailingBlock || block.hasPendingTools);
    return (
      <ProcessSteps
        message={m}
        topicId={props.topicId}
        agents={props.agents}
        blockId={block.id}
        drawerModelLine={props.drawerModelLine}
        onOpenFile={props.onOpenFile}
        onOpenLightbox={props.onOpenLightbox}
        eventsOverride={block.events}
        includeLegacyThinking={block.includeLegacyThinking}
        streamingOverride={blockLive}
        hasBodyAfter={block.hasTrailingContent}
        showFooterMeta={block.isLastSteps}
        elapsedMs={block.elapsedMs}
        liveStartMs={blockLive ? (block.startMs ?? props.agentStartMs) : undefined}
        silentHint={blockLive ? props.silentHint : undefined}
      />
    );
  }
  if (block.kind === "steer") {
    return <AgentSteerBreak block={block} onJumpToMessage={props.onJumpToMessage} />;
  }
  const showCaret = m.status === "streaming" && isTrailingBlock;
  return (
    <div className={`msg-body${showCaret ? " is-streaming" : ""}`}>
      <MarkdownContent
        content={block.text}
        topicId={props.topicId}
        agents={props.agents}
        works={props.works}
        streaming={showCaret}
        onOpenFile={props.onOpenFile}
        onOpenWork={props.onOpenWork}
        onFillComposer={props.onFillComposer}
        onSendPrompt={props.onSendFromVisual}
        onOpenLightbox={props.onOpenLightbox}
      />
    </div>
  );
}

function AgentProcessFoldRegion({
  segment,
  searchHit,
  props,
}: {
  segment: Extract<AgentProcessSegment, { kind: "fold" }>;
  searchHit: boolean;
  props: AgentTimelineBlocksProps;
}) {
  const { L } = useI18n();
  const [open, setOpen] = useState(searchHit);
  const anchorRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    if (searchHit) setOpen(true);
  }, [searchHit]);

  const durationText = formatStepDuration(segment.elapsedMs);
  const tools = segment.toolCallCount > 0 ? L(` · ${segment.toolCallCount} 次工具调用`, ` · ${segment.toolCallCount} tool call${segment.toolCallCount === 1 ? "" : "s"}`) : "";
  const summaryText = open
    ? `${L(`收起过程 · ${segment.stepCount} 步`, `Hide process · ${segment.stepCount} steps`)}${tools}`
    : segment.earlierStreaming
      ? `${L(`已折叠前序 ${segment.stepCount} 步过程`, `Collapsed ${segment.stepCount} earlier steps`)}${tools}`
      : `${L(`已折叠 ${segment.stepCount} 步过程`, `Collapsed ${segment.stepCount} steps`)}${tools}`;

  return (
    <div className="msg-process-fold">
      <button
        ref={anchorRef}
        type="button"
        className="ps-summary"
        aria-expanded={open}
        onClick={() => {
          props.onToggleBody();
          setOpen((v) => !v);
        }}
      >
        <ChevronRight size={13} className={`ps-chev${open ? " is-open" : ""}`} />
        <span className="ps-summary-text">{summaryText}</span>
        {durationText && !segment.earlierStreaming && <span className="ps-summary-meta">{durationText}</span>}
      </button>
      {open && (
        <div className="msg-process-expanded">
          {segment.blocks.map((block) => (
            <AgentTimelineBlockItem key={block.id} block={block} isTrailingBlock={false} props={props} />
          ))}
          <button
            type="button"
            className="ps-summary msg-process-tail-collapse"
            onClick={() => {
              props.onToggleBody();
              setOpen(false);
              anchorRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
            }}
          >
            <ChevronRight size={13} className="ps-chev is-collapse" />
            <span className="ps-summary-text">
              {L(`收起过程（共 ${segment.stepCount} 步，回到摘要）`, `Hide process (${segment.stepCount} steps, back to summary)`)}
            </span>
          </button>
        </div>
      )}
    </div>
  );
}

export function AgentTimelineBlocks(props: AgentTimelineBlocksProps) {
  const { m, timelineBlocks } = props;
  const lastBlockIdx = timelineBlocks.length - 1;
  const segments = useMemo(
    () =>
      partitionAgentProcessBlocks(timelineBlocks, {
        streaming: m.status === "streaming",
        interrupted: m.status === "interrupted",
        hasError: Boolean(m.errorText),
      }),
    [timelineBlocks, m.status, m.errorText],
  );
  const hasFold = segments.some((s) => s.kind === "fold");
  const wrapBody = (node: React.ReactNode, foldText?: string) =>
    m.senderType === "agent" ? (
      <CollapsibleMessageBody
        blockKey={m.id}
        foldText={foldText}
        foldMode={props.replyFoldMode}
        settled={isSettled(m.status)}
        streaming={m.status === "streaming"}
        firstView={props.firstUnreadView}
        searchHit={props.searchHit}
        onToggle={props.onToggleBody}
      >
        {node}
      </CollapsibleMessageBody>
    ) : (
      node
    );

  if (hasFold) {
    const lastSeg = segments[segments.length - 1];
    const hasTailText = m.senderType === "agent" && segments.length > 1 && lastSeg?.kind === "block" && lastSeg.block.kind === "text";
    const headSegments = hasTailText ? segments.slice(0, -1) : segments;
    const tailTextBlock = hasTailText && lastSeg?.kind === "block" ? lastSeg.block : null;

    return (
      <>
        {headSegments.map((seg) =>
          seg.kind === "fold" ? (
            <AgentProcessFoldRegion key={seg.id} segment={seg} searchHit={props.searchHit} props={props} />
          ) : (
            <AgentTimelineBlockItem key={seg.block.id} block={seg.block} isTrailingBlock={seg.originalIndex === lastBlockIdx} props={props} />
          ),
        )}
        {tailTextBlock && wrapBody(
          <AgentTimelineBlockItem block={tailTextBlock} isTrailingBlock props={props} />,
          tailTextBlock.kind === "text" ? tailTextBlock.text : undefined,
        )}
      </>
    );
  }

  const { leading, body } = splitLeadingProcessBlocks(timelineBlocks);
  return (
    <>
      {leading.map((block, idx) => (
        <AgentTimelineBlockItem key={block.id} block={block} isTrailingBlock={idx === lastBlockIdx} props={props} />
      ))}
      {body.length > 0 &&
        wrapBody(
          <>
            {body.map((block, idx) => (
              <AgentTimelineBlockItem key={block.id} block={block} isTrailingBlock={leading.length + idx === lastBlockIdx} props={props} />
            ))}
          </>,
          body.length === 1 && body[0].kind === "text" ? body[0].text : undefined,
        )}
    </>
  );
}

function AgentErrorBanner({
  errorText,
  isAuthError,
  ag,
  topicId,
  canRequestLogin,
  onRequestHarnessLogin,
}: {
  errorText: string;
  isAuthError: boolean;
  ag?: Agent;
  topicId: string;
  canRequestLogin: boolean;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="msg-error">
      <span className="msg-error-text">{errorText.includes("model switch failed") ? L("切换模型失败，本轮未发送", "Model switch failed. Message not sent.") + " · " : ""}{errorText}</span>
      {canRequestLogin && onRequestHarnessLogin && ag && !errorText.includes("model switch failed") && isAuthError && (
        <button
          type="button"
          className="msg-error-login-btn"
          onClick={() =>
            onRequestHarnessLogin({
              adapter: ag.adapter,
              topicId,
              agentId: ag.id,
              agentName: ag.displayName,
              reason: ag.adapter === "deepseek" ? dshAuthHint(errorText, L) : L(
                `${ag.displayName} 未登录或登录已过期`,
                `${ag.displayName} is not signed in or credentials expired`,
              ),
            })
          }
        >
          <LogIn size={12} />
          <span>
            {L(
              `${ag.adapter === "deepseek" ? "去配置" : "去登录"} ${getHarnessInfo(ag.adapter).label}`,
              `${ag.adapter === "deepseek" ? "Configure" : "Sign in to"} ${getHarnessInfo(ag.adapter).label}`,
            )}
          </span>
        </button>
      )}
    </div>
  );
}

export interface AgentMessageExtrasProps {
  m: Message;
  ag?: Agent;
  workRefs: WorkCardRef[];
  topicId: string;
  agents: Agent[];
  mentionAgents?: Agent[];
  agentMap: Map<string, Agent>;
  works?: readonly Work[];
  worksById?: Map<string, Work>;
  approval?: Approval;
  canRequestLogin: boolean;
  isAuthError: boolean;
  spawnedTopics?: Topic[];
  onOpenFile: (fileRef: string) => void;
  onOpenWork: OpenWork;
  onFillComposer: (text: string) => void;
  onSendFromVisual: (text: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onToggleBody: () => void;
  onResolveApproval?: ApprovalResolver;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  onSelectTopic?: (topicId: string) => void;
}

export function AgentMessageAttachmentsAndErrors(props: AgentMessageExtrasProps) {
  const { L } = useI18n();
  const { m, workRefs } = props;
  return (
    <>
      {workRefs.length > 0 && (
        <div className="msg-work-list">
          {workRefs.map((wr) => (
            <MessageWorkCard
              key={wr.workId}
              workRef={wr}
              work={props.worksById?.get(wr.workId)}
              onOpenWork={props.onOpenWork}
            />
          ))}
        </div>
      )}
      {props.approval && props.onResolveApproval && (
        <InlineApprovalCard
          onOpenWork={props.onOpenWork}
          onFillComposer={props.onFillComposer}
          approval={props.approval}
          agents={props.agents}
          onResolve={props.onResolveApproval}
        />
      )}
      {m.pingReason && (
        <div className="ping-note">
          <span>{L(`@了你：${m.pingReason}`, `Pinged you: ${m.pingReason}`)}</span>
        </div>
      )}
      {m.action && (
        <HandoffNotice
          action={m.action}
          messageStatus={m.status}
          agentMap={props.agentMap}
          topicId={props.topicId}
          agents={props.mentionAgents ?? props.agents}
          works={props.works}
          onOpenFile={props.onOpenFile}
          onOpenWork={props.onOpenWork}
          onFillComposer={props.onFillComposer}
          onSendPrompt={props.onSendFromVisual}
          onOpenLightbox={props.onOpenLightbox}
          onToggle={props.onToggleBody}
        />
      )}
      {m.errorText && (
        <AgentErrorBanner
          errorText={m.errorText}
          isAuthError={props.isAuthError}
          ag={props.ag}
          topicId={props.topicId}
          canRequestLogin={props.canRequestLogin}
          onRequestHarnessLogin={props.onRequestHarnessLogin}
        />
      )}
      <SpawnedTopicLinks topics={props.spawnedTopics} onSelectTopic={props.onSelectTopic} />
    </>
  );
}

export function AgentMessageReplyAndNotes({
  m,
  showReplyRef,
  triggerMsg,
  replyRefLabel,
  onJumpToMessage,
}: {
  m: Message;
  showReplyRef: boolean;
  triggerMsg?: Message;
  replyRefLabel: string;
  onJumpToMessage: (targetId: string) => void;
}) {
  const { L } = useI18n();
  const topicLinkCtx = useTopicLinkContext();
  const routing = parseProactiveRoutingNote(m.routingNote, topicLinkCtx);
  return (
    <>
      {showReplyRef && triggerMsg && (
        <button
          type="button"
          className="msg-reply-ref"
          title={triggerMsg.content}
          onClick={() => onJumpToMessage(triggerMsg.id)}
        >
          <CornerDownRight size={11.5} className="msg-reply-ref-icon" />
          <span className="msg-reply-ref-text">{replyRefLabel}</span>
        </button>
      )}
      {routing.plainNote && (
        <div className="msg-route-note">{routing.plainNote}</div>
      )}
      {routing.isProactive && routing.cue && (
        <div className="msg-proactive-cue">
          {L("来自：", "From: ")}{routing.cue}
        </div>
      )}
    </>
  );
}

export function EventMessageRow({
  m,
  topicId,
  agents,
  works,
  isHighlighted,
  onOpenFile,
  onOpenWork,
  onOpenLightbox,
}: {
  m: Message;
  topicId: string;
  agents: Agent[];
  works?: readonly Work[];
  isHighlighted: boolean;
  onOpenFile: (fileRef: string) => void;
  onOpenWork: OpenWork;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
}) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  const isFriendMsg = m.eventMeta?.eventType === "friend_message";
  const friendKey = isFriendMsg ? parseFriendEventTopicKey(m.eventMeta?.topicKey) : null;
  const isFriendHumanDirect = Boolean(friendKey && friendKey.src === "human");
  const isFriendDirectReply = Boolean(friendKey && friendKey.reply === "direct");
  const srcLabel =
    m.eventMeta?.sourceName || m.eventMeta?.sourceId || m.senderName || L("外部事件", "External Event");
  const evType = isFriendMsg
    ? isFriendHumanDirect
      ? L("好友本人直传", "Direct from Friend")
      : L("外部好友猫", "Cat Friend")
    : m.eventMeta?.eventType;
  const evUrl = m.eventMeta?.url;

  return (
    <article
      className={`msg-event${isHighlighted ? " is-jump-highlight" : ""}`}
      id={`msg-${m.id}`}
      data-scroll-anchor={m.id}
    >
      <div className="msg-event-head">
        <span className="msg-event-badge">
          {isFriendMsg ? <Users size={12} /> : <Webhook size={12} />}
          <span>{srcLabel}</span>
        </span>
        {evType && (
          <span className={`msg-event-type${isFriendHumanDirect ? " is-human-direct" : ""}`}>
            {evType}
          </span>
        )}
        {m.eventMeta?.local && <span className="msg-event-tag">{L("本机", "Local")}</span>}
        {evUrl && (
          <a
            className="msg-event-link"
            href={evUrl}
            target="_blank"
            rel="noreferrer"
            title={L(`${evUrl}（右键更多操作）`, `${evUrl} (right-click for more)`)}
            onContextMenu={(e) => {
              fileActions?.openLinkContextMenu(e, {
                url: evUrl,
                label: L("来源链接", "Source link"),
              });
            }}
          >
            <span>{L("来源链接", "Source link")}</span>
            <ExternalLink size={11} />
          </a>
        )}
        <MessageTime iso={m.createdAt} className="msg-event-time" />
      </div>
      {m.content && (
        <div className="msg-event-body">
          <MarkdownContent
            content={m.content}
            topicId={topicId}
            agents={agents}
            works={works}
            compact
            untrusted={!m.eventMeta?.local}
            onOpenFile={onOpenFile}
            onOpenWork={onOpenWork}
            onOpenLightbox={onOpenLightbox}
          />
        </div>
      )}
      {m.routingNote && <div className="msg-event-note">{m.routingNote}</div>}
      {isFriendDirectReply && (
        <div className="msg-event-note">
          {L("直传回信 · 本机猫未自动介入", "Direct reply · local cat stayed quiet")}
        </div>
      )}
    </article>
  );
}

export function ScheduleMessageRow({
  m,
  topicId,
  agents,
  works,
  isHighlighted,
  onOpenFile,
  onOpenWork,
  onOpenLightbox,
}: {
  m: Message;
  topicId: string;
  agents: Agent[];
  works?: readonly Work[];
  isHighlighted: boolean;
  onOpenFile: (fileRef: string) => void;
  onOpenWork: OpenWork;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const schedName = m.scheduleMeta?.scheduleName || m.senderName || L("定时任务", "Schedule");
  return (
    <article
      className={`msg-event${isHighlighted ? " is-jump-highlight" : ""}`}
      id={`msg-${m.id}`}
      data-scroll-anchor={m.id}
    >
      <div className="msg-event-head">
        <span className="msg-event-badge">
          <Clock size={12} />
          <span>{L("定时任务", "Schedule")} · {schedName}</span>
        </span>
        {m.scheduleMeta?.cronExpr && (
          <span className="msg-event-type" title={m.scheduleMeta.cronExpr}>
            {humanizeCron(m.scheduleMeta.cronExpr, resolvedLocale)}
          </span>
        )}
        {m.scheduleMeta?.manual && <span className="msg-event-tag">{L("手动触发", "Manual")}</span>}
        <MessageTime iso={m.createdAt} className="msg-event-time" />
      </div>
      {m.content && (
        <div className="msg-event-body">
          <MarkdownContent
            content={m.content}
            topicId={topicId}
            agents={agents}
            works={works}
            compact
            onOpenFile={onOpenFile}
            onOpenWork={onOpenWork}
            onOpenLightbox={onOpenLightbox}
          />
        </div>
      )}
      {m.scheduleMeta?.checkOutput && (
        <details className="msg-sched-check">
          <summary>
            {L(
              `前置检查输出（${m.scheduleMeta.checkOutput.split("\n").length} 行）`,
              `Pre-check output (${m.scheduleMeta.checkOutput.split("\n").length} lines)`,
            )}
          </summary>
          <pre className="msg-sched-check-pre">{m.scheduleMeta.checkOutput}</pre>
        </details>
      )}
      {m.routingNote && <div className="msg-event-note">{m.routingNote}</div>}
    </article>
  );
}

export function SystemMessageRow({
  m,
  workRefs,
  topicId,
  agents,
  mentionAgents,
  agentMap,
  works,
  worksById,
  isHighlighted,
  onOpenFile,
  onFillComposer,
  onOpenWork,
  onOpenLightbox,
  onJumpToMessage,
  approval,
  onResolveApproval,
}: {
  m: Message;
  workRefs: WorkCardRef[];
  topicId: string;
  agents: Agent[];
  mentionAgents?: Agent[];
  agentMap: Map<string, Agent>;
  works?: readonly Work[];
  worksById?: Map<string, Work>;
  isHighlighted: boolean;
  onOpenFile: (fileRef: string) => void;
  onFillComposer: (text: string) => void;
  onOpenWork: OpenWork;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onJumpToMessage?: (targetId: string) => void;
  approval?: Approval;
  onResolveApproval?: ApprovalResolver;
}) {
  const { L, resolvedLocale } = useI18n();
  const publisherName =
    (m.agentId ? agentMap.get(m.agentId)?.displayName : undefined) || m.senderName || "";
  return (
    <div
      className={`msg-block${isHighlighted ? " is-jump-highlight" : ""}`}
      id={`msg-${m.id}`}
      data-scroll-anchor={m.id}
    >
      {m.content &&
        (isRichSystemMessageContent(m.content) ? (
          <RichSystemNotice
            content={m.content}
            label={m.senderName || L("系统通知", "System")}
            timeText={formatTime(m.createdAt, new Date(), resolvedLocale)}
            timeTitle={formatFullTime(m.createdAt, resolvedLocale)}
            timeIso={m.createdAt}
            topicId={topicId}
            agents={mentionAgents ?? agents}
            works={works}
            onOpenFile={onOpenFile}
            onOpenWork={onOpenWork}
            onOpenLightbox={onOpenLightbox}
          />
        ) : (
          <SystemMessageNotice
            content={m.content}
            triggerMessageId={m.triggerMessageId}
            onJumpToMessage={onJumpToMessage}
          />
        ))}
      {workRefs.length > 0 && (
        <div className="msg-work-list">
          {workRefs.map((wr) => (
            <MessageWorkCard
              key={wr.workId}
              workRef={wr}
              work={worksById?.get(wr.workId)}
              publisherName={publisherName}
              onOpenWork={onOpenWork}
            />
          ))}
        </div>
      )}
      {approval && onResolveApproval && (
        <InlineApprovalCard
          onOpenWork={onOpenWork}
          onFillComposer={onFillComposer}
          approval={approval}
          agents={agents}
          onResolve={onResolveApproval}
        />
      )}
    </div>
  );
}
