import { useMobileDismiss } from "../../lib/mobileBack";
import { Loader2, Maximize2 } from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  stickersApi,
  type Agent,
  type Attachment,
  type CatGroupMember,
  type DeliveryMode,
  type DetectedHarness,
  type LocalSticker,
  type MessageQuote,
  type TopicQueueSnapshot,
} from "../../lib/api";
import { backspaceEmoteOrChar } from "../../lib/catEmotes";
import {
  EMPTY_DRAFT,
  registerDraftInserters,
  useTopicDraft,
  type DraftAttachment,
} from "../../lib/draftStore";
import { useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import { isStalePostSendEcho, isUncertainSendError } from "../../lib/mobileSheet";
import type { LightboxOpenRequest } from "../../lib/topicImages";
import { MessageQuoteBar } from "../../ui/MessageQuoteBar";

const EmojiStickerPicker = lazy(() => import("../../ui/EmojiStickerPicker").then((m) => ({ default: m.EmojiStickerPicker })));
import { MobileAttachmentPicker } from "./MobileAttachmentPicker";
import {
  MobileComposerAttachmentStrip,
  MobileComposerExpandChrome,
  MobileComposerInlineMentions,
  MobileComposerRecoverBar,
  MobileComposerToolbar,
} from "./MobileComposerBar";
import { MobileComposerQueueDock } from "./MobileComposerQueueDock";
import {
  MobileEffortSheet,
  MobileMentionSheet,
  MobileStopAgentsSheet,
} from "./MobileComposerSheets";
import { useMobileComposerAttachments } from "./useMobileComposerAttachments";
import { useMobileComposerExpandDrag } from "./useMobileComposerExpand";
import { useMobileComposerRouting } from "./useMobileComposerRouting";
import { useMobileInlineMentions } from "./useMobileInlineMentions";
import "./MobileComposer.css";

export interface MobileComposerProps {
  connectionReady: boolean;
  jumpBottomSlot?: React.ReactNode;
  draftKey: string;
  topicId: string;
  leadAgentId?: string;
  fallbackAgentId?: string;
  agents: Agent[];
  isCatGroup?: boolean;
  isDirectFriendChat?: boolean;
  groupMembers?: readonly CatGroupMember[];
  harnesses: DetectedHarness[];
  agentEfforts: Record<string, string>;
  onChangeAgentEfforts: (next: Record<string, string>) => Promise<void>;
  activeAgents: string[];
  isWorking: boolean;
  endlessMode?: boolean;
  queue: TopicQueueSnapshot | null;
  onQueueChange: (next: TopicQueueSnapshot) => void;
  onSend: (
    content: string,
    attachmentIds: string[],
    delivery?: DeliveryMode,
    quote?: MessageQuote,
    attachments?: Attachment[],
  ) => Promise<{ queued?: boolean }>;
  onCancel: (keepQueue?: boolean, agentId?: string) => Promise<void>;
  onFocusChange: (focused: boolean) => void;
  onToast: (msg: string) => void;
  onOpenLightbox: (img: LightboxOpenRequest) => void;
  externalFillRequest?: { id: number; text: string; files?: File[] } | null;
}

interface FailedRecoverDraft {
  text: string;
  attachments: DraftAttachment[];
  quote?: MessageQuote;
  reason: string;
}

interface UseMobileComposerSendOptions {
  connectionReady: boolean;
  draftRef: React.MutableRefObject<{ text: string; attachments: DraftAttachment[]; quote?: MessageQuote }>;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  inputEpochRef: React.MutableRefObject<number>;
  composingRef: React.MutableRefObject<boolean>;
  justEndedComposeRef: React.MutableRefObject<boolean>;
  justEndedTimerRef: React.MutableRefObject<number | null>;
  lastSentGuardRef: React.MutableRefObject<{ raw: string; guardUntil: number }>;
  hasUploading: boolean;
  hasErrorAttachment: boolean;
  onDraftChange: ReturnType<typeof useTopicDraft>[1];
  onFocusChange: (focused: boolean) => void;
  onSend: MobileComposerProps["onSend"];
  onToast: (msg: string) => void;
  setFocused: (v: boolean) => void;
  setExpanded: (v: boolean) => void;
  setSelection: (s: { start: number; end: number }) => void;
  setDismissedTriggerKey: (k: string | null) => void;
  setInputEpoch: (n: number) => void;
}

function clearComposerTextareaAndScheduleGuard(
  ta: HTMLTextAreaElement | null,
  inputRef: React.RefObject<HTMLTextAreaElement | null>,
  lastSentGuardRef: React.MutableRefObject<{ raw: string; guardUntil: number }>,
  raw: string,
  onDraftChange: ReturnType<typeof useTopicDraft>[1],
) {
  if (ta) {
    ta.value = "";
    ta.style.height = "24px";
    if (document.activeElement === ta) {
      ta.blur();
      ta.value = "";
    }
  }
  window.requestAnimationFrame(() => {
    const el = inputRef.current;
    if (el && isStalePostSendEcho(el.value, raw, Date.now(), lastSentGuardRef.current.guardUntil)) {
      el.value = "";
      el.style.height = "24px";
      onDraftChange((prev) =>
        isStalePostSendEcho(prev.text, raw, Date.now(), lastSentGuardRef.current.guardUntil)
          ? { ...prev, text: "" }
          : prev,
      );
    }
  });
}

function useMobileComposerSend(opts: UseMobileComposerSendOptions) {
  const {
    draftRef, inputRef, inputEpochRef, composingRef, justEndedComposeRef, justEndedTimerRef,
    lastSentGuardRef, hasUploading, hasErrorAttachment, onDraftChange, onFocusChange, onSend,
    onToast, setFocused, setExpanded, setSelection, setDismissedTriggerKey, setInputEpoch,
  } = opts;
  const { L } = useI18n();
  const [sending, setSending] = useState(false);
  const [failedRecoverDraft, setFailedRecoverDraft] = useState<FailedRecoverDraft | null>(null);
  const canSend = opts.connectionReady && !sending && !hasUploading && !hasErrorAttachment;

  const handleSend = useCallback(
    async (delivery?: DeliveryMode) => {
      if (!canSend) return;
      const ta = inputRef.current;
      const raw = (ta ? ta.value : draftRef.current.text).trim();
      const attsSnapshot = draftRef.current.attachments.filter(
        (a) => a.status === "ready" && a.server?.id,
      );
      const quoteSnapshot = draftRef.current.quote;
      const attIds = attsSnapshot.map((a) => a.server!.id);
      if (!raw && attIds.length === 0) return;

      const nextEpoch = inputEpochRef.current + 1;
      inputEpochRef.current = nextEpoch;
      lastSentGuardRef.current = { raw, guardUntil: Date.now() + 900 };
      composingRef.current = false;
      justEndedComposeRef.current = false;
      if (justEndedTimerRef.current !== null) {
        window.clearTimeout(justEndedTimerRef.current);
        justEndedTimerRef.current = null;
      }

      setFocused(false);
      setExpanded(false);
      onFocusChange(false);
      setSelection({ start: 0, end: 0 });
      setDismissedTriggerKey(null);
      setFailedRecoverDraft(null);
      setSending(true);
      setInputEpoch(nextEpoch);
      onDraftChange(EMPTY_DRAFT);
      clearComposerTextareaAndScheduleGuard(ta, inputRef, lastSentGuardRef, raw, onDraftChange);

      try {
        const readyAtts = attsSnapshot.map((a) => a.server!);
        const res = await onSend(
          raw,
          attIds,
          delivery,
          quoteSnapshot,
          readyAtts.length > 0 ? readyAtts : undefined,
        );
        for (const att of attsSnapshot) {
          if (att.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(att.previewUrl);
        }
        if (res.queued) onToast(L("已排入队列", "Added to queue"));
      } catch (err) {
        const msg = err instanceof Error ? err.message : L("发送失败", "Failed to send");
        setFailedRecoverDraft({
          text: raw,
          attachments: attsSnapshot,
          ...(quoteSnapshot ? { quote: quoteSnapshot } : {}),
          reason: msg,
        });
        onToast(
          isUncertainSendError(msg)
            ? L("网络波动，如未发出可点上方恢复文字", "Network hiccup — tap Restore above if it wasn't delivered")
            : msg,
        );
      } finally {
        setSending(false);
      }
    },
    [
      canSend, draftRef, inputRef, inputEpochRef,
      composingRef, justEndedComposeRef, justEndedTimerRef, lastSentGuardRef, onDraftChange,
      onFocusChange, onSend, onToast, setFocused, setExpanded, setSelection, setDismissedTriggerKey,
      setInputEpoch, L,
    ],
  );

  return { canSend, sending, failedRecoverDraft, setFailedRecoverDraft, handleSend };
}

interface MobileComposerTextareaProps {
  draftKey: string;
  inputEpoch: number;
  inputEpochRef: React.MutableRefObject<number>;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  queueAwareBusy: boolean;
  value: string;
  composingRef: React.MutableRefObject<boolean>;
  justEndedComposeRef: React.MutableRefObject<boolean>;
  justEndedTimerRef: React.MutableRefObject<number | null>;
  lastSentGuardRef: React.MutableRefObject<{ raw: string; guardUntil: number }>;
  hasActiveTrigger: boolean;
  triggerKey: string | null;
  onFocusStateChange: (focused: boolean) => void;
  onDraftChange: ReturnType<typeof useTopicDraft>[1];
  onSelectionChange: (sel: { start: number; end: number }) => void;
  onPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  onDismissTrigger: (key: string) => void;
}

function MobileComposerTextarea(props: MobileComposerTextareaProps) {
  const {
    draftKey, inputEpoch, inputEpochRef, inputRef, queueAwareBusy, value,
    composingRef, justEndedComposeRef, justEndedTimerRef, lastSentGuardRef,
    hasActiveTrigger, triggerKey, onFocusStateChange, onDraftChange, onSelectionChange,
    onPaste, onDismissTrigger,
  } = props;
  const { L } = useI18n();
  const isStaleEpoch = () => inputEpoch !== inputEpochRef.current;

  return (
    <textarea
      key={`${draftKey}:${inputEpoch}`}
      ref={inputRef}
      className="m-composer-input"
      rows={1}
      enterKeyHint="enter"
      placeholder={
        queueAwareBusy
          ? L("输入随时插话或排队…", "Steer live or add to queue…")
          : L("输入消息，@ 点名，或语音听写…", "Message, @ mention, or dictate…")
      }
      value={value}
      onFocus={() => { if (!isStaleEpoch()) onFocusStateChange(true); }}
      onBlur={() => { if (!isStaleEpoch()) onFocusStateChange(false); }}
      onCompositionStart={() => {
        if (isStaleEpoch()) return;
        composingRef.current = true;
        justEndedComposeRef.current = false;
        if (justEndedTimerRef.current !== null) {
          window.clearTimeout(justEndedTimerRef.current);
          justEndedTimerRef.current = null;
        }
      }}
      onCompositionEnd={(e) => {
        if (isStaleEpoch()) return;
        composingRef.current = false;
        justEndedComposeRef.current = true;
        if (justEndedTimerRef.current !== null) window.clearTimeout(justEndedTimerRef.current);
        justEndedTimerRef.current = window.setTimeout(() => {
          justEndedComposeRef.current = false;
          justEndedTimerRef.current = null;
        }, 60);
        const guard = lastSentGuardRef.current;
        if (isStalePostSendEcho(e.currentTarget.value, guard.raw, Date.now(), guard.guardUntil)) {
          e.currentTarget.value = "";
          onDraftChange((prev) => (prev.text ? { ...prev, text: "" } : prev));
        }
      }}
      onChange={(e) => {
        if (isStaleEpoch()) return;
        const val = e.target.value;
        const guard = lastSentGuardRef.current;
        if (isStalePostSendEcho(val, guard.raw, Date.now(), guard.guardUntil)) {
          e.target.value = "";
          onDraftChange((prev) => (prev.text ? { ...prev, text: "" } : prev));
          return;
        }
        onSelectionChange({ start: e.target.selectionStart ?? val.length, end: e.target.selectionEnd ?? val.length });
        onDraftChange((prev) => ({ ...prev, text: val }));
      }}
      onSelect={(e) => {
        if (isStaleEpoch()) return;
        onSelectionChange({ start: e.currentTarget.selectionStart ?? 0, end: e.currentTarget.selectionEnd ?? 0 });
      }}
      onPaste={(e) => { if (!isStaleEpoch()) onPaste(e); }}
      onKeyDown={(e) => {
        if (isStaleEpoch() || isImeComposing(e, composingRef.current, justEndedComposeRef.current)) return;
        if (e.key === "Escape" && hasActiveTrigger && triggerKey) {
          e.preventDefault();
          onDismissTrigger(triggerKey);
          return;
        }
      }}
    />
  );
}

type ComposerSheet = "none" | "mention" | "effort" | "stop" | "attachment";

function MobileComposerSheetsGroup({
  activeSheet,
  isCatGroup,
  isDirectFriendChat,
  routing,
  harnesses,
  agentEfforts,
  endlessMode,
  onClose,
  onSelectEffortTab,
  onChangeAgentEfforts,
  onCancel,
}: {
  activeSheet: ComposerSheet;
  isCatGroup: boolean;
  isDirectFriendChat: boolean;
  routing: ReturnType<typeof useMobileComposerRouting>;
  harnesses: DetectedHarness[];
  agentEfforts: Record<string, string>;
  endlessMode: boolean;
  onClose: () => void;
  onSelectEffortTab: (id: string) => void;
  onChangeAgentEfforts: (next: Record<string, string>) => Promise<void>;
  onCancel: (keepQueue?: boolean, agentId?: string) => Promise<void>;
}) {
  return (
    <>
      <MobileMentionSheet
        open={activeSheet === "mention"}
        onClose={onClose}
        isCatGroup={isCatGroup}
        isDirectFriendChat={isDirectFriendChat}
        hasExplicitMention={routing.hasExplicitMention}
        mentionedAll={routing.mentionedAll}
        mentionedAgentIds={routing.mentionedAgentIds}
        readyAgents={routing.readyAgents}
        routingTargets={routing.routingSummary.targets}
        harnesses={harnesses}
        agentEfforts={agentEfforts}
        onClearAll={routing.clearAllMentions}
        onToggleAll={routing.toggleMentionAll}
        onToggleAgent={routing.toggleMentionAgent}
      />
      <MobileEffortSheet
        open={activeSheet === "effort"}
        onClose={onClose}
        activeEffortAgent={routing.activeEffortAgent}
        effortCapableAgents={routing.effortCapableAgents}
        effortMetaById={routing.effortMetaById}
        agentEfforts={agentEfforts}
        harnesses={harnesses}
        onSelectTab={onSelectEffortTab}
        onChangeAgentEfforts={onChangeAgentEfforts}
      />
      <MobileStopAgentsSheet
        open={activeSheet === "stop"}
        onClose={onClose}
        activeAgentItems={routing.activeAgentItems}
        harnesses={harnesses}
        agentEfforts={agentEfforts}
        endlessMode={endlessMode}
        onCancel={onCancel}
      />
    </>
  );
}

function useMobileComposerSyncEffects({
  externalFillRequest,
  draftText,
  topicId,
  draftKey,
  inputEpoch,
  expanded,
  isLongDraft,
  dragHeightPx,
  inputRef,
  composingRef,
  justEndedComposeRef,
  justEndedTimerRef,
  lastSentGuardRef,
  onDraftChange,
  onUploadFiles,
  onLongDraftChange,
  onResetState,
}: {
  externalFillRequest?: { id: number; text: string; files?: File[] } | null;
  draftText: string;
  topicId: string;
  draftKey: string;
  inputEpoch: number;
  expanded: boolean;
  isLongDraft: boolean;
  dragHeightPx: number | null;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  composingRef: React.MutableRefObject<boolean>;
  justEndedComposeRef: React.MutableRefObject<boolean>;
  justEndedTimerRef: React.MutableRefObject<number | null>;
  lastSentGuardRef: React.MutableRefObject<{ raw: string; guardUntil: number }>;
  onDraftChange: ReturnType<typeof useTopicDraft>[1];
  onUploadFiles: (files: File[]) => void;
  onLongDraftChange: (long: boolean) => void;
  onResetState: () => void;
}) {
  const lastAppliedFillIdRef = useRef<number | null>(null);
  const onResetRef = useRef(onResetState);
  onResetRef.current = onResetState;
  const onUploadFilesRef = useRef(onUploadFiles);
  onUploadFilesRef.current = onUploadFiles;

  useEffect(() => {
    if (!externalFillRequest || lastAppliedFillIdRef.current === externalFillRequest.id) return;
    lastAppliedFillIdRef.current = externalFillRequest.id;
    if (externalFillRequest.text) {
      onDraftChange((prev) => ({
        ...prev,
        text: prev.text.trim()
          ? `${prev.text}\n${externalFillRequest.text}`
          : externalFillRequest.text,
      }));
      window.setTimeout(() => {
        const ta = inputRef.current;
        if (ta) {
          ta.focus();
          ta.setSelectionRange(ta.value.length, ta.value.length);
        }
      }, 30);
    }
    if (externalFillRequest.files && externalFillRequest.files.length > 0) {
      onUploadFilesRef.current(externalFillRequest.files);
    }
  }, [externalFillRequest, onDraftChange, inputRef]);

  useEffect(() => {
    composingRef.current = false;
    justEndedComposeRef.current = false;
    lastSentGuardRef.current = { raw: "", guardUntil: 0 };
    onResetRef.current();
  }, [topicId, draftKey, composingRef, justEndedComposeRef, lastSentGuardRef]);

  useEffect(
    () => () => {
      if (justEndedTimerRef.current !== null) window.clearTimeout(justEndedTimerRef.current);
    },
    [justEndedTimerRef],
  );

  useEffect(() => {
    const ta = inputRef.current;
    if (!ta) return;
    if (expanded) {
      ta.style.height = "";
      onLongDraftChange(draftText.length >= 60 || draftText.includes("\n"));
      return;
    }
    if (dragHeightPx !== null) {
      ta.style.height = `${dragHeightPx}px`;
      return;
    }
    ta.style.height = "auto";
    const sh = ta.scrollHeight;
    ta.style.height = `${Math.min(168, Math.max(24, sh))}px`;
    onLongDraftChange(sh >= 72);
  }, [draftText, topicId, inputEpoch, expanded, isLongDraft, dragHeightPx, inputRef, onLongDraftChange]);
}

function useMobileComposerController(props: MobileComposerProps) {
  const {
    draftKey, topicId, leadAgentId = "", fallbackAgentId = "", agents, isCatGroup = false,
    isDirectFriendChat = false, harnesses, agentEfforts,
    activeAgents, isWorking, queue, onSend, onFocusChange, onToast, externalFillRequest,
  } = props;
  const [draft, onDraftChange] = useTopicDraft(draftKey);
  const [activeSheet, setActiveSheet] = useState<ComposerSheet>("none");
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [effortTabId, setEffortTabId] = useState("");
  const [selection, setSelection] = useState<{ start: number; end: number }>({ start: 0, end: 0 });
  const [focused, setFocused] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [isLongDraft, setIsLongDraft] = useState(false);
  const [inputEpoch, setInputEpoch] = useState(0);

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const inputEpochRef = useRef(0);
  const composingRef = useRef(false);
  const justEndedComposeRef = useRef(false);
  const justEndedTimerRef = useRef<number | null>(null);
  const lastSentGuardRef = useRef<{ raw: string; guardUntil: number }>({ raw: "", guardUntil: 0 });
  const draftRef = useRef(draft);
  draftRef.current = draft;

  useEffect(
    () =>
      registerDraftInserters(draftKey, {
        focus: () => {
          window.setTimeout(() => inputRef.current?.focus(), 20);
        },
      }),
    [draftKey],
  );

  // Uploads finish against their own draft. Only the visible composer may show their toast.
  const visibleDraft = useRef<string | null>(draftKey);
  useLayoutEffect(() => {
    visibleDraft.current = draftKey;
    return () => { visibleDraft.current = null; };
  }, [draftKey]);
  const showAttachmentToast = useCallback((message: string) => {
    if (visibleDraft.current === draftKey) onToast(message);
  }, [draftKey, onToast]);
  const attachments = useMobileComposerAttachments({ topicId, draftRef, onDraftChange, onToast: showAttachmentToast });
  const routing = useMobileComposerRouting({
    draftText: draft.text, agents, isCatGroup, isDirectFriendChat, activeAgents, isWorking, leadAgentId, fallbackAgentId,
    harnesses, agentEfforts, effortTabId, onDraftChange,
  });
  const mentions = useMobileInlineMentions({
    focused, draftText: draft.text, selection, readyAgents: routing.readyAgents, harnesses,
    agentEfforts, isCatGroup, isDirectFriendChat, draftRef, inputRef, onDraftChange, setSelection,
  });

  const hasUploading = draft.attachments.some((a) => a.status === "uploading");
  const hasErrorAttachment = draft.attachments.some((a) => a.status === "error");
  const hasContent =
    draft.text.trim().length > 0 ||
    draft.attachments.some((a) => a.status === "ready" && a.server?.id);

  const expandDrag = useMobileComposerExpandDrag(inputRef, expanded, setExpanded);

  const sendState = useMobileComposerSend({
    connectionReady: props.connectionReady,
    draftRef, inputRef, inputEpochRef, composingRef, justEndedComposeRef, justEndedTimerRef,
    lastSentGuardRef, hasUploading, hasErrorAttachment, onDraftChange, onFocusChange, onSend,
    onToast, setFocused, setExpanded, setSelection, setDismissedTriggerKey: mentions.setDismissedTriggerKey,
    setInputEpoch,
  });

  useMobileComposerSyncEffects({
    externalFillRequest, draftText: draft.text, topicId, draftKey, inputEpoch, expanded, isLongDraft,
    dragHeightPx: expandDrag.dragHeightPx, inputRef,
    composingRef, justEndedComposeRef, justEndedTimerRef, lastSentGuardRef, onDraftChange,
    onUploadFiles: attachments.uploadFiles,
    onLongDraftChange: setIsLongDraft,
    onResetState: () => {
      sendState.setFailedRecoverDraft(null);
      setActiveSheet("none");
      setEmojiOpen(false);
      setExpanded(false);
    },
  });

  const { L } = useI18n();
  const queueAwareBusy = isWorking || routing.activeAgentItems.length > 0 || Boolean(queue?.paused);

  const clearQuote = useCallback(() => {
    onDraftChange((prev) => {
      if (!prev.quote) return prev;
      const { quote: _drop, ...rest } = prev;
      return rest;
    });
  }, [onDraftChange]);

  const restoreFailedDraft = useCallback(() => {
    const failed = sendState.failedRecoverDraft;
    if (!failed) return;
    onDraftChange({
      text: failed.text,
      attachments: failed.attachments,
      ...(failed.quote ? { quote: failed.quote } : {}),
    });
    sendState.setFailedRecoverDraft(null);
    window.setTimeout(() => inputRef.current?.focus(), 20);
  }, [sendState, onDraftChange]);

  const handleFocusStateChange = useCallback((f: boolean) => {
    setFocused(f);
    if (f) {
      setEmojiOpen(false);
      setActiveSheet((prev) => (prev === "attachment" ? "none" : prev));
    }
    onFocusChange(f);
  }, [onFocusChange]);

  const togglePlus = useCallback(() => {
    const nextOpen = activeSheet !== "attachment";
    if (nextOpen && !attachments.getUploadRoom()) return;
    inputRef.current?.blur();
    setEmojiOpen(false);
    setActiveSheet(nextOpen ? "attachment" : "none");
  }, [activeSheet, attachments]);

  const toggleEmoji = useCallback(() => {
    setEmojiOpen((prev) => {
      const next = !prev;
      if (next) {
        inputRef.current?.blur();
        setActiveSheet((sheet) => (sheet === "attachment" ? "none" : sheet));
      }
      return next;
    });
  }, []);

  const sendSticker = useCallback(async (sticker: LocalSticker) => {
    if (!props.connectionReady) throw new Error(L("正在重连，请稍后发送", "Reconnecting. Try again shortly."));
    const att = await stickersApi.attachSticker(sticker.id, topicId);
    const quote = draftRef.current.quote;
    await onSend("", [att.id], queueAwareBusy ? "queue" : undefined, quote, [att]);
    if (quote) clearQuote();
  }, [props.connectionReady, L, topicId, onSend, queueAwareBusy, clearQuote]);

  return {
    draft, onDraftChange, activeSheet, setActiveSheet, emojiOpen, setEmojiOpen, setEffortTabId,
    setSelection, setFocused, expanded, setExpanded, isLongDraft, expandDrag,
    inputEpoch, inputRef, inputEpochRef, composingRef, justEndedComposeRef,
    justEndedTimerRef, lastSentGuardRef, attachments, routing, mentions, hasUploading, hasContent,
    queueAwareBusy, clearQuote, restoreFailedDraft, handleFocusStateChange, togglePlus, toggleEmoji,
    sendSticker,
    ...sendState,
    canSend: sendState.canSend && hasContent,
  };
}

export function MobileComposer(props: MobileComposerProps) {
  const {
    draftKey, topicId, harnesses, agentEfforts, onChangeAgentEfforts, endlessMode = false,
    queue, onQueueChange, onCancel, onFocusChange, onToast, onOpenLightbox,
  } = props;
  const c = useMobileComposerController(props);
  const { L } = useI18n();
  useMobileDismiss(Boolean(c.mentions.effectiveTrigger && !c.emojiOpen && c.activeSheet === "none"),
    () => c.mentions.setDismissedTriggerKey(c.mentions.triggerKey));
  useMobileDismiss(c.emojiOpen, () => c.setEmojiOpen(false));
  useMobileDismiss(c.activeSheet === "attachment", () => c.setActiveSheet("none"));
  useMobileDismiss(c.expanded && !c.emojiOpen && c.activeSheet === "none", () => c.setExpanded(false));

  // Removing a focused textarea on disconnect may not dispatch blur.
  useEffect(() => () => onFocusChange(false), [onFocusChange]);

  const plusOpen = c.activeSheet === "attachment";
  const wrapClass = `m-composer-wrap${c.expanded ? " is-expanded" : ""}${c.expandDrag.dragging ? " is-dragging" : ""}`;
  const boxClass = `m-composer-box${c.isLongDraft ? " is-long" : ""}${c.expandDrag.dragging ? " is-dragging" : ""}`;

  return (
    <>
      {c.expanded && (
        <div className="m-composer-backdrop" aria-hidden="true" onClick={() => c.setExpanded(false)} />
      )}
      <div
        className={wrapClass}
        style={
          c.expanded && c.expandDrag.dragOffsetY > 0
            ? { transform: `translate3d(0, ${c.expandDrag.dragOffsetY}px, 0)` }
            : undefined
        }
      >
        {c.failedRecoverDraft && (
          <MobileComposerRecoverBar
            reason={c.failedRecoverDraft.reason}
            onRestore={c.restoreFailedDraft}
            onDismiss={() => c.setFailedRecoverDraft(null)}
          />
        )}
        {!c.expanded && (
          <MobileComposerQueueDock
            topicId={topicId} draftKey={draftKey} queue={queue}
            onQueueChange={onQueueChange} onDraftChange={c.onDraftChange} onToast={onToast}
          />
        )}
        {c.mentions.effectiveTrigger && (
          <MobileComposerInlineMentions
            candidates={c.mentions.candidates}
            onSelect={c.mentions.applyInlineMention}
          />
        )}
        <div className={boxClass}>
          <MobileComposerExpandChrome
            expanded={c.expanded}
            charCount={c.draft.text.length}
            grabHandlers={c.expandDrag.grabHandlers}
            onCollapse={() => c.setExpanded(false)}
          />
          {c.draft.quote && (
            <MessageQuoteBar
              variant="composer"
              compact
              quote={c.draft.quote}
              groupMembers={props.groupMembers}
              onClear={c.clearQuote}
            />
          )}
          <MobileComposerAttachmentStrip
            attachments={c.draft.attachments} uploadingSpinner={<Loader2 size={12} className="spin" />}
            onOpenLightbox={onOpenLightbox} onRemove={c.attachments.removeDraftAttachment}
            onRetry={c.attachments.retryDraftAttachment}
          />
          <div className="m-composer-input-row">
            <MobileComposerTextarea
              draftKey={draftKey} inputEpoch={c.inputEpoch} inputEpochRef={c.inputEpochRef}
              inputRef={c.inputRef} queueAwareBusy={c.queueAwareBusy} value={c.draft.text}
              composingRef={c.composingRef} justEndedComposeRef={c.justEndedComposeRef}
              justEndedTimerRef={c.justEndedTimerRef} lastSentGuardRef={c.lastSentGuardRef}
              hasActiveTrigger={Boolean(c.mentions.effectiveTrigger)} triggerKey={c.mentions.triggerKey}
              onFocusStateChange={c.handleFocusStateChange}
              onDraftChange={c.onDraftChange} onSelectionChange={c.setSelection}
              onPaste={c.attachments.handlePaste}
              onDismissTrigger={(k) => c.mentions.setDismissedTriggerKey(k)}
            />
            {!c.expanded && c.isLongDraft && (
              <button
                type="button"
                className="m-expand-btn"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => c.setExpanded(true)}
                title={L("全屏编辑长文", "Expand editor")}
                aria-label={L("全屏编辑长文", "Expand editor")}
              >
                <Maximize2 size={14} />
              </button>
            )}
          </div>
          <MobileComposerToolbar
            jumpBottomSlot={c.expanded ? undefined : props.jumpBottomSlot}
            hasExplicitMention={c.routing.hasExplicitMention} mentionedAll={c.routing.mentionedAll}
            stackAgents={c.routing.stackAgents} stackOverflow={c.routing.stackOverflow}
            routingShortLabel={c.routing.routingShortLabel}
            onOpenMentionSheet={() => c.setActiveSheet("mention")}
            primaryEffortDisplay={c.routing.primaryEffortDisplay}
            onOpenEffortSheet={() => {
              c.setEffortTabId(c.routing.primaryEffortAgent?.id ?? "");
              c.setActiveSheet("effort");
            }}
            plusOpen={plusOpen}
            onPickFiles={c.togglePlus}
            emojiOpen={c.emojiOpen}
            onToggleEmoji={c.toggleEmoji}
            queueAwareBusy={c.queueAwareBusy}
            hasContent={c.hasContent} canSend={c.canSend} busySpinner={<Loader2 size={14} className="spin" />}
            isSendingOrUploading={c.sending || c.hasUploading}
            activeAgentCount={c.routing.activeAgentItems.length} endlessMode={endlessMode}
            onStopClick={() => (c.routing.activeAgentItems.length > 1 ? c.setActiveSheet("stop") : void onCancel(true))}
            onSend={(delivery) => void c.handleSend(delivery)}
          />
        </div>
        {c.emojiOpen && (
          <Suspense fallback={null}>
            <EmojiStickerPicker
              variant="mobile"
              open={c.emojiOpen}
              onClose={() => c.setEmojiOpen(false)}
              onInsertToken={(token) => c.onDraftChange((prev) => ({ ...prev, text: prev.text + token }))}
              onBackspace={() => c.onDraftChange((prev) => ({ ...prev, text: backspaceEmoteOrChar(prev.text) }))}
              onSendSticker={c.sendSticker}
            />
          </Suspense>
        )}
        <MobileAttachmentPicker
          key={draftKey}
          draftKey={draftKey}
          open={plusOpen}
          onClose={() => c.setActiveSheet("none")}
          onChange={c.attachments.handleFileInputChange}
          onToggleExpand={() => c.setExpanded((v) => !v)}
        />
        <MobileComposerSheetsGroup
          activeSheet={c.activeSheet}
          isCatGroup={props.isCatGroup ?? false}
          isDirectFriendChat={props.isDirectFriendChat ?? false}
          routing={c.routing} harnesses={harnesses}
          agentEfforts={agentEfforts} endlessMode={endlessMode}
          onClose={() => c.setActiveSheet("none")} onSelectEffortTab={c.setEffortTabId}
          onChangeAgentEfforts={onChangeAgentEfforts} onCancel={onCancel}
        />
      </div>
    </>
  );
}
