import { flushSync } from "react-dom";
import { X } from "lucide-react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  isAgentReady,
  type Agent,
  type DeliveryMode,
  type DetectedHarness,
  type Message,
  type RoutingDecision,
  type TopicQueueSnapshot,
  type Work,
} from "../lib/api";
import {
  CLOWDER_FILE_REF_MIME,
  extractDroppedFiles,
  type ComposerHandle,
} from "../lib/composerDrag";
import {
  tokenizeComposerHighlights,
  type HighlightSegment,
  type LocalPathInsertInput,
} from "../lib/composerHighlight";
import {
  EMPTY_DRAFT,
  useTopicDraft, updateTopicDraft, useDraftSend, sendDraft, retryRecoveryDraft, mergeRestoredDraft, dismissRecovery,
  type DraftAttachment,
  type TopicDraft,
} from "../lib/draftStore";
import {
  inspectFriendDirectDraft,
  type FriendDirectTarget,
} from "../lib/friendDirect";
import { useI18n } from "../lib/i18n";
import { isImeComposing } from "../lib/ime";
import type { LightboxOpenRequest } from "../lib/topicImages";
import { extractReferencedTopicIdsFromText } from "../lib/topicLink";
import { getStyleCopy, useUIStyle, type StyleCopy } from "../lib/uiStyle";
import { ComposerActionBar } from "./composer/ComposerActionBar";
import { ComposerAttachmentsStrip } from "./composer/ComposerAttachmentsStrip";
import { ComposerCompletionPopover } from "./composer/ComposerCompletionPopover";
import { ComposerSendTray } from "./composer/ComposerSendTray";
import {
  queueModifierLabel,
  queueShortcutLabel,
} from "./composer/composerUtils";
import { useComposerAttachments } from "./composer/useComposerAttachments";
import { useComposerCompletion } from "./composer/useComposerCompletion";
import { useComposerRoutingPreview } from "./composer/useComposerRoutingPreview";
import { ImageLightbox } from "./markdown/FilePreviewModal";
import { QueueDockPanel } from "./QueueDockPanel";
import { ReturnKeyIcon } from "../ui/ReturnKeyIcon";
import { RichComposerInput, type RichComposerHandle } from "./composer/RichComposerInput";
import { useTopicLinkContext } from "../ui/TopicLinkContext";
import "./Composer.css";

export {
  CLOWDER_FILE_REF_MIME,
  EMPTY_DRAFT,
  extractDroppedFiles,
  type ComposerHandle,
  type DraftAttachment,
  type TopicDraft,
};

interface ComposerProps {
  variant?: "chat" | "draft";
  draftKey: string;
  topicId?: string;
  leadAgentId?: string;
  preferredAgentIds?: readonly string[];
  participantAgentIds?: readonly string[];
  messages?: readonly Message[];
  routingRefreshKey?: string;
  hasProjects?: boolean;
  isCatGroup?: boolean;
  agents: Agent[];
  friendTargets?: readonly FriendDirectTarget[];
  works?: readonly Work[];
  topicTitles?: ReadonlyMap<string, string>;
  onEnsureTopicTitles?: (topicIds: readonly string[]) => void;
  harnesses?: DetectedHarness[];
  agentEfforts?: Record<string, string>;
  onChangeAgentEfforts?: (next: Record<string, string>) => void | Promise<void>;
  activeAgents?: string[];
  endlessMode?: boolean;
  queue?: TopicQueueSnapshot | null;
  onQueueChange?: (next: TopicQueueSnapshot) => void;
  onSend: (content: string, attachmentIds: string[], delivery: DeliveryMode, snapshot: TopicDraft) => Promise<void>;
  onDirectSend?: (target: FriendDirectTarget, text: string, snapshot: TopicDraft) => Promise<void>;
  onCheckDeliveryStatus?: () => Promise<boolean>;
  onCancel?: (keepQueue?: boolean, agentId?: string) => Promise<void>;
  leftSlot?: ReactNode;
  autoFocus?: boolean;
  notice?: string;
  onClearNotice?: () => void;
}

