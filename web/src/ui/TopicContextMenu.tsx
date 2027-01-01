import {
  Archive,
  ArchiveRestore,
  Bell,
  BellOff,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  FileCode2,
  Folder,
  FolderInput,
  ListTree,
  Link2,
  MessageCircle,
  MessageSquarePlus,
  Pencil,
  Pin,
  Plus,
  Trash2,
  Unlink,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { isCompanionDailyTopic, isFriendTopic, isGroupTopic, type Topic } from "../lib/api";
import {
  notifyExternalContextMenuOpened,
  subscribeExternalContextMenuClose,
} from "../lib/contextMenu";
import { recoverFocusAfterDisable } from "../lib/dialogFocus";
import { relayClient } from "../lib/relayClient";
import { computeVerticalFocusIndex } from "../lib/sidebarKeyboard";
import { buildTopicDeepLink, buildTopicMarkdownLink } from "../lib/topicLink";
import { getTopicDisplayTitle } from "../lib/topicTitle";
import { useI18n } from "../lib/i18n";
import { writeTextToClipboard } from "../lib/messageCopy";
import "./TopicContextMenu.css";

export interface TopicContextMenuState {
  topic: Topic;
  x: number;
  y: number;
  returnFocusEl?: HTMLElement | null;
}

interface TopicContextMenuProps {
  onChooseProject: (menu: TopicContextMenuState) => void;
  onGroup: (topic: Topic, organize: boolean) => void;
  menu: TopicContextMenuState | null;
  liveTopic?: Topic;
  canInsertToComposer: boolean;
  isManuallyUnread?: boolean;
  onClose: () => void;
  friendPeerName?: string;
  onOpenFriendChat?: () => void;
  onTogglePin: (t: Topic) => void;
  onToggleMute?: (t: Topic) => void;
  onStartRename: (t: Topic) => void;
  onSpawnSubtopic?: (t: Topic) => void;
  onDetachTopic?: (t: Topic) => void;
  onInsertTopicRef?: (t: Topic) => void;
  onMarkTopicUnread?: (t: Topic) => void;
  onMarkTopicRead?: (t: Topic) => void;
  onArchiveTopic: (t: Topic) => void;
  onUnarchiveTopic?: (t: Topic) => void;
  onDeleteTopic?: (t: Topic) => void;
  onNotify: (text: string, isError?: boolean) => void;
}

function clampMenuPosition(x: number, y: number, el: HTMLDivElement) {
  const rect = el.getBoundingClientRect();
  const pad = 8;
  return {
    left: Math.min(Math.max(x, pad), Math.max(pad, window.innerWidth - rect.width - pad)),
    top: Math.min(Math.max(y, pad), Math.max(pad, window.innerHeight - rect.height - pad)),
  };
}

function getMenuItems(container: HTMLElement | null): HTMLButtonElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'),
  );
}

function focusRelativeMenuItem(container: HTMLElement | null, key: string): boolean {
  const items = getMenuItems(container);
  if (items.length === 0) return false;
  const active = document.activeElement as HTMLButtonElement | null;
  const curIdx = active ? items.indexOf(active) : -1;
  const nextIdx = computeVerticalFocusIndex(curIdx, items.length, key, true);
  if (nextIdx === null) return false;
  items[nextIdx]?.focus();
  return true;
}

function useTopicContextDismiss(
  menu: TopicContextMenuState | null,
  menuRef: React.RefObject<HTMLDivElement | null>,
  subRef: React.RefObject<HTMLDivElement | null>,
  subOpen: boolean,
  onCloseSub: () => void,
  onClose: (restoreFocus?: boolean) => void,
) {
  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (menuRef.current?.contains(target) || subRef.current?.contains(target))) return;
      onClose(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (subOpen) {
          onCloseSub();
          return;
        }
        onClose(true);
      }
    };
    const onDismiss = () => onClose(false);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onDismiss, true);
    window.addEventListener("resize", onDismiss);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onDismiss, true);
      window.removeEventListener("resize", onDismiss);
    };
  }, [menu, menuRef, subRef, subOpen, onCloseSub, onClose]);
}

