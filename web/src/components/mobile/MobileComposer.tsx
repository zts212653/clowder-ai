import { Loader2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  stickersApi,
  type Agent,
  type DeliveryMode,
  type DetectedHarness,
  type LocalSticker,
  type TopicQueueSnapshot,
} from "../../lib/api";
import { backspaceEmoteOrChar } from "../../lib/catEmotes";
import {
  applyCompletionReplacement,
  detectCompletionTrigger,
  filterAndRankMentions,
} from "../../lib/composerCompletion";
import { EMPTY_DRAFT, useTopicDraft, type DraftAttachment } from "../../lib/draftStore";
import { useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import { isStalePostSendEcho, isUncertainSendError } from "../../lib/mobileSheet";
import type { LightboxOpenRequest } from "../../lib/topicImages";
import { findCatCafePreset, useUIStyle } from "../../lib/uiStyle";
import { resolveFormattedAgentRuntime } from "../../ui/AgentAvatar";
import { EmojiStickerPicker } from "../../ui/EmojiStickerPicker";
import { MobileAttachmentPicker } from "./MobileAttachmentPicker";
import {
  MobileComposerAttachmentStrip,
  MobileComposerInlineMentions,
  MobileComposerRecoverBar,
  MobileComposerToolbar,
  type InlineMentionCandidate,
} from "./MobileComposerBar";
import { MobileComposerQueueDock } from "./MobileComposerQueueDock";
import {
  MobileEffortSheet,
  MobileMentionSheet,
  MobileStopAgentsSheet,
} from "./MobileComposerSheets";
import { useMobileComposerAttachments } from "./useMobileComposerAttachments";
import { useMobileComposerRouting } from "./useMobileComposerRouting";
import "./MobileComposer.css";

export interface MobileComposerProps {
  jumpBottomSlot?: React.ReactNode;
  draftKey: string;
  topicId: string;
  leadAgentId?: string;
  fallbackAgentId?: string;
  agents: Agent[];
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
  reason: string;
}

function buildInlineMentionCandidates(
  query: string,
  readyAgents: Agent[],
  presets: ReturnType<typeof useUIStyle>["presets"],
  harnesses: DetectedHarness[],
  agentEfforts: Record<string, string>,
  L: (zh: string, en: string) => string,
): InlineMentionCandidate[] {
  const items: InlineMentionCandidate[] = [
    ...readyAgents.map((a) => {
      const extraAliases: string[] = [];
      if (!a.customName) {
        const preset = findCatCafePreset(presets, a.adapter);
        if (preset) {
          extraAliases.push(
            preset.nickname,
            ...(preset.nicknameZh ? [preset.nicknameZh] : []),
            ...(preset.nicknameEn ? [preset.nicknameEn] : []),
            preset.minimalName,
            preset.adapter,
          );
        }
      }
      return {
        id: a.id,
        handle: a.name,
        label: a.displayName,
        aliases: [...(a.aliases ?? []), ...extraAliases],
        spec: resolveFormattedAgentRuntime(a, harnesses, agentEfforts[a.id]),
        agent: a,
      };
    }),
    {
      id: "__all__",
      handle: "all",
      label: L("全体成员", "All members"),
      aliases: ["全体"],
      spec: null,
      agent: undefined,
    },
  ];
  return filterAndRankMentions(items, query);
}

function useMobileInlineMentions({
  focused,
  draftText,
  selection,
  readyAgents,
  harnesses,
  agentEfforts,
  draftRef,
  inputRef,
  onDraftChange,
  setSelection,
}: {
  focused: boolean;
  draftText: string;
  selection: { start: number; end: number };
  readyAgents: Agent[];
  harnesses: DetectedHarness[];
  agentEfforts: Record<string, string>;
  draftRef: React.MutableRefObject<{ text: string; attachments: DraftAttachment[] }>;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  onDraftChange: ReturnType<typeof useTopicDraft>[1];
  setSelection: (s: { start: number; end: number }) => void;
}) {
  const { L } = useI18n();
  const { presets } = useUIStyle();
  const [dismissedTriggerKey, setDismissedTriggerKey] = useState<string | null>(null);

  const activeTrigger = useMemo(() => {
    if (!focused) return null;
    const trig = detectCompletionTrigger(draftText, selection.start, selection.end);
    return trig?.kind === "mention" ? trig : null;
  }, [focused, draftText, selection.start, selection.end]);

  const triggerKey = activeTrigger ? `mention:${activeTrigger.start}` : null;
  const effectiveTrigger =
    activeTrigger && triggerKey !== dismissedTriggerKey ? activeTrigger : null;

  useEffect(() => {
    if (triggerKey === null || (dismissedTriggerKey !== null && dismissedTriggerKey !== triggerKey)) {
      setDismissedTriggerKey(null);
    }
  }, [triggerKey, dismissedTriggerKey]);

  const candidates = useMemo(
    () =>
      effectiveTrigger
        ? buildInlineMentionCandidates(
            effectiveTrigger.query,
            readyAgents,
            presets,
            harnesses,
            agentEfforts,
            L,
          )
        : [],
    [effectiveTrigger, readyAgents, presets, harnesses, agentEfforts, L],
  );

  const applyInlineMention = useCallback(
    (item: InlineMentionCandidate) => {
      if (!effectiveTrigger) return;
      const { text: nextText, caret: nextCaret } = applyCompletionReplacement(
        draftRef.current.text,
        effectiveTrigger,
        `@${item.handle}`,
        [item.handle, item.label, ...item.aliases],
      );
      onDraftChange((prev) => ({ ...prev, text: nextText }));
      setSelection({ start: nextCaret, end: nextCaret });
      window.setTimeout(() => {
        const ta = inputRef.current;
        if (ta) {
          ta.focus();
          ta.setSelectionRange(nextCaret, nextCaret);
        }
      }, 0);
    },
    [effectiveTrigger, draftRef, inputRef, onDraftChange, setSelection],
  );

  return { effectiveTrigger, triggerKey, candidates, applyInlineMention, setDismissedTriggerKey };
}

interface UseMobileComposerSendOptions {
  draftRef: React.MutableRefObject<{ text: string; attachments: DraftAttachment[] }>;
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
    onToast, setFocused, setSelection, setDismissedTriggerKey, setInputEpoch,
  } = opts;
  const { L } = useI18n();
  const [sending, setSending] = useState(false);
  const [failedRecoverDraft, setFailedRecoverDraft] = useState<FailedRecoverDraft | null>(null);

  const handleSend = useCallback(
    async (delivery?: DeliveryMode) => {
      if (sending || hasUploading || hasErrorAttachment) return;
      const ta = inputRef.current;
      const raw = (ta ? ta.value : draftRef.current.text).trim();
      const attsSnapshot = draftRef.current.attachments.filter(
        (a) => a.status === "ready" && a.server?.id,
      );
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
      onFocusChange(false);
      setSelection({ start: 0, end: 0 });
      setDismissedTriggerKey(null);
      setFailedRecoverDraft(null);
      setSending(true);
      setInputEpoch(nextEpoch);
      onDraftChange(EMPTY_DRAFT);
      clearComposerTextareaAndScheduleGuard(ta, inputRef, lastSentGuardRef, raw, onDraftChange);

      try {
        const res = await onSend(raw, attIds, delivery);
        for (const att of attsSnapshot) {
          if (att.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(att.previewUrl);
        }
        if (res.queued) onToast(L("已排入队列", "Added to queue"));
      } catch (err) {
        const msg = err instanceof Error ? err.message : L("发送失败", "Failed to send");
        setFailedRecoverDraft({ text: raw, attachments: attsSnapshot, reason: msg });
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
      sending, hasUploading, hasErrorAttachment, draftRef, inputRef, inputEpochRef,
      composingRef, justEndedComposeRef, justEndedTimerRef, lastSentGuardRef, onDraftChange,
      onFocusChange, onSend, onToast, setFocused, setSelection, setDismissedTriggerKey,
      setInputEpoch, L,
    ],
  );

  return { sending, failedRecoverDraft, setFailedRecoverDraft, handleSend };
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
  inputRef,
  composingRef,
  justEndedComposeRef,
  justEndedTimerRef,
  lastSentGuardRef,
  onDraftChange,
  onUploadFiles,
  onResetState,
}: {
  externalFillRequest?: { id: number; text: string; files?: File[] } | null;
  draftText: string;
  topicId: string;
  draftKey: string;
  inputEpoch: number;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  composingRef: React.MutableRefObject<boolean>;
  justEndedComposeRef: React.MutableRefObject<boolean>;
  justEndedTimerRef: React.MutableRefObject<number | null>;
  lastSentGuardRef: React.MutableRefObject<{ raw: string; guardUntil: number }>;
  onDraftChange: ReturnType<typeof useTopicDraft>[1];
  onUploadFiles: (files: File[]) => void;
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
    ta.style.height = "auto";
    ta.style.height = `${Math.min(132, Math.max(24, ta.scrollHeight))}px`;
  }, [draftText, topicId, inputEpoch, inputRef]);
}