function resolveComposerPresentation({
  variant,
  sending,
  queueAwareBusy,
  hasProjects,
  isCatGroup,
  hasFriendTargets,
  activeDirectTarget,
  styleCopy,
  highlightSegments,
  effectiveRoutingPreview,
  activeAgents,
  L,
}: {
  variant: "chat" | "draft";
  sending: boolean;
  queueAwareBusy: boolean;
  hasProjects: boolean;
  isCatGroup: boolean;
  hasFriendTargets: boolean;
  activeDirectTarget: FriendDirectTarget | null;
  styleCopy: StyleCopy;
  highlightSegments: HighlightSegment[];
  effectiveRoutingPreview: RoutingDecision | null;
  activeAgents: string[];
  L: (zh: string, en: string) => string;
}) {
  const sendLabel =
    variant === "draft"
      ? sending
        ? L("创建中…", "Creating…")
        : L("发送", "Send")
      : activeDirectTarget
        ? L(`直传给 ${activeDirectTarget.displayLabel}`, `Direct-send to ${activeDirectTarget.displayLabel}`)
        : queueAwareBusy
          ? L("立刻插入", "Steer now")
          : L("发送", "Send");

  const placeholder =
    variant === "draft"
      ? styleCopy.composerDraftPlaceholder
      : activeDirectTarget
        ? L(
            `直传给 ${activeDirectTarget.displayLabel}（发完自动回到本机对话）…`,
            `Direct message to ${activeDirectTarget.displayLabel} (returns to local cat after send)…`,
          )
        : queueAwareBusy
          ? L(
              `回车立刻插入，${queueShortcutLabel} 排入队列…`,
              `Enter to steer now, ${queueShortcutLabel} to queue…`,
            )
          : isCatGroup
            ? L(
                "群里自由聊天（不唤醒猫），输入 @ 或点顶栏猫头像点名唤醒…",
                "Chat freely without waking cats; type @ or click a cat avatar in topbar to wake…",
              )
            : hasFriendTargets
            ? L(
                "输入消息由本机猫代转，或输入 @ / 点顶栏对方猫头像本条直传…",
                "Message your local cat to relay, or @ / click friend's cat in topbar to send directly…",
              )
            : hasProjects
              ? styleCopy.composerProjectPlaceholder
              : styleCopy.composerDefaultPlaceholder;

  const placeholderContent =
    variant !== "draft" && queueAwareBusy && !activeDirectTarget ? (
      <>
        <kbd className="composer-placeholder-kbd">
          <ReturnKeyIcon size={11.5} />
        </kbd>
        <span>{L("立刻插入，", "Steer now, ")}</span>
        <kbd className="composer-placeholder-kbd">
          <span>{queueModifierLabel}</span>
          <ReturnKeyIcon size={11.5} />
        </kbd>
        <span>{L("排入队列…", "to queue…")}</span>
      </>
    ) : undefined;

  const hasExplicitMentionToken = highlightSegments.some(
    (seg) => seg.kind === "mention" || seg.kind === "group" || seg.kind === "friend",
  );
  const isSteerable =
    !activeDirectTarget &&
    variant === "chat" &&
    (Boolean(effectiveRoutingPreview?.steeredAgentIds?.length) ||
      (activeAgents.length > 0 && !hasExplicitMentionToken && !effectiveRoutingPreview?.explicit));
  const isMultiTarget = Boolean(
    !activeDirectTarget &&
      effectiveRoutingPreview?.explicit &&
      (effectiveRoutingPreview?.targetAgentIds?.length ?? 0) >= 2,
  );
  const boxClassName = [
    "composer-box",
    activeDirectTarget
      ? activeDirectTarget.status === "offline"
        ? "is-friend-direct-offline"
        : "is-friend-direct"
      : "",
    isSteerable ? "is-steerable" : "",
    !isSteerable && isMultiTarget ? "is-multi-target" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return { sendLabel, placeholder, placeholderContent, boxClassName };
}

function handleComposerEditorKeyDown(
  e: KeyboardEvent<HTMLDivElement>,
  {
    composing,
    justEnded,
    completion,
    queueAwareBusy,
    onSubmit,
  }: {
    composing: boolean;
    justEnded: boolean;
    completion: ReturnType<typeof useComposerCompletion>;
    queueAwareBusy: boolean;
    onSubmit: (explicitDelivery?: DeliveryMode) => Promise<void>;
  },
) {
  if (isImeComposing(e, composing, justEnded)) return;
  if (completion.activeKind && completion.activeCount > 0) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      completion.setActiveIdx((i) => (i + 1) % completion.activeCount);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      completion.setActiveIdx((i) => (i - 1 + completion.activeCount) % completion.activeCount);
      return;
    }
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
      e.preventDefault();
      if (completion.activeKind === "mention") {
        const picked = completion.mentionCandidates[completion.safeActiveIdx];
        if (picked) completion.applyMentionCandidate(picked);
      } else {
        const picked = completion.hashCandidates[completion.safeActiveIdx];
        if (picked) completion.applyHashCandidate(picked);
      }
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      if (completion.triggerKey) completion.setDismissedKey(completion.triggerKey);
      return;
    }
  } else if (completion.showUnmatchedMentionHint && e.key === "Escape") {
    e.preventDefault();
    if (completion.triggerKey) completion.setDismissedKey(completion.triggerKey);
    return;
  }
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && queueAwareBusy) {
    e.preventDefault();
    void onSubmit("queue");
    return;
  }
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    void onSubmit();
  }
}

