import { CornerUpLeft, Info } from "lucide-react";
import { Suspense, lazy, memo, useLayoutEffect, useRef, useState } from "react";

const FriendGlassBoxRow = lazy(() =>
  import("./FriendTimelineRows").then((m) => ({ default: m.FriendGlassBoxRow })),
);
import {
  isAutoAuthorizedGroupReply,
  type ActiveAgentState,
  type Approval,
  type Message,
  type Topic,
  type WorkCardRef,
} from "../lib/api";
import { extractFriendDeviceId } from "../lib/friendDm";
import { AutoAllowWarningBadge } from "../ui/AutoAllowWarningBadge";
import { MessageQuoteBar } from "../ui/MessageQuoteBar";
import { resolveAgentLastEventMs } from "../lib/agentSilence";
import { resolveAgentStartMs } from "../lib/liveElapsed";
import { isAuthErrorText } from "../lib/authError";
import { useI18n } from "../lib/i18n";
import {
  classifyTimelineMessage,
  type TimelineItem,
} from "../lib/messagePresentation";
import { resolveMessageMentionHandle } from "../lib/messageContextMenu";
import { buildMessageTimeline } from "../lib/messageTimeline";
import { formatDrawerModelLine } from "../lib/topicEffort";
import { useAgentSilenceHint } from "../lib/useAgentSilenceHint";
import { hasPendingScheduleWait } from "../lib/processStepsModel";
import {
  AVATAR_SIZE,
  AgentAvatar,
  resolveFormattedAgentRuntime,
  resolveMessageRuntime,
} from "../ui/AgentAvatar";
import {
  useTimelineActions,
  useTimelineEnv,
  type AgentRuntimeMeta,
  type TimelineActions,
  type TimelineEnv,
} from "./ChatTimelineContext";
import {
  AgentMessageAttachmentsAndErrors,
  AgentMessageHeader,
  AgentMessageReplyAndNotes,
  AgentTimelineBlocks,
  EventMessageRow,
  ScheduleMessageRow,
  SystemMessageRow,
} from "./ChatTimelineAgentParts";
import { GroupSpeakerRow, MessageCopyAndSpawnButtons } from "./ChatTimelineGroupRow";
import "./ChatTimelineRow.css";
import {
  resolveReplyRefInfo,
  SpeakerMention,
  type SpeakerMentionState,
  UserMessageRow,
} from "./ChatTimelineRowParts";
import { WaitingDots } from "../ui/WorkingIndicator";

export type { TimelineItem };

function MessageInfo({ className, children }: { className: string; children: React.ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const wrap = ref.current;
    const pop = wrap?.querySelector<HTMLElement>(".msg-info-pop");
    const timeline = wrap?.closest(".timeline");
    if (!open || !wrap || !pop || !timeline) return;
    const position = () => {
      // Read all layout geometry before mutating styles to avoid forced synchronous reflow on scroll.
      const bounds = timeline.getBoundingClientRect();
      const anchor = wrap.getBoundingClientRect();
      const popWidth = pop.offsetWidth;
      const popHeight = pop.offsetHeight;

      const maxWidthPx = Math.max(120, Math.min(380, bounds.width - 40));
      const nextMaxWidth = maxWidthPx + "px";
      const effectivePopWidth = Math.min(popWidth, maxWidthPx);
      const left = Math.max(
        bounds.left + 20,
        Math.min(anchor.left, bounds.right - 20 - effectivePopWidth),
      );
      const nextLeft = left - anchor.left + "px";
      const nextBelow = anchor.top - bounds.top < popHeight + 10;

      if (pop.style.maxWidth !== nextMaxWidth) pop.style.maxWidth = nextMaxWidth;
      if (pop.style.left !== nextLeft) pop.style.left = nextLeft;
      pop.classList.toggle("is-below", nextBelow);
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(timeline);
    observer.observe(pop);
    timeline.addEventListener("scroll", position, { passive: true });
    return () => {
      observer.disconnect();
      timeline.removeEventListener("scroll", position);
    };
  }, [open]);

  return (
    <span
      ref={ref}
      className={className}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={(e) => setOpen(e.currentTarget.matches(":focus-within"))}
      onFocus={() => setOpen(true)}
      onBlur={(e) => setOpen(e.currentTarget.matches(":hover"))}
    >
      {children}
    </span>
  );
}

