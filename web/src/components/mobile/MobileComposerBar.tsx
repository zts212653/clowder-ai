import { useHarmonyStatus } from "../../lib/harmonyBridge";
import {
  ArrowUp,
  AtSign,
  ChevronDown,
  FileText,
  Film,
  Infinity as InfinityIcon,
  ListPlus,
  Minimize2,
  Plus,
  RotateCcw,
  Smile,
  Square,
  Users,
  X,
} from "lucide-react";
import type { PointerEventHandler, ReactNode } from "react";
import type { Agent, DeliveryMode } from "../../lib/api";
import type { DraftAttachment } from "../../lib/draftStore";
import { classifyFileRefMediaKind } from "../../lib/fileRef";
import { isGroupHumanAgent } from "../../lib/groupMentions";
import { useI18n } from "../../lib/i18n";
import { relayClient } from "../../lib/relayClient";
import type { LightboxOpenRequest } from "../../lib/topicImages";
import { AVATAR_SIZE, AgentAvatar, type resolveFormattedAgentRuntime } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { RelayImage } from "../../ui/RelayImage";
import { formatAttSize } from "./MobileMessageParts";
import type { PrimaryEffortDisplay } from "./useMobileComposerRouting";

export function MobileComposerExpandChrome({
  expanded,
  charCount,
  grabHandlers,
  onCollapse,
}: {
  expanded: boolean;
  charCount: number;
  grabHandlers: {
    onPointerDown: PointerEventHandler<HTMLButtonElement>;
    onPointerMove: PointerEventHandler<HTMLButtonElement>;
    onPointerUp: PointerEventHandler<HTMLButtonElement>;
    onPointerCancel: PointerEventHandler<HTMLButtonElement>;
  };
  onCollapse: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <button
        type="button"
        className="m-composer-grab"
        aria-label={
          expanded
            ? L("收起全屏输入", "Collapse full-screen editor")
            : L("上拉或点击全屏输入", "Drag up or tap for full-screen editor")
        }
        aria-expanded={expanded}
        {...grabHandlers}
      >
        <span className="m-composer-grab-bar" />
      </button>
      {expanded && (
        <div className="m-composer-exp-head">
          <span className="m-composer-exp-meta">
            {L(`${charCount} 字`, `${charCount} chars`)}
          </span>
          <button
            type="button"
            className="m-expand-btn"
            onClick={onCollapse}
            title={L("收起全屏", "Collapse")}
            aria-label={L("收起全屏", "Collapse")}
          >
            <Minimize2 size={14} />
          </button>
        </div>
      )}
    </>
  );
}

export function MobileComposerRecoverBar({
  reason,
  onRestore,
  onDismiss,
}: {
  reason: string;
  onRestore: () => void;
  onDismiss: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="m-recover-bar">
      <span className="m-recover-txt">{reason}</span>
      <button type="button" className="m-recover-btn" onClick={onRestore}>
        <RotateCcw size={12} />
        <span>{L("恢复文字", "Restore")}</span>
      </button>
      <button
        type="button"
        className="icon-btn"
        aria-label={L("关闭提示", "Dismiss")}
        onClick={onDismiss}
      >
        <X size={13} />
      </button>
    </div>
  );
}