function useComposerTopicTitleLookup(
  draftText: string,
  effectiveTopicTitles?: ReadonlyMap<string, string>,
  effectiveEnsureTopicTitles?: (topicIds: readonly string[]) => void,
) {
  useEffect(() => {
    if (!effectiveEnsureTopicTitles || !draftText) return;
    const ids = extractReferencedTopicIdsFromText(draftText);
    if (ids.length === 0) return;
    const missing = effectiveTopicTitles ? ids.filter((id) => !effectiveTopicTitles.has(id)) : ids;
    if (missing.length > 0) {
      effectiveEnsureTopicTitles(missing);
    }
  }, [draftText, effectiveTopicTitles, effectiveEnsureTopicTitles]);
}

interface ComposerBoxContentProps {
  props: ComposerProps;
  draft: TopicDraft;
  availAgents: Agent[];
  presets: ReturnType<typeof useUIStyle>["presets"];
  effectiveTopicTitles?: ReadonlyMap<string, string>;
  loopTitles?: ReadonlyMap<string, string>;
  editorRef: React.RefObject<RichComposerHandle | null>;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  composingRef: React.MutableRefObject<boolean>;
  justEndedCompositionRef: React.MutableRefObject<boolean>;
  attachments: ReturnType<typeof useComposerAttachments>;
  completion: ReturnType<typeof useComposerCompletion>;
  activeAgentItems: Agent[];
  activeDirectTarget: FriendDirectTarget | null;
  effectiveRoutingPreview: RoutingDecision | null;
  queueAwareBusy: boolean;
  canSend: boolean;
  sending: boolean;
  hasUploading: boolean;
  sendError: string;
  recoveryAction?: ReactNode;
  lightboxImg: LightboxOpenRequest | null;
  presentation: ReturnType<typeof resolveComposerPresentation>;
  onTextChange: (next: string) => void;
  onSelectionChange: (sel: { start: number; end: number }) => void;
  onFocusChange: (focused: boolean) => void;
  onSubmit: (explicitDelivery?: DeliveryMode) => Promise<void>;
  onClearFeedback: () => void;
  onOpenLightbox: (img: LightboxOpenRequest | null) => void;
  onCloseLightbox: () => void;
}

function ComposerFeedbackAndLightbox({
  fileInputRef,
  onEnqueueFiles,
  feedbackText,
  recoveryAction,
  lightboxImg,
  onClearFeedback,
  onCloseLightbox,
}: {
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  onEnqueueFiles: (files: File[]) => void;
  feedbackText: string;
  recoveryAction?: ReactNode;
  lightboxImg: LightboxOpenRequest | null;
  onClearFeedback: () => void;
  onCloseLightbox: () => void;
}) {
  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: "none" }}
        onChange={(e) => {
          const picked = e.target.files ? Array.from(e.target.files) : [];
          if (picked.length > 0) onEnqueueFiles(picked);
          e.target.value = "";
        }}
      />
      {feedbackText && (
        <div className="composer-feedback">
          <span>{feedbackText}</span>
          {recoveryAction}
          <button type="button" className="composer-feedback-close" onClick={onClearFeedback}>
            <X size={12} />
          </button>
        </div>
      )}
      {lightboxImg && (
        <ImageLightbox
          src={lightboxImg.src}
          alt={lightboxImg.alt}
          items={lightboxImg.items}
          initialIndex={lightboxImg.initialIndex}
          onClose={onCloseLightbox}
        />
      )}
    </>
  );
}