function AgentMessageFooter({
  m,
  isCopied,
  hasMetaInfo,
  modelDetails,
  hasUsage,
  inTok,
  outTok,
  onCopyContent,
  onQuoteMessage,
  onSpawnFromMessage,
  onBringBackToChat,
}: {
  m: Message;
  isCopied: boolean;
  hasMetaInfo: boolean;
  modelDetails: string[];
  hasUsage: boolean;
  inTok: number;
  outTok: number;
  onCopyContent: (msgId: string, text: string) => void;
  onQuoteMessage?: (message: Message) => void;
  onSpawnFromMessage?: (message: Message) => void;
  onBringBackToChat?: (message: Message) => void;
}) {
  const { L } = useI18n();
  const canBringBack = Boolean(onBringBackToChat && m.content.trim());
  const hasFooterActions =
    m.status !== "streaming" &&
    (hasMetaInfo || Boolean(m.content) || Boolean(onQuoteMessage) || Boolean(onSpawnFromMessage) || canBringBack);
  if (!hasFooterActions) return null;

  return (
    <div className="msg-footer">
      <div className="msg-footer-actions">
        {canBringBack && onBringBackToChat && (
          <button
            type="button"
            className="msg-bring-back-btn"
            title={L("填入左侧聊天输入框草稿（核对后手动发送）", "Fill left chat draft (review before sending)")}
            onClick={() => onBringBackToChat(m)}
          >
            <CornerUpLeft size={12.5} strokeWidth={1.9} />
            <span>{L("填入左侧聊天", "Send to chat draft")}</span>
          </button>
        )}
        <MessageCopyAndSpawnButtons
          m={m}
          isCopied={isCopied}
          copyLabel={L("复制回复", "Copy reply")}
          onCopyContent={onCopyContent}
          onQuoteMessage={onQuoteMessage}
          onSpawnFromMessage={onSpawnFromMessage}
        />
        {hasMetaInfo && (
          <MessageInfo className="msg-info-wrap">
            <button
              type="button"
              className="icon-btn is-sm msg-icon-btn"
              aria-label={L("查看模型与用量", "Model & usage info")}
            >
              <Info size={13} />
            </button>
            <span className="msg-info-pop" role="tooltip">
              {modelDetails.map((detail) => <span key={detail}>{detail}</span>)}
              {hasUsage && (
                <span>
                  {L(
                    `输入 ${inTok.toLocaleString()} · 输出 ${outTok.toLocaleString()} tokens`,
                    `In ${inTok.toLocaleString()} · Out ${outTok.toLocaleString()} tokens`,
                  )}
                </span>
              )}
            </span>
          </MessageInfo>
        )}
      </div>
    </div>
  );
}

export interface TimelineMessageRowProps {
  message: Message;
  workRefs?: WorkCardRef[];
  runtimeMeta?: AgentRuntimeMeta;
  agentRuntimeState?: ActiveAgentState;
  triggerMsg?: Message;
  directlyFollowsTrigger: boolean;
  isLead: boolean;
  isHighlighted: boolean;
  isCopied: boolean;
  searchHit: boolean;
  firstUnreadView?: boolean;
  approval?: Approval;
  spawnedTopics?: Topic[];
  humanDirectAlreadyResent?: boolean;
  quoteTargetId?: string | null;
}

