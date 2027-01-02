import { ArrowUp, ListPlus, Paperclip, Puzzle, Smile, Square, X } from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { getActivePlugins, subscribeActivePlugins } from "../../lib/activePlugins";
import type { Agent, DeliveryMode, DetectedHarness, LocalSticker, RoutingDecision } from "../../lib/api";
import { isGroupHumanAgent, isGroupRemoteCatAgent } from "../../lib/groupMentions";
import { useI18n } from "../../lib/i18n";
import { relayClient } from "../../lib/relayClient";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { MemberMentionPicker } from "./MemberMentionPicker";

const EmojiStickerPicker = lazy(() =>
  import("../../ui/EmojiStickerPicker").then((m) => ({ default: m.EmojiStickerPicker })),
);
import { usePluginSlots } from "../../ui/usePluginSlots";

const PluginViewFrame = lazy(() =>
  import("../../ui/PluginViewFrame").then((m) => ({ default: m.PluginViewFrame })),
);
import { TopicEffortPicker } from "./TopicEffortPicker";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import "../../ui/PluginViewFrame.css";
import { queueShortcutLabel } from "./composerUtils";

const VoiceDictationControl = lazy(() =>
  import("./VoiceDictationControl").then((m) => ({ default: m.VoiceDictationControl })),
);
const localSpeechActive = () => !relayClient.isRemoteMode() && getActivePlugins().some((p) => p.hasSpeech);

interface ComposerActionBarProps {
  variant: "chat" | "draft";
  draftKey: string;
  topicId?: string;
  isCatGroup?: boolean;
  isDirectFriendChat?: boolean;
  uploadFilesOnly?: boolean;
  leftSlot?: ReactNode;
  availAgents: Agent[];
  harnesses: DetectedHarness[];
  agentEfforts?: Record<string, string>;
  onChangeAgentEfforts?: (next: Record<string, string>) => void | Promise<void>;
  draftText: string;
  onDraftTextChange: (next: string) => void;
  effectiveRoutingPreview: RoutingDecision | null;
  activeAgentItems: Agent[];
  endlessMode: boolean;
  queueAwareBusy: boolean;
  canSend: boolean;
  sending: boolean;
  hasUploading: boolean;
  sendLabel: string;
  completionOpen: boolean;
  onFocusInput: () => void;
  onInsertText: (text: string) => void;
  onPickFilesClick: () => void;
  onSendSticker?: (sticker: LocalSticker) => Promise<void>;
  onCancel?: (keepQueue?: boolean, agentId?: string) => Promise<void>;
  onSubmit: (explicitDelivery?: DeliveryMode) => void;
}

function PluginPopoverDialog({
  slot,
  onInsertText,
  onClose,
}: {
  slot: ReturnType<typeof usePluginSlots>[number];
  onInsertText: (text: string) => void;
  onClose: (focus: boolean) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="plugin-popover" role="dialog" aria-label={slot.title}>
      <div className="plugin-popover-head">
        <span>{slot.title}</span>
        <button
          type="button"
          className="plugin-popover-close"
          aria-label={L("关闭", "Close")}
          title={L("关闭", "Close")}
          onClick={() => onClose(true)}
        >
          <X size={13} />
        </button>
      </div>
      <Suspense fallback={null}>
        <PluginViewFrame
          mode="composer_toolbar"
          pluginId={slot.pluginId}
          entry={slot.entry}
          title={slot.title}
          className="plugin-popover-frame"
          onInsertText={onInsertText}
          onClose={() => onClose(false)}
        />
      </Suspense>
    </div>
  );
}