function useMobileComposerController(props: MobileComposerProps) {
  const {
    draftKey, topicId, leadAgentId = "", fallbackAgentId = "", agents, harnesses, agentEfforts,
    activeAgents, isWorking, queue, onSend, onFocusChange, onToast, externalFillRequest,
  } = props;
  const [draft, onDraftChange] = useTopicDraft(draftKey);
  const [activeSheet, setActiveSheet] = useState<ComposerSheet>("none");
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [effortTabId, setEffortTabId] = useState("");
  const [selection, setSelection] = useState<{ start: number; end: number }>({ start: 0, end: 0 });
  const [focused, setFocused] = useState(false);
  const [inputEpoch, setInputEpoch] = useState(0);

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const inputEpochRef = useRef(0);
  const composingRef = useRef(false);
  const justEndedComposeRef = useRef(false);
  const justEndedTimerRef = useRef<number | null>(null);
  const lastSentGuardRef = useRef<{ raw: string; guardUntil: number }>({ raw: "", guardUntil: 0 });
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const attachments = useMobileComposerAttachments({ topicId, draftRef, onDraftChange, onToast });
  const routing = useMobileComposerRouting({
    draftText: draft.text, agents, activeAgents, isWorking, leadAgentId, fallbackAgentId,
    harnesses, agentEfforts, effortTabId, onDraftChange,
  });
  const mentions = useMobileInlineMentions({
    focused, draftText: draft.text, selection, readyAgents: routing.readyAgents, harnesses,
    agentEfforts, draftRef, inputRef, onDraftChange, setSelection,
  });

  const hasUploading = draft.attachments.some((a) => a.status === "uploading");
  const hasErrorAttachment = draft.attachments.some((a) => a.status === "error");
  const hasContent =
    draft.text.trim().length > 0 ||
    draft.attachments.some((a) => a.status === "ready" && a.server?.id);

  const sendState = useMobileComposerSend({
    draftRef, inputRef, inputEpochRef, composingRef, justEndedComposeRef, justEndedTimerRef,
    lastSentGuardRef, hasUploading, hasErrorAttachment, onDraftChange, onFocusChange, onSend,
    onToast, setFocused, setSelection, setDismissedTriggerKey: mentions.setDismissedTriggerKey,
    setInputEpoch,
  });

  useMobileComposerSyncEffects({
    externalFillRequest, draftText: draft.text, topicId, draftKey, inputEpoch, inputRef,
    composingRef, justEndedComposeRef, justEndedTimerRef, lastSentGuardRef, onDraftChange,
    onUploadFiles: attachments.uploadFiles,
    onResetState: () => {
      sendState.setFailedRecoverDraft(null);
      setActiveSheet("none");
      setEmojiOpen(false);
    },
  });

  return {
    draft, onDraftChange, activeSheet, setActiveSheet, emojiOpen, setEmojiOpen, setEffortTabId, setSelection, setFocused,
    inputEpoch, inputRef, inputEpochRef, composingRef, justEndedComposeRef,
    justEndedTimerRef, lastSentGuardRef, attachments, routing, mentions, hasUploading, hasContent,
    canSend: !sendState.sending && !hasUploading && !hasErrorAttachment && hasContent,
    queueAwareBusy: isWorking || routing.activeAgentItems.length > 0 || Boolean(queue?.paused),
    ...sendState,
  };
}

