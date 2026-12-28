import { Check, Copy, GitBranch, Info } from "lucide-react";
import { FriendGlassBoxRow } from "./FriendTimelineRows";
import { memo, useLayoutEffect, useRef, useState } from "react";
import {
  isAutoAuthorizedGroupReply,
  type ActiveAgentState,
  type Approval,
  type Message,
  type Topic,
  type WorkCardRef,
} from "../lib/api";
import { extractFriendDeviceId } from "../lib/friendDm";
import { AutoAllowWarningBadge } from "../ui/OutboundSafetyUI";
import { resolveAgentLastEventMs } from "../lib/agentSilence";
import { isAuthErrorText } from "../lib/authError";
import { useI18n } from "../lib/i18n";
import { isSettled } from "../lib/messageFold";
import {
  classifyTimelineMessage,
  formatGroupCatByline,
  speakerContent,
  type TimelineSpeaker,
  type TimelineItem,
} from "../lib/messagePresentation";
import { buildMessageTimeline } from "../lib/messageTimeline";
import { formatDrawerModelLine } from "../lib/topicEffort";
import { useAgentSilenceHint } from "../lib/useAgentSilenceHint";
import {
  AVATAR_SIZE,
  AgentAvatar,
  resolveFormattedAgentRuntime,
  resolveMessageRuntime,
} from "../ui/AgentAvatar";
import { HumanAvatar } from "../ui/HumanAvatar";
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
import "./ChatTimelineRow.css";
import {
  formatTime,
  MessageAttachmentsStrip,
  resolveReplyRefInfo,
  SpawnedTopicLinks,
  UserMessageRow,
} from "./ChatTimelineRowParts";
import { CollapsibleMessageBody } from "./CollapsibleMessageBody";
import { MarkdownContent } from "./markdown/MarkdownContent";
import { WaitingDots } from "../ui/WorkingIndicator";

export { TimelineDmGroupRow } from "./ChatTimelineDmGroup";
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