function ComposerBoxContent(c: ComposerBoxContentProps) {
  const { props, draft, attachments, completion, presentation } = c;
  return (
    <div className={presentation.boxClassName}>
      <ComposerCompletionPopover
        popoverRef={completion.popoverRef}
        showUnmatchedMentionHint={completion.showUnmatchedMentionHint}
        activeKind={completion.activeKind}
        safeActiveIdx={completion.safeActiveIdx}
        mentionCandidates={completion.mentionCandidates}
        hashCandidates={completion.hashCandidates}
        onHoverIdx={completion.setActiveIdx}
        onSelectMention={completion.applyMentionCandidate}
        onSelectHash={completion.applyHashCandidate}
      />

      <ComposerAttachmentsStrip
        attachments={draft.attachments}
        onOpenLightbox={c.onOpenLightbox}
        onRemove={attachments.removeAttachment}
        onExpandPasted={attachments.expandPastedAttachment}
      />

      <RichComposerInput
        ref={c.editorRef}
        historyKey={props.draftKey}
        autoFocus={props.autoFocus ?? false}
        className="composer-editor"
        value={draft.text}
        placeholder={presentation.placeholder}
        placeholderContent={presentation.placeholderContent}
        agents={c.availAgents}
        friendTargets={props.friendTargets}
        presets={c.presets}
        works={props.works ?? []}
        topicTitles={c.effectiveTopicTitles}
        loopTitles={c.loopTitles}
        onChange={c.onTextChange}
        onSelectionChange={c.onSelectionChange}
        onFocusChange={c.onFocusChange}
        onCompositionStateChange={(composing, justEnded) => {
          c.composingRef.current = composing;
          c.justEndedCompositionRef.current = justEnded;
        }}
        onPasteFilesOrLongText={attachments.handlePasteFilesOrLongText}
        onKeyDown={(e) =>
          handleComposerEditorKeyDown(e, {
            composing: c.composingRef.current,
            justEnded: c.justEndedCompositionRef.current,
            completion,
            queueAwareBusy: c.queueAwareBusy,
            onSubmit: c.onSubmit,
          })
        }
      />

      <ComposerActionBar
        variant={props.variant ?? "chat"}
        draftKey={props.draftKey}
        topicId={props.topicId}
        isCatGroup={props.isCatGroup ?? false}
        leftSlot={props.leftSlot}
        availAgents={c.availAgents}
        friendTargets={props.friendTargets}
        activeDirectTarget={c.activeDirectTarget}
        harnesses={props.harnesses ?? []}
        agentEfforts={props.agentEfforts}
        onChangeAgentEfforts={props.onChangeAgentEfforts}
        draftText={draft.text}
        onDraftTextChange={c.onTextChange}
        effectiveRoutingPreview={c.effectiveRoutingPreview}
        activeAgentItems={c.activeAgentItems}
        endlessMode={props.endlessMode ?? false}
        queueAwareBusy={c.queueAwareBusy}
        canSend={c.canSend}
        sending={c.sending}
        hasUploading={c.hasUploading}
        sendLabel={presentation.sendLabel}
        onFocusInput={() => c.editorRef.current?.focus()}
        onInsertText={(text) => c.editorRef.current?.insertTextAtSelection(text)}
        onPickFilesClick={attachments.handlePickFilesClick}
        onCancel={props.onCancel}
        onSubmit={(delivery) => void c.onSubmit(delivery)}
      />

      <ComposerFeedbackAndLightbox
        fileInputRef={c.fileInputRef}
        onEnqueueFiles={attachments.enqueueFiles}
        recoveryAction={c.recoveryAction}
        feedbackText={c.sendError || props.notice || ""}
        lightboxImg={c.lightboxImg}
        onClearFeedback={c.onClearFeedback}
        onCloseLightbox={c.onCloseLightbox}
      />
    </div>
  );
}