export function MobileComposer(props: MobileComposerProps) {
  const {
    draftKey, topicId, harnesses, agentEfforts, onChangeAgentEfforts, endlessMode = false,
    queue, onQueueChange, onCancel, onFocusChange, onToast, onOpenLightbox,
  } = props;
  const c = useMobileComposerController(props);

  // Removing a focused textarea on disconnect may not dispatch blur.
  useEffect(() => () => onFocusChange(false), [onFocusChange]);

  return (
    <div className="m-composer-wrap">
      {c.failedRecoverDraft && (
        <MobileComposerRecoverBar
          reason={c.failedRecoverDraft.reason}
          onRestore={() => {
            c.onDraftChange({ text: c.failedRecoverDraft!.text, attachments: c.failedRecoverDraft!.attachments });
            c.setFailedRecoverDraft(null);
            window.setTimeout(() => c.inputRef.current?.focus(), 20);
          }}
          onDismiss={() => c.setFailedRecoverDraft(null)}
        />
      )}
      <MobileComposerQueueDock
        topicId={topicId} draftKey={draftKey} queue={queue}
        onQueueChange={onQueueChange} onDraftChange={c.onDraftChange} onToast={onToast}
      />
      {c.mentions.effectiveTrigger && (
        <MobileComposerInlineMentions
          candidates={c.mentions.candidates}
          onSelect={c.mentions.applyInlineMention}
        />
      )}
      <div className="m-composer-box">
        <MobileComposerAttachmentStrip
          attachments={c.draft.attachments} uploadingSpinner={<Loader2 size={12} className="spin" />}
          onOpenLightbox={onOpenLightbox} onRemove={c.attachments.removeDraftAttachment}
        />
        <MobileComposerTextarea
          draftKey={draftKey} inputEpoch={c.inputEpoch} inputEpochRef={c.inputEpochRef}
          inputRef={c.inputRef} queueAwareBusy={c.queueAwareBusy} value={c.draft.text}
          composingRef={c.composingRef} justEndedComposeRef={c.justEndedComposeRef}
          justEndedTimerRef={c.justEndedTimerRef} lastSentGuardRef={c.lastSentGuardRef}
          hasActiveTrigger={Boolean(c.mentions.effectiveTrigger)} triggerKey={c.mentions.triggerKey}
          onFocusStateChange={(f) => {
            c.setFocused(f);
            if (f) c.setEmojiOpen(false);
            onFocusChange(f);
          }}
          onDraftChange={c.onDraftChange} onSelectionChange={c.setSelection}
          onPaste={c.attachments.handlePaste}
          onDismissTrigger={(k) => c.mentions.setDismissedTriggerKey(k)}
        />
        <MobileComposerToolbar
          jumpBottomSlot={props.jumpBottomSlot}
          hasExplicitMention={c.routing.hasExplicitMention} mentionedAll={c.routing.mentionedAll}
          stackAgents={c.routing.stackAgents} stackOverflow={c.routing.stackOverflow}
          routingShortLabel={c.routing.routingShortLabel}
          onOpenMentionSheet={() => c.setActiveSheet("mention")}
          primaryEffortDisplay={c.routing.primaryEffortDisplay}
          onOpenEffortSheet={() => {
            c.setEffortTabId(c.routing.primaryEffortAgent?.id ?? "");
            c.setActiveSheet("effort");
          }}
          onPickFiles={() => {
            if (!c.attachments.getUploadRoom()) return;
            c.inputRef.current?.blur();
            c.setEmojiOpen(false);
            c.setActiveSheet("attachment");
          }}
          emojiOpen={c.emojiOpen}
          onToggleEmoji={() => {
            c.setEmojiOpen((prev) => {
              const next = !prev;
              if (next) c.inputRef.current?.blur();
              return next;
            });
          }}
          queueAwareBusy={c.queueAwareBusy}
          hasContent={c.hasContent} canSend={c.canSend} busySpinner={<Loader2 size={14} className="spin" />}
          isSendingOrUploading={c.sending || c.hasUploading}
          activeAgentCount={c.routing.activeAgentItems.length} endlessMode={endlessMode}
          onStopClick={() => (c.routing.activeAgentItems.length > 1 ? c.setActiveSheet("stop") : void onCancel(true))}
          onSend={(delivery) => void c.handleSend(delivery)}
        />
      </div>
      <EmojiStickerPicker
        variant="mobile"
        open={c.emojiOpen}
        onClose={() => c.setEmojiOpen(false)}
        onInsertToken={(token) => {
          c.onDraftChange((prev) => ({ ...prev, text: prev.text + token }));
        }}
        onBackspace={() => {
          c.onDraftChange((prev) => ({ ...prev, text: backspaceEmoteOrChar(prev.text) }));
        }}
        onSendSticker={async (sticker: LocalSticker) => {
          const att = await stickersApi.attachSticker(sticker.id, topicId);
          await props.onSend("", [att.id], c.queueAwareBusy ? "queue" : undefined);
        }}
      />
      <MobileAttachmentPicker
        key={draftKey}
        open={c.activeSheet === "attachment"}
        onClose={() => c.setActiveSheet("none")}
        onChange={c.attachments.handleFileInputChange}
      />
      <MobileComposerSheetsGroup
        activeSheet={c.activeSheet} routing={c.routing} harnesses={harnesses}
        agentEfforts={agentEfforts} endlessMode={endlessMode}
        onClose={() => c.setActiveSheet("none")} onSelectEffortTab={c.setEffortTabId}
        onChangeAgentEfforts={onChangeAgentEfforts} onCancel={onCancel}
      />
    </div>
  );
}