function resolveAgentMessageDisplay(
  props: TimelineMessageRowProps,
  env: TimelineEnv,
  L: (zh: string, en: string) => string,
) {
  const m = props.message;
  const ag = m.agentId ? env.agentMap.get(m.agentId) : undefined;
  const timelineBlocks = buildMessageTimeline(m);
  const isWaitingFirstToken = m.status === "streaming" && timelineBlocks.length === 0;
  const trailingBlock = timelineBlocks.length > 0 ? timelineBlocks[timelineBlocks.length - 1] : null;
  const hasLiveTrailingSteps = Boolean(
    m.status === "streaming" && trailingBlock && trailingBlock.kind === "steps",
  );
  const inTok = m.usage?.inputTokens ?? 0;
  const outTok = m.usage?.outputTokens ?? 0;
  const hasUsage = Boolean(m.usage && (inTok || outTok));
  const fallbackRuntime = ag ? resolveFormattedAgentRuntime(ag) : null;
  const meta = props.runtimeMeta;
  const msgRuntime = resolveMessageRuntime(m.usage, ag, undefined, {
    line: meta?.line ?? fallbackRuntime?.fullText ?? "",
    modelBadge: meta?.modelBadge ?? fallbackRuntime?.modelShortLabel ?? (ag?.model?.trim() ?? ""),
    effortBadge: meta?.effortBadge ?? fallbackRuntime?.effortPart ?? "",
    effortTier:
      meta?.effortTier !== undefined ? meta.effortTier : (fallbackRuntime?.effortTier ?? null),
    effortOverridden: Boolean(meta?.effortOverridden),
    effortTitle: meta?.effortTitle ?? fallbackRuntime?.effortTitle ?? "",
  });
  const drawerModelLine = formatDrawerModelLine(msgRuntime);
  const { showReplyRef, replyRefLabel } = resolveReplyRefInfo(
    m,
    props.triggerMsg,
    props.directlyFollowsTrigger,
    env.agentMap,
    L,
  );
  return {
    ag,
    timelineBlocks,
    isWaitingFirstToken,
    hasLiveTrailingSteps,
    inTok,
    outTok,
    hasUsage,
    msgRuntime,
    drawerModelLine,
    showReplyRef,
    replyRefLabel,
  };
}

function buildFallbackAgentAvatar(m: Message) {
  return {
    displayName: m.senderName ?? m.agentId ?? "Agent",
    name: m.agentId ?? "agent",
    avatar: "",
    color: "#2383e2",
    adapter: "claude" as const,
  };
}

function AgentMessageTail({
  props,
  env,
  actions,
  view,
  silentHint,
}: {
  props: TimelineMessageRowProps;
  env: TimelineEnv;
  actions: TimelineActions;
  view: ReturnType<typeof resolveAgentMessageDisplay>;
  silentHint?: string;
}) {
  const { L } = useI18n();
  const m = props.message;
  return (
    <>
      <AgentMessageFooter
        m={m}
        isCopied={props.isCopied}
        hasMetaInfo={Boolean(view.msgRuntime.modelDetails.length || view.hasUsage)}
        modelDetails={view.msgRuntime.modelDetails}
        hasUsage={view.hasUsage}
        inTok={view.inTok}
        outTok={view.outTok}
        onCopyContent={actions.onCopyContent}
        onQuoteMessage={env.canQuoteMessage ? actions.onQuoteMessage : undefined}
        onSpawnFromMessage={env.canSpawnFromMessage ? actions.onSpawnFromMessage : undefined}
        onBringBackToChat={env.canBringBackToChat ? actions.onBringBackToChat : undefined}
      />
      {view.isWaitingFirstToken && (
        <WaitingDots label={L("正在生成回复", "Generating reply")}>
          {silentHint && <span className="msg-wait-silent">{silentHint}</span>}
        </WaitingDots>
      )}
      <AgentMessageAttachmentsAndErrors
        m={m}
        ag={view.ag}
        workRefs={props.workRefs ?? []}
        topicId={env.topicId}
        agents={env.agents}
        mentionAgents={env.mentionAgents}
        agentMap={env.agentMap}
        works={env.works}
        worksById={props.workRefs ? env.worksById : undefined}
        approval={props.approval}
        canRequestLogin={env.canRequestLogin}
        isAuthError={Boolean(m.errorText && isAuthErrorText(m.errorText))}
        spawnedTopics={props.spawnedTopics}
        onOpenFile={actions.onOpenFile}
        onOpenWork={actions.onOpenWork}
        onFillComposer={actions.onFillComposer}
        onSendFromVisual={actions.onSendFromVisual}
        onOpenLightbox={actions.onOpenLightbox}
        onToggleBody={actions.onToggleBody}
        onResolveApproval={env.canResolveApproval ? actions.onResolveApproval : undefined}
        onRequestHarnessLogin={env.canRequestLogin ? actions.onRequestHarnessLogin : undefined}
        onSelectTopic={env.canSelectTopic ? actions.onSelectTopic : undefined}
      />
    </>
  );
}