export function MobileComposerAttachmentStrip({
  attachments,
  uploadingSpinner,
  onOpenLightbox,
  onRemove,
  onRetry,
}: {
  attachments: DraftAttachment[];
  uploadingSpinner: ReactNode;
  onOpenLightbox: (img: LightboxOpenRequest) => void;
  onRemove: (att: DraftAttachment) => void;
  onRetry: (att: DraftAttachment) => void;
}) {
  const { L } = useI18n();
  if (attachments.length === 0) return null;

  return (
    <div className="m-att-strip no-scrollbar">
      {attachments.map((att) => (
        <div key={att.localId} className={`m-att-item${att.status === "error" ? " is-err" : ""}`}>
          {att.isImage && (att.previewUrl || att.server?.url) ? (
            <button
              type="button"
              className="m-att-thumb-btn"
              onClick={() => {
                const src = att.previewUrl || att.server?.url;
                if (src) {
                  const imgItems = attachments
                    .filter((a) => a.isImage && (a.previewUrl || a.server?.url))
                    .map((a) => ({ src: (a.previewUrl || a.server?.url)!, alt: a.name }));
                  const idx = Math.max(0, imgItems.findIndex((it) => it.src === src));
                  onOpenLightbox({ src, alt: att.name, items: imgItems, initialIndex: idx });
                }
              }}
            >
              <RelayImage
                src={att.previewUrl || att.server?.url}
                alt={att.name}
                className="m-att-thumb"
              />
            </button>
          ) : (
            <span className="m-att-file-chip" title={att.error ? `${att.name}: ${att.error}` : att.name}>
              {att.mimeType.startsWith("video/") || classifyFileRefMediaKind(att.name) === "video" ? (
                <Film size={13} />
              ) : (
                <FileText size={13} />
              )}
              <span className="m-att-file-name">{att.name}</span>
              <span className="m-att-file-meta">{formatAttSize(att.size)}</span>
            </span>
          )}
          {att.status === "error" && att.relayVideo && (
            <button type="button" className="m-att-retry" onClick={() => onRetry(att)}
              aria-label={L(`重试上传 ${att.name}`, `Retry upload of ${att.name}`)}>
              <RotateCcw size={13} />
              {L("重试", "Retry")}
            </button>
          )}
          {att.status === "uploading" && <span className="m-att-state">{uploadingSpinner}</span>}
          <button
            type="button"
            className="m-att-rm"
            aria-label={L(`移除 ${att.name}`, `Remove ${att.name}`)}
            onClick={() => onRemove(att)}
          >
            <X size={11} />
          </button>
        </div>
      ))}
    </div>
  );
}

export interface InlineMentionCandidate {
  id: string;
  handle: string;
  label: string;
  aliases: string[];
  isHuman?: boolean;
  spec: ReturnType<typeof resolveFormattedAgentRuntime> | null;
  agent: Agent | undefined;
}