function useComposerSubmitState({
  props,
  draft,
  availAgents,
  presets,
  effectiveTopicTitles,
  loopTitles,
  effectiveRoutingPreview,
  sending,
  editorRef,
  setSelection,
}: {
  props: ComposerProps;
  draft: TopicDraft;
  availAgents: Agent[];
  presets: ReturnType<typeof useUIStyle>["presets"];
  effectiveTopicTitles?: ReadonlyMap<string, string>;
  loopTitles?: ReadonlyMap<string, string>;
  effectiveRoutingPreview: RoutingDecision | null;
  sending: boolean;
  editorRef: React.RefObject<RichComposerHandle | null>;
  setSelection: (range: { start: number; end: number }) => void;
}) {
  const { uiStyle } = useUIStyle();
  const { resolvedLocale, L } = useI18n();
  const {
    variant = "chat",
    hasProjects = false,
    friendTargets = [],
    works = [],
    activeAgents = [],
    queue = null,
    onSend,
    onDirectSend,
  } = props;

  const directInspection = useMemo(
    () => inspectFriendDirectDraft(draft.text, friendTargets, availAgents, presets),
    [draft.text, friendTargets, availAgents, presets],
  );
  const activeDirectTarget = directInspection.isDirect ? directInspection.target : null;

  const highlightSegments = useMemo(
    () =>
      tokenizeComposerHighlights(
        draft.text,
        availAgents,
        presets,
        undefined,
        works,
        effectiveTopicTitles,
        loopTitles,
        friendTargets,
      ),
    [draft.text, availAgents, presets, works, effectiveTopicTitles, loopTitles, friendTargets],
  );
  const readyAttachments = useMemo(
    () => draft.attachments.filter((a) => a.status === "ready" && a.server?.id),
    [draft.attachments],
  );
  const hasUploading = draft.attachments.some((a) => a.status === "uploading");
  const hasErrorAttachment = draft.attachments.some((a) => a.status === "error");
  const canSend = activeDirectTarget
    ? !sending && Boolean(onDirectSend) && directInspection.outboundText.length > 0
    : !sending &&
      !hasUploading &&
      !hasErrorAttachment &&
      (draft.text.trim().length > 0 || readyAttachments.length > 0);
  const queueAwareBusy = variant === "chat" && (activeAgents.length > 0 || Boolean(queue?.paused));

  const handleSubmit = async (explicitDelivery?: DeliveryMode) => {
    if (!canSend) return;
    setSelection({ start: 0, end: 0 });
    editorRef.current?.clearHistory();
    if (activeDirectTarget && onDirectSend) {
      const target = activeDirectTarget;
      const outboundText = directInspection.outboundText;
      await sendDraft(
        props.draftKey,
        draft,
        () => onDirectSend(target, outboundText, draft),
        { retryMeta: { mode: "direct", target, outboundText } },
      );
      return;
    }
    const delivery = explicitDelivery ?? "auto";
    await sendDraft(
      props.draftKey,
      draft,
      () => onSend(draft.text.trim(), readyAttachments.map((a) => a.server!.id), delivery, draft),
      { retryMeta: { mode: "topic", delivery } },
    );
  };

  const presentation = resolveComposerPresentation({
    variant,
    sending,
    queueAwareBusy,
    hasProjects,
    isCatGroup: props.isCatGroup ?? false,
    hasFriendTargets: friendTargets.length > 0,
    activeDirectTarget,
    styleCopy: getStyleCopy(uiStyle, resolvedLocale),
    highlightSegments,
    effectiveRoutingPreview,
    activeAgents,
    L,
  });

  return { hasUploading, canSend, queueAwareBusy, activeDirectTarget, handleSubmit, presentation };
}

function useComposerEditorState(draftKey: string, topicId?: string) {
  const [draft, onDraftChange] = useTopicDraft(draftKey);
  const { sending, sendingStartedAt, pendingDraft, recovery } = useDraftSend(draftKey);
  const [sendError, setSendError] = useState("");
  const [selection, setSelection] = useState<{ start: number; end: number }>({ start: 0, end: 0 });
  const [isFocused, setIsFocused] = useState(false);
  const [lightboxImg, setLightboxImg] = useState<LightboxOpenRequest | null>(null);

  const editorRef = useRef<RichComposerHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const isFocusedRef = useRef(isFocused);
  isFocusedRef.current = isFocused;
  const composingRef = useRef(false);
  const justEndedCompositionRef = useRef(false);

  useEffect(() => setSendError(""), [topicId]);

  const clearSendError = useCallback(() => setSendError(""), []);
  const setText = useCallback(
    (nextText: string) => {
      setSendError("");
      onDraftChange((prev) => ({ ...prev, text: nextText }));
    },
    [onDraftChange],
  );
  const handleSelectionChange = useCallback((nextSel: { start: number; end: number }) => {
    setSelection((prev) =>
      prev.start === nextSel.start && prev.end === nextSel.end ? prev : nextSel,
    );
  }, []);

  return {
    draft, onDraftChange, sending, sendingStartedAt, pendingDraft, recovery, sendError, setSendError, clearSendError,
    selection, setSelection, isFocused, setIsFocused, lightboxImg, setLightboxImg,
    editorRef, fileInputRef, draftRef, isFocusedRef, composingRef, justEndedCompositionRef,
    setText, handleSelectionChange,
  };
}