function useTopicContextMenuState(
  menu: TopicContextMenuState | null,
  onClose: () => void,
) {
  const menuRef = useRef<HTMLDivElement>(null);
  const subRef = useRef<HTMLDivElement>(null);
  const copyTriggerRef = useRef<HTMLButtonElement>(null);
  const subCloseTimerRef = useRef<number | null>(null);
  const focusFirstSubItemRef = useRef(false);

  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  const [subOpen, setSubOpen] = useState(false);
  const [subPos, setSubPos] = useState<{ left: number; top: number } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const clearSubTimer = useCallback(() => {
    if (subCloseTimerRef.current !== null) {
      window.clearTimeout(subCloseTimerRef.current);
      subCloseTimerRef.current = null;
    }
  }, []);

  const closeMenu = useCallback(
    (restoreFocus = false) => {
      const target = restoreFocus ? menu?.returnFocusEl ?? null : null;
      onClose();
      if (target && target.isConnected) {
        window.requestAnimationFrame(() => {
          if (target.isConnected) target.focus();
        });
      }
    },
    [menu, onClose],
  );

  const closeSubAndRefocusTrigger = useCallback(() => {
    clearSubTimer();
    focusFirstSubItemRef.current = false;
    setSubOpen(false);
    copyTriggerRef.current?.focus();
  }, [clearSubTimer]);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const dismissExternalRef = useRef(() => onCloseRef.current());

  useEffect(() => subscribeExternalContextMenuClose(dismissExternalRef.current), []);

  useEffect(() => {
    if (menu) notifyExternalContextMenuOpened(dismissExternalRef.current);
  }, [menu]);

  useEffect(() => () => clearSubTimer(), [clearSubTimer]);

  useLayoutEffect(() => {
    setSubOpen(false);
    setSubPos(null);
    setConfirmDelete(false);
    focusFirstSubItemRef.current = false;
    clearSubTimer();
    setMenuPos(menu && menuRef.current ? clampMenuPosition(menu.x, menu.y, menuRef.current) : null);
  }, [menu, clearSubTimer]);

  useEffect(() => {
    if (!menu) return;
    const raf = window.requestAnimationFrame(() => {
      getMenuItems(menuRef.current)[0]?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [menu]);

  useLayoutEffect(() => {
    if (confirmDelete && menu && menuRef.current) {
      setMenuPos(clampMenuPosition(menu.x, menu.y, menuRef.current));
    }
  }, [confirmDelete, menu]);

  useLayoutEffect(() => {
    if (!subOpen || !copyTriggerRef.current || !subRef.current || !menuRef.current) return;
    const menuRect = menuRef.current.getBoundingClientRect();
    const triggerRect = copyTriggerRef.current.getBoundingClientRect();
    const subRect = subRef.current.getBoundingClientRect();
    const pad = 8;
    const gap = 4;
    let left = menuRect.right + gap;
    if (left + subRect.width + pad > window.innerWidth) {
      left = Math.max(pad, menuRect.left - subRect.width - gap);
    }
    const maxTop = Math.max(pad, window.innerHeight - subRect.height - pad);
    setSubPos({ left, top: Math.min(Math.max(triggerRect.top - 5, pad), maxTop) });
    if (focusFirstSubItemRef.current) {
      focusFirstSubItemRef.current = false;
      getMenuItems(subRef.current)[0]?.focus();
    }
  }, [subOpen, menuPos]);

  useTopicContextDismiss(menu, menuRef, subRef, subOpen, closeSubAndRefocusTrigger, closeMenu);

  const scheduleCloseSub = useCallback(() => {
    clearSubTimer();
    subCloseTimerRef.current = window.setTimeout(() => setSubOpen(false), 120);
  }, [clearSubTimer]);
  const openSubImmediate = useCallback(
    (focusFirst = false) => {
      clearSubTimer();
      focusFirstSubItemRef.current = focusFirst;
      setSubOpen(true);
      if (focusFirst && subOpen) {
        focusFirstSubItemRef.current = false;
        getMenuItems(subRef.current)[0]?.focus();
      }
    },
    [clearSubTimer, subOpen],
  );

  const handleMenuKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (focusRelativeMenuItem(menuRef.current, e.key)) {
        e.preventDefault();
        return;
      }
      if (e.key === "ArrowRight" && document.activeElement === copyTriggerRef.current) {
        e.preventDefault();
        openSubImmediate(true);
      } else if (e.key === "ArrowLeft" && subOpen) {
        e.preventDefault();
        closeSubAndRefocusTrigger();
      } else if (e.key === "Tab") {
        e.preventDefault();
        closeMenu(true);
      }
    },
    [subOpen, openSubImmediate, closeSubAndRefocusTrigger, closeMenu],
  );

  const handleSubMenuKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (focusRelativeMenuItem(subRef.current, e.key)) {
        e.preventDefault();
        return;
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        closeSubAndRefocusTrigger();
      } else if (e.key === "Tab") {
        e.preventDefault();
        closeMenu(true);
      }
    },
    [closeSubAndRefocusTrigger, closeMenu],
  );

  return {
    menuRef, subRef, copyTriggerRef, menuPos, subOpen, setSubOpen,
    subPos, confirmDelete, setConfirmDelete, clearSubTimer, scheduleCloseSub,
    openSubImmediate, handleMenuKeyDown, handleSubMenuKeyDown,
  };
}