export function MobileComposerInlineMentions({
  candidates,
  onSelect,
}: {
  candidates: InlineMentionCandidate[];
  onSelect: (item: InlineMentionCandidate) => void;
}) {
  const { L } = useI18n();
  if (candidates.length === 0) return null;

  return (
    <div className="m-inline-mentions no-scrollbar" role="listbox" aria-label={L("快速点名", "Quick mention")}>
      {candidates.map((item) => (
        <button
          key={item.id}
          type="button"
          className="m-inline-mention-item"
          // Keep textarea focus until click. Blur unmounts the list before a tap can select.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onSelect(item)}
        >
          {item.agent ? (
            item.isHuman || isGroupHumanAgent(item.agent) ? (
              <HumanAvatar
                name={item.label}
                avatar={item.agent.avatar}
                size={AVATAR_SIZE.compact}
              />
            ) : (
              <AgentAvatar agent={item.agent} size={AVATAR_SIZE.compact} showHarnessCorner />
            )
          ) : (
            <span className="m-inline-all-ico">
              <Users size={12} />
            </span>
          )}
          <span className="m-inline-mention-name">{item.label}</span>
          {item.spec?.modelShortLabel && (
            <span className="runtime-model-kbd">{item.spec.modelShortLabel}</span>
          )}
          {item.spec?.effortPart && (
            <span
              className={`runtime-effort-kbd is-compact${item.spec.effortSource === "topic" ? " is-overridden" : ""}`}
              data-effort-tier={item.spec.effortTier ?? undefined}
              title={item.spec.effortTitle || undefined}
            >
              {item.spec.effortPart}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

interface MobileComposerToolbarProps {
  jumpBottomSlot?: React.ReactNode;
  hasExplicitMention: boolean;
  mentionedAll: boolean;
  stackAgents: Agent[];
  stackOverflow: number;
  routingShortLabel: string;
  onOpenMentionSheet: () => void;
  primaryEffortDisplay: PrimaryEffortDisplay | null;
  onOpenEffortSheet: () => void;
  plusOpen?: boolean;
  onPickFiles: () => void;
  emojiOpen?: boolean;
  onToggleEmoji?: () => void;
  queueAwareBusy: boolean;
  hasContent: boolean;
  canSend: boolean;
  busySpinner: ReactNode;
  isSendingOrUploading: boolean;
  activeAgentCount: number;
  endlessMode: boolean;
  onStopClick: () => void;
  onSend: (delivery?: DeliveryMode) => void;
}

function MobileComposerLeftControls({
  hasExplicitMention,
  mentionedAll,
  stackAgents,
  stackOverflow,
  routingShortLabel,
  onOpenMentionSheet,
  primaryEffortDisplay,
  onOpenEffortSheet,
  plusOpen,
  onPickFiles,
  emojiOpen,
  onToggleEmoji,
}: Pick<
  MobileComposerToolbarProps,
  | "hasExplicitMention"
  | "mentionedAll"
  | "stackAgents"
  | "stackOverflow"
  | "routingShortLabel"
  | "onOpenMentionSheet"
  | "primaryEffortDisplay"
  | "onOpenEffortSheet"
  | "plusOpen"
  | "onPickFiles"
  | "emojiOpen"
  | "onToggleEmoji"
>) {
  const { L } = useI18n();
  const uploadHint = useHarmonyStatus() !== "absent"
    ? relayClient.isRelayOnlyMode()
      ? L("添加图片或文件（公网中继限 8 MB）", "Add photos or files (8 MB max via public relay)")
      : L("添加附件：选择图片或文件", "Add photos or files")
    : relayClient.isRelayOnlyMode()
    ? L("添加附件：选择图片、文件或拍照录视频（公网中继限 8 MB）", "Add attachment: choose photos or files, take a photo, or record video (8 MB max via public relay)")
    : L("添加附件：选择图片、文件或拍照录视频（直连无限制）", "Add attachment: choose photos or files, take a photo, or record video (unlimited over direct connection)");
  return (
    <div className="m-composer-left">
      <div className="m-composer-combo">
        <button
          type="button"
          className={`m-mention-trigger${hasExplicitMention ? " is-explicit" : ""}`}
          onClick={onOpenMentionSheet}
          title={L("选择呼叫成员", "Choose members to call")}
          aria-label={L("选择呼叫成员", "Choose members to call")}
        >
          {hasExplicitMention &&
            (mentionedAll ? (
              <Users size={12} className="m-mention-ico" />
            ) : (
              <AtSign size={12} className="m-mention-ico" />
            ))}
          {stackAgents.length > 1 && (
            <span className="m-mention-count">
              {!hasExplicitMention && <Users size={12} />}
              {stackAgents.length + stackOverflow}
            </span>
          )}
          <span className="m-av-stack">
            {stackAgents.map((a) => (
              <span key={a.id} className="m-av-stack-item">
                {isGroupHumanAgent(a) ? (
                  <HumanAvatar name={a.displayName || a.name} avatar={a.avatar} size={AVATAR_SIZE.compact} />
                ) : (
                  <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
                )}
              </span>
            ))}
            {stackOverflow > 0 && <span className="m-av-stack-more">+{stackOverflow}</span>}
          </span>
          {routingShortLabel && (
            <span className={`m-mention-tag${hasExplicitMention ? " is-explicit" : ""}`}>
              {routingShortLabel}
            </span>
          )}
        </button>

        {primaryEffortDisplay && (
          <>
            <span className="m-composer-combo-sep" aria-hidden="true" />
            <button
              type="button"
              className={`m-effort-trigger${primaryEffortDisplay.overridden ? " is-overridden" : ""}`}
              data-effort-tier={primaryEffortDisplay.tier ?? undefined}
              onClick={onOpenEffortSheet}
              title={L("调整本话题思考强度", "Adjust reasoning effort for this topic")}
              aria-label={L(
                `本话题思考强度：${primaryEffortDisplay.label}`,
                `Topic reasoning effort: ${primaryEffortDisplay.label}`,
              )}
            >
              {primaryEffortDisplay.isPersistent && <InfinityIcon size={12} />}
              <span>{primaryEffortDisplay.label}</span>
              {primaryEffortDisplay.overridden && <span className="m-effort-dot" />}
              <ChevronDown size={10.5} className="m-effort-chev" />
            </button>
          </>
        )}
      </div>

      {onToggleEmoji && (
        <button
          type="button"
          className={`m-tool-btn${emojiOpen ? " is-active" : ""}`}
          onClick={onToggleEmoji}
          title={L("表情与收藏贴纸", "Emotes & Stickers")}
          aria-label={L("表情与收藏贴纸", "Emotes & Stickers")}
          aria-expanded={Boolean(emojiOpen)}
        >
          <Smile size={16} />
        </button>
      )}
      <button
        type="button"
        className={`m-tool-btn${plusOpen ? " is-active" : ""}`}
        onClick={onPickFiles}
        aria-expanded={Boolean(plusOpen)}
        title={uploadHint}
        aria-label={uploadHint}
      >
        <Plus size={16} />
      </button>
    </div>
  );
}

type MobileComposerRightActionsProps = Pick<
  MobileComposerToolbarProps,
  | "queueAwareBusy"
  | "hasContent"
  | "canSend"
  | "busySpinner"
  | "isSendingOrUploading"
  | "activeAgentCount"
  | "endlessMode"
  | "onStopClick"
  | "onSend"
>;

function MobileComposerStopButton({
  ghost,
  activeAgentCount,
  endlessMode,
  onClick,
}: {
  ghost?: boolean;
  activeAgentCount: number;
  endlessMode: boolean;
  onClick: () => void;
}) {
  const { L } = useI18n();
  const title = ghost
    ? activeAgentCount > 1
      ? L("选择停止成员", "Choose member to stop")
      : L("停止当前运行（保留队列）", "Stop current run (keep queue)")
    : endlessMode
      ? L("停止并关闭 RSI 模式（保留队列）", "Stop & disable RSI mode (keep queue)")
      : activeAgentCount > 1
        ? L("点选单停或全部停止", "Stop one or all members")
        : L("停止当前运行（保留队列）", "Stop current run (keep queue)");
  const cls = ["m-stop-btn", ghost ? "is-ghost" : "", activeAgentCount > 1 ? "is-multi" : ""]
    .filter(Boolean)
    .join(" ");
  return (
    <button
      type="button"
      className={cls}
      onClick={onClick}
      title={title}
      aria-label={L("停止当前运行", "Stop current run")}
    >
      <Square size={ghost ? 10 : 11} fill="currentColor" />
      {activeAgentCount > 1 && <span className="m-stop-cnt">{activeAgentCount}</span>}
    </button>
  );
}

function MobileComposerRightActions({
  queueAwareBusy,
  hasContent,
  canSend,
  busySpinner,
  isSendingOrUploading,
  activeAgentCount,
  endlessMode,
  onStopClick,
  onSend,
}: MobileComposerRightActionsProps) {
  const { L } = useI18n();
  if (!queueAwareBusy) {
    return (
      <div className="m-composer-right">
        <button
          type="button"
          className="m-send-btn"
          disabled={!canSend}
          onClick={() => onSend()}
          title={L("发送", "Send")}
          aria-label={L("发送", "Send")}
        >
          {isSendingOrUploading ? busySpinner : <ArrowUp size={16} />}
        </button>
      </div>
    );
  }

  if (!hasContent) {
    return (
      <div className="m-composer-right">
        <MobileComposerStopButton
          activeAgentCount={activeAgentCount}
          endlessMode={endlessMode}
          onClick={onStopClick}
        />
      </div>
    );
  }

  return (
    <div className="m-composer-right">
      <MobileComposerStopButton
        ghost
        activeAgentCount={activeAgentCount}
        endlessMode={endlessMode}
        onClick={onStopClick}
      />
      <button
        type="button"
        className="m-queue-btn"
        disabled={!canSend}
        onClick={() => onSend("queue")}
        title={L("排入队列", "Add to queue")}
        aria-label={L("排入队列", "Add to queue")}
      >
        <ListPlus size={15} />
      </button>
      <button
        type="button"
        className="m-send-btn"
        disabled={!canSend}
        onClick={() => onSend("steer")}
        title={L("立刻插话发送", "Steer immediately")}
        aria-label={L("立刻插话发送", "Steer immediately")}
      >
        {isSendingOrUploading ? busySpinner : <ArrowUp size={16} />}
      </button>
    </div>
  );
}

export function MobileComposerToolbar(props: MobileComposerToolbarProps) {
  return (
    <div className={props.queueAwareBusy && props.hasContent ? "m-composer-bar is-busy" : "m-composer-bar"}>
      <MobileComposerLeftControls
        hasExplicitMention={props.hasExplicitMention}
        mentionedAll={props.mentionedAll}
        stackAgents={props.stackAgents}
        stackOverflow={props.stackOverflow}
        routingShortLabel={props.routingShortLabel}
        onOpenMentionSheet={props.onOpenMentionSheet}
        primaryEffortDisplay={props.primaryEffortDisplay}
        onOpenEffortSheet={props.onOpenEffortSheet}
        plusOpen={props.plusOpen}
        onPickFiles={props.onPickFiles}
        emojiOpen={props.emojiOpen}
        onToggleEmoji={props.onToggleEmoji}
      />
      {props.jumpBottomSlot}
      <MobileComposerRightActions
        queueAwareBusy={props.queueAwareBusy}
        hasContent={props.hasContent}
        canSend={props.canSend}
        busySpinner={props.busySpinner}
        isSendingOrUploading={props.isSendingOrUploading}
        activeAgentCount={props.activeAgentCount}
        endlessMode={props.endlessMode}
        onStopClick={props.onStopClick}
        onSend={props.onSend}
      />
    </div>
  );
}