function ComposerPluginToolbar({
  pluginSlots,
  draftKey,
  topicId,
  onInsertText,
}: {
  pluginSlots: ReturnType<typeof usePluginSlots>;
  draftKey: string;
  topicId?: string;
  onInsertText: (text: string) => void;
}) {
  const [pluginOpen, setPluginOpen] = useState<{ key: string; scope: string } | null>(null);
  const openPluginKey =
    pluginOpen?.scope === `${draftKey}\0${topicId ?? ""}` ? pluginOpen.key : null;
  const pluginWrapRef = useRef<HTMLDivElement>(null);
  const pluginBtnRef = useRef<HTMLButtonElement | null>(null);

  const closePlugin = useCallback((focus: boolean) => {
    setPluginOpen(null);
    if (focus) requestAnimationFrame(() => pluginBtnRef.current?.focus());
  }, []);

  useEffect(() => setPluginOpen(null), [draftKey, topicId]);
  useEffect(() => {
    if (openPluginKey && !pluginSlots.some((slot) => slot.key === openPluginKey)) {
      setPluginOpen(null);
    }
  }, [openPluginKey, pluginSlots]);

  useEffect(() => {
    if (!openPluginKey) return;
    pluginWrapRef.current?.querySelector<HTMLButtonElement>(".plugin-popover-close")?.focus();
    const onDown = (event: MouseEvent) => {
      if (!pluginWrapRef.current?.contains(event.target as Node)) closePlugin(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closePlugin(true);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [closePlugin, openPluginKey]);

  if (pluginSlots.length === 0) return null;

  return (
    <div ref={pluginWrapRef} className="plugin-tool-wrap" style={{ display: "contents" }}>
      {pluginSlots.map((slot) => (
        <button
          key={slot.key}
          type="button"
          className="composer-tool-btn plugin-tool-btn"
          title={slot.title}
          aria-label={slot.title}
          aria-haspopup="dialog"
          aria-expanded={openPluginKey === slot.key}
          onClick={(event) => {
            pluginBtnRef.current = event.currentTarget;
            setPluginOpen(
              openPluginKey === slot.key
                ? null
                : { key: slot.key, scope: `${draftKey}\0${topicId ?? ""}` },
            );
          }}
        >
          <Puzzle size={14} />
        </button>
      ))}
      {pluginSlots.map((slot) =>
        openPluginKey === slot.key ? (
          <PluginPopoverDialog
            key={slot.key}
            slot={slot}
            onInsertText={onInsertText}
            onClose={closePlugin}
          />
        ) : null,
      )}
    </div>
  );
}

function ComposerStopMenu({
  activeAgentItems,
  endlessMode,
  onSelectStop,
}: {
  activeAgentItems: Agent[];
  endlessMode: boolean;
  onSelectStop: (agentId?: string) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="composer-stop-menu" role="menu">
      <div className="composer-stop-menu-title">
        {L("正在干活 · 点选单停", "Working · pick one to stop")}
      </div>
      {activeAgentItems.map((ag) => (
        <button
          key={ag.id}
          type="button"
          className="composer-stop-item"
          role="menuitem"
          onClick={() => onSelectStop(ag.id)}
        >
          <span className="composer-stop-item-who">
            <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
            <span className="composer-stop-item-name">{ag.displayName}</span>
          </span>
          <span className="composer-stop-item-act">
            <Square size={8.5} fill="currentColor" strokeWidth={0} />
            <span>{L("停止", "Stop")}</span>
          </span>
        </button>
      ))}
      <div className="composer-stop-divider" />
      <button
        type="button"
        className="composer-stop-item is-all"
        role="menuitem"
        onClick={() => onSelectStop()}
      >
        <span className="composer-stop-item-who">
          <Square size={10} fill="currentColor" strokeWidth={0} />
          <span className="composer-stop-item-name">
            {endlessMode
              ? L("停止全部并关闭 RSI 模式", "Stop all & disable RSI mode")
              : L(`全部停止（${activeAgentItems.length} 位）`, `Stop all (${activeAgentItems.length})`)}
          </span>
        </span>
      </button>
    </div>
  );
}

function formatStopButtonLabels(
  activeAgentItems: Agent[],
  endlessMode: boolean,
  L: (zh: string, en: string) => string,
) {
  const title = endlessMode
    ? L("停止并关闭 RSI 模式（保留待发队列）", "Stop and disable RSI mode (keep queue)")
    : activeAgentItems.length === 1
      ? L(
          `停止 ${activeAgentItems[0].displayName} 当前回合（保留待发队列）`,
          `Stop ${activeAgentItems[0].displayName}'s current turn (keep queue)`,
        )
      : L(
          `停止当前运行回合 (${activeAgentItems.length})，保留待发队列`,
          `Stop active turns (${activeAgentItems.length}), keep queue`,
        );

  const aria = endlessMode
    ? L("停止并关闭 RSI 模式", "Stop and disable RSI mode")
    : activeAgentItems.length === 1
      ? L(`停止 ${activeAgentItems[0].displayName}`, `Stop ${activeAgentItems[0].displayName}`)
      : L(`停止 (${activeAgentItems.length})`, `Stop (${activeAgentItems.length})`);

  return { title, aria };
}

function ComposerStopControl({
  activeAgentItems,
  endlessMode,
  primaryStyle,
  onCancel,
}: {
  activeAgentItems: Agent[];
  endlessMode: boolean;
  primaryStyle: boolean;
  onCancel?: (keepQueue?: boolean, agentId?: string) => Promise<void>;
}) {
  const { L } = useI18n();
  const [stopMenuOpen, setStopMenuOpen] = useState(false);
  const stopMenuRef = useRef<HTMLDivElement>(null);
  const isMultiRunning = activeAgentItems.length > 1;

  useEffect(() => {
    if (activeAgentItems.length <= 1 && stopMenuOpen) {
      setStopMenuOpen(false);
    }
  }, [activeAgentItems.length, stopMenuOpen]);

  useEffect(() => {
    if (!stopMenuOpen) return;
    const onDocDown = (e: MouseEvent) => {
      if (stopMenuRef.current && !stopMenuRef.current.contains(e.target as Node)) {
        setStopMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setStopMenuOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [stopMenuOpen]);

  if (isMultiRunning) {
    return (
      <div ref={stopMenuRef} className="composer-stop-anchor">
        <button
          type="button"
          className={primaryStyle ? "composer-stop-count-btn" : "composer-stop-ghost-btn"}
          aria-label={L(
            `选择要停止的成员 (${activeAgentItems.length})`,
            `Choose member to stop (${activeAgentItems.length})`,
          )}
          aria-expanded={stopMenuOpen}
          title={L("点选单停或全部停止（保留待发队列）", "Stop one or stop all (keep queue)")}
          onClick={() => setStopMenuOpen((v) => !v)}
        >
          <Square size={10} fill="currentColor" strokeWidth={0} />
          {primaryStyle ? (
            <span>{activeAgentItems.length}</span>
          ) : (
            <span className="composer-stop-badge">{activeAgentItems.length}</span>
          )}
        </button>
        {stopMenuOpen && (
          <ComposerStopMenu
            activeAgentItems={activeAgentItems}
            endlessMode={endlessMode}
            onSelectStop={(agentId) => {
              setStopMenuOpen(false);
              void onCancel?.(true, agentId);
            }}
          />
        )}
      </div>
    );
  }

  const labels = formatStopButtonLabels(activeAgentItems, endlessMode, L);
  return (
    <button
      type="button"
      className={primaryStyle ? "composer-stop-icon-btn" : "composer-stop-ghost-btn"}
      onClick={() => void onCancel?.(true)}
      title={labels.title}
      aria-label={labels.aria}
    >
      <Square size={primaryStyle ? 10.5 : 10} fill="currentColor" strokeWidth={0} />
    </button>
  );
}

function ComposerSendControls({
  hasRunning,
  showOnlyStop,
  activeAgentItems,
  endlessMode,
  queueAwareBusy,
  canSend,
  sending,
  hasUploading,
  sendLabel,
  onCancel,
  onSubmit,
}: Pick<
  ComposerActionBarProps,
  | "activeAgentItems"
  | "endlessMode"
  | "queueAwareBusy"
  | "canSend"
  | "sending"
  | "hasUploading"
  | "sendLabel"
  | "onCancel"
  | "onSubmit"
> & { hasRunning: boolean; showOnlyStop: boolean }) {
  const { L } = useI18n();
  if (showOnlyStop) {
    return (
      <ComposerStopControl
        activeAgentItems={activeAgentItems}
        endlessMode={endlessMode}
        primaryStyle
        onCancel={onCancel}
      />
    );
  }
  return (
    <>
      {hasRunning && (
        <ComposerStopControl
          activeAgentItems={activeAgentItems}
          endlessMode={endlessMode}
          primaryStyle={false}
          onCancel={onCancel}
        />
      )}
      {queueAwareBusy && canSend && (
        <button
          type="button"
          className="composer-queue-icon-btn"
          onClick={() => onSubmit("queue")}
          title={L(
            `排入队列 (${queueShortcutLabel} · 不打断当前回合)`,
            `Add to queue (${queueShortcutLabel} · don't interrupt)`,
          )}
          aria-label={L("排入队列", "Add to queue")}
        >
          <ListPlus size={15} />
        </button>
      )}
      <button
        type="button"
        className="btn primary btn-icon"
        disabled={!canSend}
        onClick={() => onSubmit()}
        title={
          hasUploading
            ? L("附件上传中…", "Uploading attachments…")
            : queueAwareBusy
              ? L("立刻插入 (↵)", "Steer now (↵)")
              : sendLabel
        }
        aria-label={hasUploading ? L("附件上传中…", "Uploading attachments…") : sendLabel}
      >
        {sending || hasUploading ? (
          <WorkingIndicator tone="inherit" size={14} />
        ) : (
          <ArrowUp size={15} strokeWidth={2.2} />
        )}
      </button>
    </>
  );
}

export function ComposerActionBar(props: ComposerActionBarProps) {
  const { L } = useI18n();
  const pluginSlots = usePluginSlots("composer_toolbar");
  const hasSpeech = useSyncExternalStore(subscribeActivePlugins, localSpeechActive);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const emojiBtnRef = useRef<HTMLButtonElement>(null);
  useEffect(() => setEmojiOpen(false), [props.draftKey, props.topicId]);
  const hasRunning =
    props.variant === "chat" &&
    (props.activeAgentItems.length > 0 || props.endlessMode) &&
    Boolean(props.onCancel);
  const showPluginSep =
    pluginSlots.length > 0 && (hasRunning || (props.queueAwareBusy && props.canSend));
  const showOnlyStop = hasRunning && !props.canSend && !props.sending && !props.hasUploading;
  const effortAgents = props.isCatGroup
    ? props.availAgents.filter((a) => !isGroupRemoteCatAgent(a) && !isGroupHumanAgent(a))
    : props.availAgents;
  const attachBytesOnly = Boolean(props.uploadFilesOnly || props.isCatGroup || relayClient.isRemoteMode());

  return (
    <div className="composer-bar">
      {props.onSendSticker && emojiOpen && (
        <Suspense fallback={null}>
          <EmojiStickerPicker
            variant="desktop"
            open={emojiOpen}
            anchorRef={emojiBtnRef}
            onClose={() => setEmojiOpen(false)}
            onInsertToken={props.onInsertText}
            onSendSticker={props.onSendSticker}
          />
        </Suspense>
      )}
      <div className="composer-left-tools">
        {props.leftSlot}
        <MemberMentionPicker
          agents={props.availAgents}
          isCatGroup={props.isCatGroup}
          isDirectFriendChat={props.isDirectFriendChat}
          harnesses={props.harnesses}
          agentEfforts={props.agentEfforts}
          draft={props.draftText}
          onDraftChange={props.onDraftTextChange}
          onFocusInput={props.onFocusInput}
          placement="up"
          routingPreview={props.effectiveRoutingPreview}
        />
        {props.onChangeAgentEfforts && effortAgents.length > 0 && (
          <TopicEffortPicker
            agents={effortAgents}
            harnesses={props.harnesses}
            agentEfforts={props.agentEfforts ?? {}}
            onChangeAgentEfforts={props.onChangeAgentEfforts}
            routingPreview={props.effectiveRoutingPreview}
            completionOpen={props.completionOpen}
            onFocusInput={props.onFocusInput}
          />
        )}
        <button
          type="button"
          className="composer-tool-btn"
          title={
            attachBytesOnly
              ? L("发送文件或图片（支持粘贴或拖拽）", "Send files or images (paste or drag & drop)")
              : L(
                  "添加文件或图片（支持粘贴或拖拽）",
                  "Add files or images (paste or drag & drop)",
                )
          }
          aria-label={
            attachBytesOnly
              ? L("发送文件或图片", "Send files or images")
              : L("添加文件或图片", "Add files or images")
          }
          onClick={props.onPickFilesClick}
        >
          <Paperclip size={14} />
        </button>
        {props.onSendSticker && (
          <button
            ref={emojiBtnRef}
            type="button"
            className={`composer-tool-btn${emojiOpen ? " is-active" : ""}`}
            title={L("表情与收藏贴纸", "Emotes & Stickers")}
            aria-label={L("表情与收藏贴纸", "Emotes & Stickers")}
            aria-expanded={emojiOpen}
            onClick={() => setEmojiOpen((v) => !v)}
          >
            <Smile size={14.5} />
          </button>
        )}
      </div>

      <div className="composer-right-tools">
        <ComposerPluginToolbar
          pluginSlots={pluginSlots}
          draftKey={props.draftKey}
          topicId={props.topicId}
          onInsertText={props.onInsertText}
        />
        {showPluginSep && <span className="composer-right-sep" aria-hidden="true" />}
        {hasSpeech && (
          <Suspense fallback={null}>
            <VoiceDictationControl
              draftKey={props.draftKey}
              topicId={props.topicId}
              onInsertText={props.onInsertText}
            />
          </Suspense>
        )}
        <ComposerSendControls
          hasRunning={hasRunning}
          showOnlyStop={showOnlyStop}
          activeAgentItems={props.activeAgentItems}
          endlessMode={props.endlessMode}
          queueAwareBusy={props.queueAwareBusy}
          canSend={props.canSend}
          sending={props.sending}
          hasUploading={props.hasUploading}
          sendLabel={props.sendLabel}
          onCancel={props.onCancel}
          onSubmit={props.onSubmit}
        />
      </div>
    </div>
  );
}