interface TopicContextPrimaryActionsProps {
  onChooseProject: () => void;
  topic: Topic;
  onClose: () => void;
  friendPeerName?: string;
  onOpenFriendChat?: () => void;
  onGroup: (topic: Topic, organize: boolean) => void;
  onTogglePin: (t: Topic) => void;
  onToggleMute?: (t: Topic) => void;
  onStartRename: (t: Topic) => void;
  onSpawnSubtopic?: (t: Topic) => void;
  onDetachTopic?: (t: Topic) => void;
  onNotify: (text: string, isError?: boolean) => void;
  scheduleCloseSub: () => void;
}

export function TopicContextPrimaryActions({
  topic,
  onClose,
  friendPeerName,
  onOpenFriendChat,
  onChooseProject,
  onGroup,
  onTogglePin,
  onToggleMute,
  onStartRename,
  onSpawnSubtopic,
  onDetachTopic,
  onNotify,
  scheduleCloseSub,
}: TopicContextPrimaryActionsProps) {
  const { L } = useI18n();
  const isSocialTopic = isFriendTopic(topic) || isGroupTopic(topic);
  const activeLocalTopic = !topic.archived && !isSocialTopic;
  const canPinTopic = !topic.archived && !isCompanionDailyTopic(topic);
  const busy = topic.status === "working";
  return (
    <div className="topic-ctx-group">
      {friendPeerName && onOpenFriendChat && (
        <button type="button" role="menuitem" className="topic-ctx-item"
          onMouseEnter={scheduleCloseSub} onClick={() => { onClose(); onOpenFriendChat(); }}>
          <MessageCircle size={14} className="topic-ctx-ico" />
          <span className="topic-ctx-label">{L(`打开与 ${friendPeerName} 的对话`, `Open chat with ${friendPeerName}`)}</span>
        </button>
      )}
      {activeLocalTopic && !isCompanionDailyTopic(topic) && !relayClient.isRestrictedRemoteMode() && (
        <button type="button" role="menuitem" className="topic-ctx-item" onMouseEnter={scheduleCloseSub}
          disabled={busy} title={busy ? L("请等话题空闲后再操作", "Wait until the topic is idle.") : undefined}
          onClick={() => { onClose(); onChooseProject(); }}>
          <Folder size={14} className="topic-ctx-ico" />
          <span className="topic-ctx-label">{topic.projects.length ? L("更换主项目", "Change primary project") : L("关联项目", "Link project")}</span>
          {busy && <span className="topic-ctx-count">{L("运行中", "Busy")}</span>}
        </button>
      )}
      {!isSocialTopic && !isCompanionDailyTopic(topic) && [
        { organize: false, label: L("移动到分组", "Move to group"), Icon: FolderInput },
        { organize: true, label: L("整理会话", "Organize topics"), Icon: ListTree },
      ].map(({ organize, label, Icon }) => (
        <button key={label} type="button" role="menuitem" className="topic-ctx-item"
          onMouseEnter={scheduleCloseSub} onClick={() => { onClose(); onGroup(topic, organize); }}>
          <Icon size={14} className="topic-ctx-ico" />
          <span className="topic-ctx-label">{label}</span>
        </button>
      ))}
      {canPinTopic && (
        <button type="button" role="menuitem" className="topic-ctx-item"
          onMouseEnter={scheduleCloseSub} onClick={() => { onClose(); onTogglePin(topic); }}>
          <Pin size={14} fill={topic.pinned ? "currentColor" : "none"} className="topic-ctx-ico" />
          <span className="topic-ctx-label">{topic.pinned ? L("取消置顶", "Unpin") : L("置顶", "Pin")}</span>
        </button>
      )}
      {!topic.archived && onToggleMute && (
        <button type="button" role="menuitem" className="topic-ctx-item"
          onMouseEnter={scheduleCloseSub} onClick={() => { onClose(); onToggleMute(topic); }}>
          {topic.muted ? <Bell size={14} className="topic-ctx-ico" /> : <BellOff size={14} className="topic-ctx-ico" />}
          <span className="topic-ctx-label">{topic.muted ? L("取消免打扰", "Unmute notifications") : L("消息免打扰", "Mute notifications")}</span>
        </button>
      )}
      {!isSocialTopic && (
        <button type="button" role="menuitem" className="topic-ctx-item"
          onMouseEnter={scheduleCloseSub} onClick={() => { onClose(); onStartRename(topic); }}>
          <Pencil size={14} className="topic-ctx-ico" />
          <span className="topic-ctx-label">{L("重命名", "Rename")}</span>
        </button>
      )}
      {!topic.archived && !isCompanionDailyTopic(topic) && !isSocialTopic && onSpawnSubtopic && (
        <button
          type="button"
          role="menuitem"
          className="topic-ctx-item"
          onMouseEnter={scheduleCloseSub}
          onClick={() => { onClose(); onSpawnSubtopic(topic); }}
        >
          <Plus size={14} className="topic-ctx-ico" />
          <span className="topic-ctx-label">{L("在此下新建子话题", "New subtopic")}</span>
        </button>
      )}
      {!topic.archived && topic.sourceTopicId && onDetachTopic && (
        <button
          type="button"
          role="menuitem"
          className="topic-ctx-item"
          onMouseEnter={scheduleCloseSub}
          onClick={() => {
            onClose();
            onDetachTopic(topic);
            onNotify(L("已脱离为独立话题", "Detached as standalone topic"));
          }}
        >
          <Unlink size={14} className="topic-ctx-ico" />
          <span className="topic-ctx-label">{L("脱离为独立话题", "Detach as standalone")}</span>
        </button>
      )}
    </div>
  );
}