function AgentMessageRow({
  props,
  env,
  actions,
  silentHint,
  agentStartMs,
  mention,
}: {
  props: TimelineMessageRowProps;
  env: TimelineEnv;
  actions: TimelineActions;
  silentHint?: string;
  agentStartMs: number | null;
  mention: SpeakerMentionState;
}) {
  const { L } = useI18n();
  const m = props.message;
  const view = resolveAgentMessageDisplay(props, env, L);

  return (
    <article
      className={`msg-agent-row${props.isHighlighted ? " is-jump-highlight" : ""}`}
      style={view.ag?.color
        ? { "--agent-accent": view.ag.color } as React.CSSProperties
        : undefined}
      id={`msg-${m.id}`}
      data-scroll-anchor={m.id}
    >
      <SpeakerMention
        part="avatar"
        mention={mention}
        onMention={actions.onMentionGroupMember}
      >
        <AgentAvatar
          agent={view.ag ?? buildFallbackAgentAvatar(m)}
          cornerAdapter={m.usage?.adapter}
          size={AVATAR_SIZE.message}
          showHarnessCorner
        />
      </SpeakerMention>
      <div className="msg-agent-col">
        <AgentMessageHeader
          m={m}
          sender={
            <SpeakerMention
              part="name"
              mention={mention}
              onMention={actions.onMentionGroupMember}
            >
              {view.ag?.displayName ?? m.senderName ?? m.agentId}
            </SpeakerMention>
          }
          isLead={props.isLead}
          msgRuntime={view.msgRuntime}
          isWaitingFirstToken={view.isWaitingFirstToken}
          hasLiveTrailingSteps={view.hasLiveTrailingSteps}
          silentHint={silentHint}
          agentStartMs={agentStartMs}
          autoAllowBadge={
            isAutoAuthorizedGroupReply(m) ? (
              <AutoAllowWarningBadge
                kind={env.activeGroup?.isDirect ? "direct" : "group"}
                alreadyTightened={env.activeGroup?.wakePolicy === "confirm"}
                onTighten={
                  env.activeGroup && env.canTightenGroupWakePolicy
                    ? () => actions.onTightenGroupWakePolicy(env.activeGroup!.id)
                    : undefined
                }
                onOpenSettings={
                  env.canOpenGroupSafetySettings ? actions.onOpenGroupSafetySettings : undefined
                }
              />
            ) : undefined
          }
        />
        <AgentMessageReplyAndNotes
          m={m}
          showReplyRef={view.showReplyRef}
          triggerMsg={props.triggerMsg}
          replyRefLabel={view.replyRefLabel}
          onJumpToMessage={actions.onJumpToMessage}
        />
        {m.quote && (
          <MessageQuoteBar
            variant="message"
            quote={m.quote}
            groupMembers={env.groupMembers}
            onJump={
              props.quoteTargetId
                ? () => actions.onJumpToMessage(props.quoteTargetId!)
                : undefined
            }
          />
        )}
        <AgentTimelineBlocks
          m={m}
          timelineBlocks={view.timelineBlocks}
          topicId={env.topicId}
          agents={env.mentionAgents}
          works={env.works}
          drawerModelLine={view.drawerModelLine}
          silentHint={silentHint}
          agentStartMs={agentStartMs}
          replyFoldMode={env.replyFoldMode}
          firstUnreadView={Boolean(props.firstUnreadView)}
          searchHit={props.searchHit}
          onToggleBody={actions.onToggleBody}
          onOpenFile={actions.onOpenFile}
          onOpenWork={actions.onOpenWork}
          onFillComposer={actions.onFillComposer}
          onSendFromVisual={actions.onSendFromVisual}
          onOpenLightbox={actions.onOpenLightbox}
          onJumpToMessage={actions.onJumpToMessage}
        />
        <AgentMessageTail
          props={props}
          env={env}
          actions={actions}
          view={view}
          silentHint={silentHint}
        />
      </div>
    </article>
  );
}