function useComposerController(props: ComposerProps) {
  const { variant = "chat", draftKey, topicId, agents, works = [], harnesses = [], activeAgents = [] } = props;
  const ed = useComposerEditorState(draftKey, topicId);
  const { presets } = useUIStyle();
  const topicLinkCtx = useTopicLinkContext();
  const effectiveTopicTitles = props.topicTitles ?? topicLinkCtx.topicTitles;
  const effectiveEnsureTopicTitles = props.onEnsureTopicTitles ?? topicLinkCtx.onEnsureTopicTitles;

  const availAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);
  const { activeAgentItems, effectiveRoutingPreview } = useComposerRoutingPreview({
    variant, topicId, isCatGroup: props.isCatGroup ?? false, draftText: ed.draft.text, leadAgentId: props.leadAgentId ?? "",
    preferredAgentIds: props.preferredAgentIds ?? [], participantAgentIds: props.participantAgentIds ?? [],
    messages: props.messages ?? [], routingRefreshKey: props.routingRefreshKey ?? "",
    agents, availAgents, activeAgents,
  });

  const attachments = useComposerAttachments({
    draftKey, topicId, draftRef: ed.draftRef, isFocusedRef: ed.isFocusedRef,
    editorRef: ed.editorRef, fileInputRef: ed.fileInputRef, onDraftChange: ed.onDraftChange,
    onSetSendError: ed.setSendError, onClearNotice: props.onClearNotice,
  });
  const completion = useComposerCompletion({
    variant, topicId, hasProjects: props.hasProjects ?? false, isCatGroup: props.isCatGroup ?? false, draftText: ed.draft.text,
    draftRef: ed.draftRef, selection: ed.selection, setSelection: ed.setSelection,
    isFocused: ed.isFocused, setIsFocused: ed.setIsFocused, availAgents,
    friendTargets: props.friendTargets, harnesses,
    agentEfforts: props.agentEfforts, works, editorRef: ed.editorRef,
    composingRef: ed.composingRef, onDraftChange: ed.onDraftChange,
    onClearSendError: ed.clearSendError,
  });
  useComposerTopicTitleLookup(ed.draft.text, effectiveTopicTitles, effectiveEnsureTopicTitles);

  const submitState = useComposerSubmitState({
    props, draft: ed.draft, availAgents, presets, effectiveTopicTitles,
    loopTitles: topicLinkCtx.loopTitles, effectiveRoutingPreview, sending: ed.sending,
    editorRef: ed.editorRef, setSelection: ed.setSelection,
  });

  return {
    draft: ed.draft, draftRef: ed.draftRef, availAgents, presets, effectiveTopicTitles, loopTitles: topicLinkCtx.loopTitles,
    editorRef: ed.editorRef, fileInputRef: ed.fileInputRef, composingRef: ed.composingRef,
    justEndedCompositionRef: ed.justEndedCompositionRef, attachments, completion,
    activeAgentItems, effectiveRoutingPreview, sending: ed.sending, sendingStartedAt: ed.sendingStartedAt, pendingDraft: ed.pendingDraft, recovery: ed.recovery, sendError: ed.sendError,
    setSendError: ed.setSendError, lightboxImg: ed.lightboxImg, setLightboxImg: ed.setLightboxImg,
    setText: ed.setText, handleSelectionChange: ed.handleSelectionChange,
    setIsFocused: ed.setIsFocused, ...submitState,
  };
}