function MessageCopyAndSpawnButtons({
  m,
  isCopied,
  copyLabel,
  onCopyContent,
  onSpawnFromMessage,
}: {
  m: Message;
  isCopied: boolean;
  copyLabel: string;
  onCopyContent: (msgId: string, text: string) => void;
  onSpawnFromMessage?: (message: Message) => void;
}) {
  const { L } = useI18n();
  const copyTitle = isCopied ? L("已复制", "Copied") : copyLabel;
  return (
    <>
      {m.content && (
        <button
          type="button"
          className={`icon-btn is-sm msg-icon-btn${isCopied ? " is-copied" : ""}`}
          title={copyTitle}
          aria-label={copyTitle}
          onClick={() => onCopyContent(m.id, m.content)}
        >
          {isCopied ? <Check size={13} /> : <Copy size={13} />}
        </button>
      )}
      {onSpawnFromMessage && (
        <button
          type="button"
          className="icon-btn is-sm msg-icon-btn"
          title={L("从此消息开子话题", "Spawn subtopic from this message")}
          aria-label={L("从此消息开子话题", "Spawn subtopic from this message")}
          onClick={() => onSpawnFromMessage(m)}
        >
          <GitBranch size={13} />
        </button>
      )}
    </>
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
  onSpawnFromMessage,
}: {
  m: Message;
  isCopied: boolean;
  hasMetaInfo: boolean;
  modelDetails: string[];
  hasUsage: boolean;
  inTok: number;
  outTok: number;
  onCopyContent: (msgId: string, text: string) => void;
  onSpawnFromMessage?: (message: Message) => void;
}) {
  const { L } = useI18n();
  const hasFooterActions =
    m.status !== "streaming" && (hasMetaInfo || Boolean(m.content) || Boolean(onSpawnFromMessage));
  if (!hasFooterActions) return null;

  return (
    <div className="msg-footer">
      <div className="msg-footer-actions">
        <MessageCopyAndSpawnButtons
          m={m}
          isCopied={isCopied}
          copyLabel={L("复制回复", "Copy reply")}
          onCopyContent={onCopyContent}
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
        onSpawnFromMessage={env.canSpawnFromMessage ? actions.onSpawnFromMessage : undefined}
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
}: {
  props: TimelineMessageRowProps;
  env: TimelineEnv;
  actions: TimelineActions;
  silentHint?: string;
}) {
  const { L } = useI18n();
  const m = props.message;
  const view = resolveAgentMessageDisplay(props, env, L);

  return (
    <article
      className={`msg-agent-row${props.isHighlighted ? " is-jump-highlight" : ""}`}
      id={`msg-${m.id}`}
      data-scroll-anchor={m.id}
    >
      <AgentAvatar
        agent={view.ag ?? buildFallbackAgentAvatar(m)}
        size={AVATAR_SIZE.message}
        showHarnessCorner
      />
      <div className="msg-agent-col">
        <AgentMessageHeader
          m={m}
          ag={view.ag}
          isLead={props.isLead}
          msgRuntime={view.msgRuntime}
          isWaitingFirstToken={view.isWaitingFirstToken}
          hasLiveTrailingSteps={view.hasLiveTrailingSteps}
          silentHint={silentHint}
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
        <AgentTimelineBlocks
          m={m}
          timelineBlocks={view.timelineBlocks}
          topicId={env.topicId}
          agents={env.mentionAgents}
          friendTargets={env.friendTargets}
          works={env.works}
          drawerModelLine={view.drawerModelLine}
          silentHint={silentHint}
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

function PeerMessageEar({
  m,
  isCopied,
  onCopyContent,
  onSpawnFromMessage,
}: {
  m: Message;
  isCopied: boolean;
  onCopyContent: (msgId: string, text: string) => void;
  onSpawnFromMessage?: (message: Message) => void;
}) {
  const { L } = useI18n();
  const hasActions = m.status !== "streaming" && (Boolean(m.content) || Boolean(onSpawnFromMessage));
  if (!hasActions) return null;

  return (
    <div className={`msg-peer-ear${isCopied ? " is-copied" : ""}`}>
      <MessageCopyAndSpawnButtons
        m={m}
        isCopied={isCopied}
        copyLabel={L("复制消息", "Copy message")}
        onCopyContent={onCopyContent}
        onSpawnFromMessage={onSpawnFromMessage}
      />
    </div>
  );
}

function GroupSpeakerRow({
  props,
  env,
  actions,
  group,
}: {
  props: TimelineMessageRowProps;
  env: TimelineEnv;
  actions: TimelineActions;
  group: TimelineSpeaker;
}) {
  const { resolvedLocale } = useI18n();
  const m = props.message;
  const atts = m.attachments ?? [];
  const isCat = group.kind !== "human";
  const senderLabel = isCat ? group.catName : group.ownerName;
  const showGroupAutoBadge = group.kind === "cat" && isAutoAuthorizedGroupReply(m);
  const groupAlreadyTightened = env.activeGroup?.wakePolicy === "confirm";
  const metaText = group.kind === "cat"
    ? `${formatGroupCatByline(group, resolvedLocale)} · ${formatTime(m.createdAt)}`
    : formatTime(m.createdAt);

  const mdContent = m.content ? (
    <MarkdownContent
      content={speakerContent(group, m.content)}
      topicId={env.topicId}
      agents={env.mentionAgents}
      friendTargets={env.friendTargets}
      works={env.works}
      compact={!isCat}
      untrusted={group.kind !== "dispatch"}
      onOpenFile={actions.onOpenFile}
      onOpenWork={actions.onOpenWork}
      onOpenLightbox={actions.onOpenLightbox}
    />
  ) : null;

  const bodyEl = mdContent ? (
    <CollapsibleMessageBody
      blockKey={m.id}
      foldMode={env.replyFoldMode}
      settled={isSettled(m.status)}
      streaming={false}
      firstView={Boolean(props.firstUnreadView)}
      searchHit={props.searchHit}
      onToggle={actions.onToggleBody}
    >
      {isCat ? <div className="msg-body">{mdContent}</div> : mdContent}
    </CollapsibleMessageBody>
  ) : null;

  return (
    <article
      className={`msg-agent-row${props.isHighlighted ? " is-jump-highlight" : ""}`}
      id={`msg-${m.id}`}
      data-scroll-anchor={m.id}
    >
      {isCat ? (
        <AgentAvatar agent={group.catAgent} size={AVATAR_SIZE.message} showHarnessCorner={group.kind === "cat" || group.known} />
      ) : (
        <HumanAvatar
          name={group.ownerName}
          avatar={group.ownerAvatar}
          size={AVATAR_SIZE.message}
          className="msg-peer-avatar"
          title={group.ownerName}
        />
      )}
      <div className="msg-agent-col">
        <div className="msg-agent-head">
          <div className="msg-agent-head-left">
            <span className="msg-sender">{senderLabel}</span>
            {group.kind === "dispatch" && <span className="runtime-model-kbd">{group.label}</span>}
            {showGroupAutoBadge && (
              <AutoAllowWarningBadge
                kind={env.activeGroup?.isDirect ? "direct" : "group"}
                alreadyTightened={groupAlreadyTightened}
                onTighten={
                  env.activeGroup && env.canTightenGroupWakePolicy
                    ? () => actions.onTightenGroupWakePolicy(env.activeGroup!.id)
                    : undefined
                }
                onOpenSettings={
                  env.canOpenGroupSafetySettings ? actions.onOpenGroupSafetySettings : undefined
                }
              />
            )}
            <span className="msg-meta">{metaText}</span>
          </div>
        </div>
        {isCat ? (
          <>
            {bodyEl}
            {atts.length > 0 && (
              <MessageAttachmentsStrip
                attachments={atts}
                onOpenFile={actions.onOpenFile}
                onOpenLightbox={actions.onOpenLightbox}
                className="msg-peer-atts"
              />
            )}
            <AgentMessageFooter
              m={m}
              isCopied={props.isCopied}
              hasMetaInfo={false}
              modelDetails={EMPTY_MODEL_DETAILS}
              hasUsage={false}
              inTok={0}
              outTok={0}
              onCopyContent={actions.onCopyContent}
              onSpawnFromMessage={env.canSpawnFromMessage ? actions.onSpawnFromMessage : undefined}
            />
          </>
        ) : (
          <div className="msg-peer-row">
            {(bodyEl || atts.length > 0) && (
              <div className="msg-peer-main">
                {bodyEl && <div className="msg-peer-bubble">{bodyEl}</div>}
                {atts.length > 0 && (
                  <MessageAttachmentsStrip
                    attachments={atts}
                    onOpenFile={actions.onOpenFile}
                    onOpenLightbox={actions.onOpenLightbox}
                  />
                )}
              </div>
            )}
            <PeerMessageEar
              m={m}
              isCopied={props.isCopied}
              onCopyContent={actions.onCopyContent}
              onSpawnFromMessage={env.canSpawnFromMessage ? actions.onSpawnFromMessage : undefined}
            />
          </div>
        )}
        <SpawnedTopicLinks
          topics={props.spawnedTopics}
          onSelectTopic={env.canSelectTopic ? actions.onSelectTopic : undefined}
        />
      </div>
    </article>
  );
}

export const TimelineMessageRow = memo(function TimelineMessageRow(props: TimelineMessageRowProps) {
  const { resolvedLocale } = useI18n();
  const env = useTimelineEnv();
  const actions = useTimelineActions();
  const m = props.message;
  const classified = classifyTimelineMessage(m, {
    agentMap: env.agentMap,
    topicExternalKey: env.topicExternalKey,
    groupMembers: env.groupMembers,
    locale: resolvedLocale,
  });
  const isAgentStreaming = classified.kind === "agent" && m.status === "streaming";
  const agentLastEventMs = isAgentStreaming
    ? resolveAgentLastEventMs(props.agentRuntimeState, m)
    : null;
  const silentHint = useAgentSilenceHint(isAgentStreaming, agentLastEventMs);

  if (classified.kind === "friend_glass") {
    const friendDevId = extractFriendDeviceId(m);
    const friendReplyPolicy = friendDevId
      ? env.friendsById?.get(friendDevId)?.replyPolicy
      : undefined;
    return (
      <FriendGlassBoxRow
        m={m}
        topicId={env.topicId}
        agents={env.mentionAgents}
        friendTargets={env.friendTargets}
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
    );
  }

  if (classified.kind === "user") {
    return (
      <UserMessageRow
        m={m}
        topicId={env.topicId}
        agents={env.mentionAgents}
        works={env.works}
        isHighlighted={props.isHighlighted}
        isCopied={props.isCopied}
        onOpenFile={actions.onOpenFile}
        onOpenWork={actions.onOpenWork}
        onOpenLightbox={actions.onOpenLightbox}
        onCopyContent={actions.onCopyContent}
        onCopyUserMessage={actions.onCopyUserMessage}
        onReuseUserMessage={actions.onReuseUserMessage}
        spawnedTopics={props.spawnedTopics}
        onSpawnFromMessage={env.canSpawnFromMessage ? actions.onSpawnFromMessage : undefined}
        onSelectTopic={env.canSelectTopic ? actions.onSelectTopic : undefined}
        friendTargets={env.friendTargets}
        friendHostCatName={env.friendHostCatName}
        humanDirectAlreadyResent={props.humanDirectAlreadyResent}
        onContinueDirect={env.canContinueDirect ? actions.onContinueDirect : undefined}
        onRelayViaLocalCat={env.canRelayViaLocalCat ? actions.onRelayViaLocalCat : undefined}
      />
    );
  }
  if (classified.kind === "dispatch" || classified.kind === "group_cat" || classified.kind === "group_human") {
    return <GroupSpeakerRow props={props} env={env} actions={actions} group={classified.group} />;
  }
  if (classified.kind === "event") {
    return (
      <EventMessageRow
        m={m}
        topicId={env.topicId}
        agents={env.mentionAgents}
        friendTargets={env.friendTargets}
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
  return <AgentMessageRow props={props} env={env} actions={actions} silentHint={silentHint} />;
});