interface TopicContextLifecycleActionsProps {
  topic: Topic;
  isUnread: boolean;
  confirmDelete: boolean;
  onSetConfirmDelete: (v: boolean) => void;
  onClose: () => void;
  onMarkTopicUnread?: (t: Topic) => void;
  onMarkTopicRead?: (t: Topic) => void;
  onArchiveTopic: (t: Topic) => void;
  onUnarchiveTopic?: (t: Topic) => void;
  onDeleteTopic?: (t: Topic) => void;
  onNotify: (text: string, isError?: boolean) => void;
  scheduleCloseSub: () => void;
}

function TopicContextLifecycleActions({
  topic,
  isUnread,
  confirmDelete,
  onSetConfirmDelete,
  onClose,
  onMarkTopicUnread,
  onMarkTopicRead,
  onArchiveTopic,
  onUnarchiveTopic,
  onDeleteTopic,
  onNotify,
  scheduleCloseSub,
}: TopicContextLifecycleActionsProps) {
  const { L } = useI18n();
  const groupTopic = isGroupTopic(topic);
  return (
    <div className="topic-ctx-group">
      {!topic.archived && (isUnread ? onMarkTopicRead : onMarkTopicUnread) && (
        <button
          type="button"
          role="menuitem"
          className="topic-ctx-item"
          onMouseEnter={scheduleCloseSub}
          onClick={() => {
            onClose();
            if (isUnread) {
              onMarkTopicRead?.(topic);
              onNotify(L("已标记为已读", "Marked as read"));
            } else {
              onMarkTopicUnread?.(topic);
              onNotify(L("已标记为未读", "Marked as unread"));
            }
          }}
        >
          {isUnread ? <Eye size={14} className="topic-ctx-ico" /> : <EyeOff size={14} className="topic-ctx-ico" />}
          <span className="topic-ctx-label">
            {isUnread ? L("标记为已读", "Mark as read") : L("标记为未读", "Mark as unread")}
          </span>
        </button>
      )}
      {!groupTopic &&
        (topic.archived ? (
          onUnarchiveTopic && (
            <button
              type="button"
              role="menuitem"
              className="topic-ctx-item"
              onMouseEnter={scheduleCloseSub}
              onClick={() => { onClose(); onUnarchiveTopic(topic); }}
            >
              <ArchiveRestore size={14} className="topic-ctx-ico" />
              <span className="topic-ctx-label">{L("恢复到活跃话题", "Restore topic")}</span>
            </button>
          )
        ) : (
          <button
            type="button"
            role="menuitem"
            className="topic-ctx-item"
            onMouseEnter={scheduleCloseSub}
            onClick={() => { onClose(); onArchiveTopic(topic); }}
          >
            <Archive size={14} className="topic-ctx-ico" />
            <span className="topic-ctx-label">{L("归档话题", "Archive topic")}</span>
          </button>
        ))}
      {!groupTopic && !isCompanionDailyTopic(topic) && onDeleteTopic && (
        <>
          <button
            type="button"
            role="menuitem"
            className={`topic-ctx-item is-danger${confirmDelete ? " is-confirming" : ""}`}
            aria-describedby={confirmDelete ? "topic-ctx-delete-hint" : undefined}
            onMouseEnter={scheduleCloseSub}
            onClick={() => {
              if (!confirmDelete) {
                onSetConfirmDelete(true);
                return;
              }
              onClose();
              onDeleteTopic(topic);
            }}
          >
            <Trash2 size={14} className="topic-ctx-ico" />
            <span className="topic-ctx-label">
              {confirmDelete
                ? L("再次点击确认彻底删除", "Click again to delete permanently")
                : L("彻底删除", "Delete permanently")}
            </span>
          </button>
          {confirmDelete && (
            <div id="topic-ctx-delete-hint" className="topic-ctx-delete-hint" role="note">
              {topic.status === "working"
                ? L(
                    "将停止当前运行并清空记录，不会删除本地工作区文件",
                    "Stops active run and deletes history — workspace files are untouched",
                  )
                : L(
                    "仅删除话题与聊天记录，不会删除本地工作区文件",
                    "Deletes chat history only — workspace files are untouched",
                  )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function TopicContextCopySubmenu({
  subRef,
  subPos,
  fallbackX,
  fallbackY,
  topic,
  primaryProjectPath,
  openSubImmediate,
  scheduleCloseSub,
  onKeyDown,
  onCopy,
}: {
  subRef: React.RefObject<HTMLDivElement | null>;
  subPos: { left: number; top: number } | null;
  fallbackX: number;
  fallbackY: number;
  topic: Topic;
  primaryProjectPath: string;
  openSubImmediate: (focusFirst?: boolean) => void;
  scheduleCloseSub: () => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => void;
  onCopy: (text: string, okLabel: string) => void;
}) {
  const { L } = useI18n();
  return (
    <div
      ref={subRef}
      className="topic-ctx-submenu"
      role="menu"
      aria-label={L("复制子菜单", "Copy submenu")}
      style={{
        left: subPos?.left ?? fallbackX + 190,
        top: subPos?.top ?? fallbackY,
        visibility: subPos ? "visible" : "hidden",
      }}
      onMouseEnter={() => openSubImmediate(false)}
      onMouseLeave={scheduleCloseSub}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="topic-ctx-group">
        <button
          type="button"
          role="menuitem"
          className="topic-ctx-item"
          onClick={() => onCopy(buildTopicDeepLink(topic.id), L("已复制话题链接", "Topic link copied"))}
        >
          <Link2 size={14} className="topic-ctx-ico" />
          <span className="topic-ctx-label">{L("复制话题链接", "Copy topic link")}</span>
        </button>

        <button
          type="button"
          role="menuitem"
          className="topic-ctx-item"
          onClick={() =>
            onCopy(
              buildTopicMarkdownLink(topic.id, getTopicDisplayTitle(topic.title, L)),
              L("已复制 Markdown 链接", "Markdown link copied"),
            )
          }
        >
          <FileCode2 size={14} className="topic-ctx-ico" />
          <span className="topic-ctx-label">{L("复制为 Markdown", "Copy as Markdown")}</span>
        </button>

        {primaryProjectPath && (
          <button
            type="button"
            role="menuitem"
            className="topic-ctx-item"
            title={primaryProjectPath}
            onClick={() => onCopy(primaryProjectPath, L("已复制工作目录", "Working directory copied"))}
          >
            <Folder size={14} className="topic-ctx-ico" />
            <span className="topic-ctx-label">{L("复制工作目录", "Copy directory path")}</span>
          </button>
        )}
      </div>
    </div>
  );
}

function TopicContextCopyTriggerGroup({
  topic,
  canInsertToComposer,
  onInsertTopicRef,
  onClose,
  onNotify,
  copyTriggerRef,
  subOpen,
  setSubOpen,
  clearSubTimer,
  openSubImmediate,
  scheduleCloseSub,
}: {
  topic: Topic;
  canInsertToComposer: boolean;
  onInsertTopicRef?: (t: Topic) => void;
  onClose: () => void;
  onNotify: (text: string, isError?: boolean) => void;
  copyTriggerRef: React.RefObject<HTMLButtonElement | null>;
  subOpen: boolean;
  setSubOpen: React.Dispatch<React.SetStateAction<boolean>>;
  clearSubTimer: () => void;
  openSubImmediate: (focusFirst?: boolean) => void;
  scheduleCloseSub: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="topic-ctx-group">
      {canInsertToComposer && onInsertTopicRef && (
        <button
          type="button"
          role="menuitem"
          className="topic-ctx-item"
          onMouseEnter={scheduleCloseSub}
          onClick={() => {
            onClose();
            onInsertTopicRef(topic);
            onNotify(L("已引用到当前输入框", "Referenced in composer"));
          }}
        >
          <MessageSquarePlus size={14} className="topic-ctx-ico" />
          <span className="topic-ctx-label">{L("引用到当前输入", "Reference in composer")}</span>
        </button>
      )}
      <button
        ref={copyTriggerRef}
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={subOpen}
        className={`topic-ctx-item${subOpen ? " is-sub-open" : ""}`}
        onMouseEnter={() => openSubImmediate(false)}
        onMouseLeave={scheduleCloseSub}
        onClick={() => {
          clearSubTimer();
          if (subOpen) {
            setSubOpen(false);
          } else {
            openSubImmediate(true);
          }
        }}
      >
        <Copy size={14} className="topic-ctx-ico" />
        <span className="topic-ctx-label">{L("复制", "Copy")}</span>
        <ChevronRight size={13} className="topic-ctx-chevron" />
      </button>
    </div>
  );
}

export function TopicContextMenu(props: TopicContextMenuProps) {
  const { menu, isManuallyUnread = false, onClose, onNotify } = props;
  const { L } = useI18n();
  const s = useTopicContextMenuState(menu, onClose);
  useLayoutEffect(() => {
    if (props.liveTopic?.status === "working" && s.menuRef.current) recoverFocusAfterDisable(s.menuRef.current);
  }, [props.liveTopic?.status, s.menuRef]);

  // Keep the menu anchor stable so live status changes don't reset focus or close submenus.
  const topic = props.liveTopic;
  if (!menu || !topic) return null;
  const primaryProjectPath = topic.projects[0]?.path?.trim() || "";
  const isUnread = (topic.unreadCount ?? 0) > 0 || isManuallyUnread;

  const handleCopy = (text: string, okLabel: string) => {
    onClose();
    void writeTextToClipboard(text).then((ok) => {
      onNotify(ok ? okLabel : L("复制失败", "Copy failed"), !ok);
    });
  };

  const portalContent = (
    <>
      <div
        ref={s.menuRef}
        className="topic-ctx-menu"
        role="menu"
        aria-label={L(
          `话题「${getTopicDisplayTitle(topic.title, L)}」操作菜单`,
          `Actions for topic "${getTopicDisplayTitle(topic.title, L)}"`,
        )}
        style={{
          left: s.menuPos?.left ?? menu.x,
          top: s.menuPos?.top ?? menu.y,
          visibility: s.menuPos ? "visible" : "hidden",
        }}
        onKeyDown={s.handleMenuKeyDown}
        onContextMenu={(e) => e.preventDefault()}
      >
        <TopicContextPrimaryActions
          topic={topic}
          onClose={onClose}
          friendPeerName={props.friendPeerName}
          onOpenFriendChat={props.onOpenFriendChat}
          onGroup={props.onGroup}
          onChooseProject={() => props.onChooseProject(menu)}
          onTogglePin={props.onTogglePin}
          onToggleMute={props.onToggleMute}
          onStartRename={props.onStartRename}
          onSpawnSubtopic={props.onSpawnSubtopic}
          onDetachTopic={props.onDetachTopic}
          onNotify={onNotify}
          scheduleCloseSub={s.scheduleCloseSub}
        />
        <div className="topic-ctx-sep" role="separator" />
        <TopicContextCopyTriggerGroup
          topic={topic}
          canInsertToComposer={props.canInsertToComposer}
          onInsertTopicRef={props.onInsertTopicRef}
          onClose={onClose}
          onNotify={onNotify}
          copyTriggerRef={s.copyTriggerRef}
          subOpen={s.subOpen}
          setSubOpen={s.setSubOpen}
          clearSubTimer={s.clearSubTimer}
          openSubImmediate={s.openSubImmediate}
          scheduleCloseSub={s.scheduleCloseSub}
        />
        <div className="topic-ctx-sep" role="separator" />
        <TopicContextLifecycleActions
          topic={topic}
          isUnread={isUnread}
          confirmDelete={s.confirmDelete}
          onSetConfirmDelete={s.setConfirmDelete}
          onClose={onClose}
          onMarkTopicUnread={props.onMarkTopicUnread}
          onMarkTopicRead={props.onMarkTopicRead}
          onArchiveTopic={props.onArchiveTopic}
          onUnarchiveTopic={props.onUnarchiveTopic}
          onDeleteTopic={props.onDeleteTopic}
          onNotify={onNotify}
          scheduleCloseSub={s.scheduleCloseSub}
        />
      </div>

      {s.subOpen && (
        <TopicContextCopySubmenu
          subRef={s.subRef}
          subPos={s.subPos}
          fallbackX={menu.x}
          fallbackY={menu.y}
          topic={topic}
          primaryProjectPath={primaryProjectPath}
          openSubImmediate={s.openSubImmediate}
          scheduleCloseSub={s.scheduleCloseSub}
          onKeyDown={s.handleSubMenuKeyDown}
          onCopy={handleCopy}
        />
      )}
    </>
  );

  return typeof document !== "undefined" ? createPortal(portalContent, document.body) : null;
}