export const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer(props, ref) {
  const { variant = "chat", topicId, agents, activeAgents = [], queue = null, onQueueChange } = props;
  const ctrl = useComposerController(props);
  const { L } = useI18n();

  useImperativeHandle(
    ref,
    () => ({
      addFiles: (files: File[]) => ctrl.attachments.enqueueFiles(files),
      insertLocalPaths: (items: readonly (string | LocalPathInsertInput)[]) =>
        ctrl.attachments.insertLocalPathsAtRange(items),
      insertInlineTokens: (tokens: readonly string[]) =>
        ctrl.attachments.insertInlineTokensAtRange(tokens),
      replaceText: (text: string) => ctrl.editorRef.current?.insertTextAtSelection(text, { start: 0, end: ctrl.draftRef.current.text.length }),
      focus: () => ctrl.editorRef.current?.focus(),
    }),
    [ctrl.attachments, ctrl.editorRef, ctrl.draftRef],
  );

  const restored = ctrl.recovery?.draft;
  const restore = () => {
    if (!restored) return;
    const next = mergeRestoredDraft(ctrl.draft, restored);
    flushSync(() => updateTopicDraft(props.draftKey, next));
    dismissRecovery(props.draftKey);
    ctrl.editorRef.current?.setSelectionRange(next.text.length, next.text.length, { focus: true });
  };
  const retrySavedDraft = (target: TopicDraft) => {
    void retryRecoveryDraft({
      draftKey: props.draftKey,
      target,
      recovery: ctrl.recovery,
      onSend: props.onSend,
      onDirectSend: props.onDirectSend,
    });
  };
  const isDraftVariant = variant === "draft";
  const inner = (
    <ComposerBoxContent
      props={props}
      draft={ctrl.draft}
      availAgents={ctrl.availAgents}
      presets={ctrl.presets}
      effectiveTopicTitles={ctrl.effectiveTopicTitles}
      loopTitles={ctrl.loopTitles}
      editorRef={ctrl.editorRef}
      fileInputRef={ctrl.fileInputRef}
      composingRef={ctrl.composingRef}
      justEndedCompositionRef={ctrl.justEndedCompositionRef}
      attachments={ctrl.attachments}
      completion={ctrl.completion}
      activeAgentItems={ctrl.activeAgentItems}
      activeDirectTarget={ctrl.activeDirectTarget}
      effectiveRoutingPreview={ctrl.effectiveRoutingPreview}
      queueAwareBusy={ctrl.queueAwareBusy}
      canSend={ctrl.canSend}
      sending={ctrl.sending}
      hasUploading={ctrl.hasUploading}
      sendError={isDraftVariant ? (ctrl.sendError || ctrl.recovery?.message || "") : ctrl.sendError}
      recoveryAction={isDraftVariant && !ctrl.sendError && restored && (
        <button type="button" className="btn ghost" onClick={restore}>
          {ctrl.draft === EMPTY_DRAFT ? L("恢复草稿", "Restore draft") : L("追加上条草稿", "Append draft")}
        </button>
      )}
      lightboxImg={ctrl.lightboxImg}
      presentation={ctrl.presentation}
      onTextChange={ctrl.setText}
      onSelectionChange={ctrl.handleSelectionChange}
      onFocusChange={ctrl.setIsFocused}
      onSubmit={ctrl.handleSubmit}
      onClearFeedback={() => {
        if (!ctrl.sendError) dismissRecovery(props.draftKey);
        ctrl.setSendError("");
        props.onClearNotice?.();
      }}
      onOpenLightbox={ctrl.setLightboxImg}
      onCloseLightbox={() => ctrl.setLightboxImg(null)}
    />
  );

  if (isDraftVariant) return inner;
  return (
    <div className="composer-wrap">
      <div className="composer-stack">
        {topicId && onQueueChange && (
          <QueueDockPanel
            topicId={topicId}
            queue={queue}
            agents={agents}
            activeAgents={activeAgents}
            onQueueChange={onQueueChange}
            onRecallDraft={ctrl.attachments.handleRecallDraft}
            onError={ctrl.setSendError}
          />
        )}
        <ComposerSendTray
          sending={ctrl.sending}
          sendingStartedAt={ctrl.sendingStartedAt}
          pendingDraft={ctrl.pendingDraft}
          recovery={ctrl.recovery}
          hasCurrentDraft={ctrl.draft !== EMPTY_DRAFT && (Boolean(ctrl.draft.text) || ctrl.draft.attachments.length > 0)}
          hasOnDirectSend={Boolean(props.onDirectSend)}
          onRestore={restore}
          onRetry={retrySavedDraft}
          onCheckUnknown={props.onCheckDeliveryStatus}
          onDismiss={() => dismissRecovery(props.draftKey)}
        />
        {inner}
      </div>
    </div>
  );
});