const EMPTY_MODEL_DETAILS: string[] = [];

export const TimelineMessageRow = memo(function TimelineMessageRow(props: TimelineMessageRowProps) {
  const { L, resolvedLocale } = useI18n();
  const env = useTimelineEnv();
  const actions = useTimelineActions();
  const m = props.message;
  const classified = classifyTimelineMessage(m, {
    agentMap: env.agentMap,
    topicExternalKey: env.topicExternalKey,
    groupMembers: env.groupMembers,
    locale: resolvedLocale,
  });
  const group = env.canMentionGroupMember ? env.activeGroup : null;
  const mentionHandle = group ? resolveMessageMentionHandle(classified, m, env) : "";
  const isCat = classified.kind === "group_cat" || classified.kind === "agent";
  const mention: SpeakerMentionState = {
    handle: mentionHandle,
    blocked: !group || mentionHandle || !isCat
      ? ""
      : group.isDirect
        ? L("这只猫不在对话内", "This cat isn't in the chat")
        : L("这只猫不在群聊内", "This cat isn't in the group"),
  };
  const isAgentStreaming = classified.kind === "agent" && m.status === "streaming";
  const agentLastEventMs = isAgentStreaming
    ? resolveAgentLastEventMs(props.agentRuntimeState, m)
    : null;
  const agentStartMs = isAgentStreaming
    ? resolveAgentStartMs(props.agentRuntimeState, m)
    : null;
  const isScheduleWaiting = isAgentStreaming && hasPendingScheduleWait(m.toolEvents);
  const silentHint = useAgentSilenceHint(isAgentStreaming && !isScheduleWaiting, agentLastEventMs);

  if (classified.kind === "friend_glass") {
    const friendDevId = extractFriendDeviceId(m);
    const friendReplyPolicy = friendDevId
      ? env.friendsById?.get(friendDevId)?.replyPolicy
      : undefined;
    return (
      <Suspense fallback={null}>
        <FriendGlassBoxRow
          m={m}
          topicId={env.topicId}
          agents={env.mentionAgents}
          agentMap={env.agentMap}
          isHighlighted={props.isHighlighted}
          friendReplyPolicy={friendReplyPolicy}
          onTightenFriendPolicy={
            env.canTightenFriendPolicy ? actions.onTightenFriendPolicy : undefined
          }
          onOpenFile={actions.onOpenFile}
          onOpenWork={actions.onOpenWork}
          onOpenLightbox={actions.onOpenLightbox}
          onFillComposer={actions.onFillComposer}
        />
      </Suspense>
    );
  }

  if (classified.kind === "user") {
    return (
      <UserMessageRow
        m={m}
        topicId={env.topicId}
        agents={env.mentionAgents}
        works={env.works}
        groupMembers={env.groupMembers}
        quoteTargetId={props.quoteTargetId}
        isHighlighted={props.isHighlighted}
        isCopied={props.isCopied}
        onOpenFile={actions.onOpenFile}
        onOpenWork={actions.onOpenWork}
        onOpenLightbox={actions.onOpenLightbox}
        onCopyContent={actions.onCopyContent}
        onCopyUserMessage={actions.onCopyUserMessage}
        onReuseUserMessage={actions.onReuseUserMessage}
        onQuoteMessage={env.canQuoteMessage ? actions.onQuoteMessage : undefined}
        onJumpToMessage={actions.onJumpToMessage}
        spawnedTopics={props.spawnedTopics}
        onSpawnFromMessage={env.canSpawnFromMessage ? actions.onSpawnFromMessage : undefined}
        onSelectTopic={env.canSelectTopic ? actions.onSelectTopic : undefined}
        humanDirectAlreadyResent={props.humanDirectAlreadyResent}
      />
    );
  }
  if (classified.kind === "dispatch" || classified.kind === "group_cat" || classified.kind === "group_human") {
    return (
      <GroupSpeakerRow
        message={m}
        isHighlighted={props.isHighlighted}
        isCopied={props.isCopied}
        searchHit={props.searchHit}
        firstUnreadView={props.firstUnreadView}
        spawnedTopics={props.spawnedTopics}
        quoteTargetId={props.quoteTargetId}
        env={env}
        actions={actions}
        group={classified.group}
        mention={mention}
        catFooter={
          <AgentMessageFooter
            m={m}
            isCopied={props.isCopied}
            hasMetaInfo={false}
            modelDetails={EMPTY_MODEL_DETAILS}
            hasUsage={false}
            inTok={0}
            outTok={0}
            onCopyContent={actions.onCopyContent}
            onQuoteMessage={env.canQuoteMessage ? actions.onQuoteMessage : undefined}
            onSpawnFromMessage={env.canSpawnFromMessage ? actions.onSpawnFromMessage : undefined}
          />
        }
      />
    );
  }
  if (classified.kind === "event") {
    return (
      <EventMessageRow
        m={m}
        topicId={env.topicId}
        agents={env.mentionAgents}
        works={env.works}
        isHighlighted={props.isHighlighted}
        onOpenFile={actions.onOpenFile}
        onOpenWork={actions.onOpenWork}
        onOpenLightbox={actions.onOpenLightbox}
      />
    );
  }
  if (classified.kind === "schedule") {
    return (
      <ScheduleMessageRow
        m={m}
        topicId={env.topicId}
        agents={env.mentionAgents}
        works={env.works}
        isHighlighted={props.isHighlighted}
        onOpenFile={actions.onOpenFile}
        onOpenWork={actions.onOpenWork}
        onOpenLightbox={actions.onOpenLightbox}
      />
    );
  }
  if (classified.kind === "system") {
    return (
      <SystemMessageRow
        m={m}
        workRefs={props.workRefs ?? []}
        topicId={env.topicId}
        agents={env.agents}
        mentionAgents={env.mentionAgents}
        agentMap={env.agentMap}
        works={env.works}
        worksById={props.workRefs ? env.worksById : undefined}
        isHighlighted={props.isHighlighted}
        onOpenFile={actions.onOpenFile}
        onFillComposer={actions.onFillComposer}
        onOpenWork={actions.onOpenWork}
        onOpenLightbox={actions.onOpenLightbox}
        onJumpToMessage={actions.onJumpToMessage}
        approval={props.approval}
        onResolveApproval={env.canResolveApproval ? actions.onResolveApproval : undefined}
      />
    );
  }
  return (
    <AgentMessageRow
      props={props}
      env={env}
      actions={actions}
      silentHint={silentHint}
      agentStartMs={agentStartMs}
      mention={mention}
    />
  );
});
