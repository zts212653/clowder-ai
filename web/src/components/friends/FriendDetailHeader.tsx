import {
  ArrowUpRight,
  Ban,
  ChevronDown,
  Copy,
  MoreHorizontal,
  Network,
  Pencil,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, type FriendsSnapshot, type FriendView } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { formatFriendStatusLabel } from "./friendsUtils";

function FriendConnectionPopover({
  friend,
  fallbackRelayUrl,
  publicRelayDisabled,
  probing,
  manualLanDraft,
  onManualLanDraftChange,
  onSaveManualLan,
  onProbe,
}: {
  friend: FriendView;
  fallbackRelayUrl?: string;
  publicRelayDisabled?: boolean;
  probing: boolean;
  manualLanDraft: string;
  onManualLanDraftChange: (v: string) => void;
  onSaveManualLan: () => void;
  onProbe?: (deviceId: string) => void;
}) {
  const { L } = useI18n();
  const showRelay = !publicRelayDisabled || Boolean(fallbackRelayUrl);
  return (
    <div
      className="fd-conn-pop"
      role="dialog"
      aria-label={L("连接路径与内网配置", "Connection & LAN settings")}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="fd-conn-pop-head">
        <strong>{L("连接路径与内网配置", "Connection & LAN")}</strong>
        {onProbe && (
          <button type="button" className="btn ghost btn-sm" disabled={probing} onClick={() => onProbe(friend.deviceId)}>
            <RefreshCw size={12.5} strokeWidth={1.9} />
            <span>{probing ? L("测通中…", "Probing…") : L("测通", "Probe")}</span>
          </button>
        )}
      </div>

      <div className="fd-conn-pop-row">
        <div className="fd-conn-pop-k">
          <span>{L("自动探测内网", "Auto LAN")}</span>
          <span className={`friends-tag${friend.status === "lan" ? " is-green" : ""}`}>
            {friend.status === "lan"
              ? L("当前使用", "Active")
              : friend.lanAddrs.length > 0
                ? L("备用", "Standby")
                : L("未通告", "None")}
          </span>
        </div>
        <div className="fd-conn-pop-v friends-mono">
          {friend.lanAddrs.length > 0
            ? friend.lanAddrs.join(" · ")
            : publicRelayDisabled && !fallbackRelayUrl
              ? L("未通告内网地址，请手动补充", "None announced — add manually")
              : L("未通告，自动走中继", "None announced — uses relay")}
        </div>
      </div>

      {showRelay && (
        <div className="fd-conn-pop-row">
          <div className="fd-conn-pop-k">
            <span>{publicRelayDisabled && fallbackRelayUrl ? L("盲转中继", "Blind Relay") : L("公网盲转中继", "Public Blind Relay")}</span>
            <span className={`friends-tag${friend.status === "relay" ? " is-green" : ""}`}>
              {friend.status === "relay" ? L("当前使用", "Active") : L("兜底", "Fallback")}
            </span>
          </div>
          <div className="fd-conn-pop-v friends-mono">{friend.relayUrl || fallbackRelayUrl || "—"}</div>
        </div>
      )}

      <div className="fd-conn-pop-row">
        <div className="fd-conn-pop-k">
          <label htmlFor={`manual-lan-${friend.deviceId}`}>{L("手动补充内网地址", "Manual LAN Address")}</label>
          <span>{L("逗号分隔", "Comma-separated")}</span>
        </div>
        <input
          id={`manual-lan-${friend.deviceId}`}
          className="fd-conn-input friends-mono"
          value={manualLanDraft}
          onChange={(e) => onManualLanDraftChange(e.target.value)}
          onBlur={onSaveManualLan}
          onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
          placeholder="192.168.x.x:18991"
        />
      </div>
    </div>
  );
}

function FriendHeaderMoreMenu({
  open,
  onToggle,
  onEditAlias,
  onOpenConn,
  onRequestRemove,
  onRequestBlock,
}: {
  open: boolean;
  onToggle: () => void;
  onEditAlias: () => void;
  onOpenConn: () => void;
  onRequestRemove: () => void;
  onRequestBlock: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="fd-more-wrap" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        className="icon-btn"
        aria-expanded={open}
        aria-label={L("更多操作", "More actions")}
        title={L("更多操作", "More actions")}
        onClick={onToggle}
      >
        <MoreHorizontal size={15} strokeWidth={1.9} />
      </button>
      {open && (
        <div className="fd-pop-menu" role="menu">
          <button type="button" role="menuitem" className="fd-pop-item" onClick={onEditAlias}>
            <Pencil size={13} strokeWidth={1.85} />
            <span>{L("修改备注名", "Edit alias")}</span>
          </button>
          <button type="button" role="menuitem" className="fd-pop-item" onClick={onOpenConn}>
            <Network size={13} strokeWidth={1.85} />
            <span>{L("连接与内网设置", "Connection & LAN")}</span>
          </button>
          <div className="fd-pop-div" />
          <button type="button" role="menuitem" className="fd-pop-item is-danger" onClick={onRequestRemove}>
            <Trash2 size={13} strokeWidth={1.85} />
            <span>{L("移除好友…", "Remove friend…")}</span>
          </button>
          <button type="button" role="menuitem" className="fd-pop-item is-danger" onClick={onRequestBlock}>
            <Ban size={13} strokeWidth={1.85} />
            <span>{L("拉黑并举报…", "Block & report…")}</span>
          </button>
        </div>
      )}
    </div>
  );
}

function FriendInlineAlias({
  name,
  remoteMode,
  editing,
  draft,
  onStartEdit,
  onCancelEdit,
  onDraftChange,
  onSave,
}: {
  name: string;
  remoteMode: boolean;
  editing: boolean;
  draft: string;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onDraftChange: (v: string) => void;
  onSave: () => void;
}) {
  const { L } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  if (remoteMode) return <span className="fd-name-static">{name}</span>;
  if (editing) {
    return (
      <input
        ref={inputRef}
        className="fd-name-input"
        aria-label={L("好友备注名", "Friend alias")}
        value={draft}
        onChange={(e) => onDraftChange(e.target.value)}
        onBlur={onSave}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur();
          else if (e.key === "Escape") {
            e.preventDefault();
            onCancelEdit();
          }
        }}
      />
    );
  }
  return (
    <button
      type="button"
      className="fd-name-btn"
      title={L("点击修改好友备注名", "Click to edit local alias")}
      onClick={onStartEdit}
    >
      <span>{name}</span>
      <Pencil size={12} strokeWidth={1.9} className="fd-name-pencil" aria-hidden="true" />
    </button>
  );
}

function FriendStatusTrigger({
  friend,
  remoteMode,
  statusLabel,
  fallbackRelayUrl,
  publicRelayDisabled,
  probing,
  manualLanDraft,
  connOpen,
  onToggle,
  onManualLanDraftChange,
  onSaveManualLan,
  onProbe,
}: {
  friend: FriendView;
  remoteMode: boolean;
  statusLabel: string;
  fallbackRelayUrl?: string;
  publicRelayDisabled?: boolean;
  probing: boolean;
  manualLanDraft: string;
  connOpen: boolean;
  onToggle: () => void;
  onManualLanDraftChange: (v: string) => void;
  onSaveManualLan: () => void;
  onProbe?: (deviceId: string) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="fd-conn-anchor" onClick={(e) => e.stopPropagation()}>
      {remoteMode ? (
        <span className={`friends-link-pill is-${friend.status}`}>
          <span className="friends-link-pill-dot" />
          {statusLabel}
        </span>
      ) : (
        <>
          <button
            type="button"
            className={`friends-link-pill fd-conn-pill is-${friend.status}`}
            aria-expanded={connOpen}
            title={L("点击查看与配置连接路径", "Click to view and configure connection")}
            onClick={onToggle}
          >
            <span className="friends-link-pill-dot" />
            <span>{statusLabel}</span>
            <ChevronDown size={12} strokeWidth={2.1} aria-hidden="true" />
          </button>
          {connOpen && (
            <FriendConnectionPopover
              friend={friend}
              fallbackRelayUrl={fallbackRelayUrl}
              publicRelayDisabled={publicRelayDisabled}
              probing={probing}
              manualLanDraft={manualLanDraft}
              onManualLanDraftChange={onManualLanDraftChange}
              onSaveManualLan={onSaveManualLan}
              onProbe={onProbe}
            />
          )}
        </>
      )}
    </div>
  );
}

function FriendSubMetaRow({
  friend,
  subMeta,
  onCopyText,
}: {
  friend: FriendView;
  subMeta: string;
  onCopyText: (text: string, okText: string) => void;
}) {
  const { L } = useI18n();
  if (!subMeta) return null;
  return (
    <div className="fd-submeta-row">
      <button
        type="button"
        className="friends-hero-id-btn fd-id-btn"
        title={L("点击复制公钥指纹", "Click to copy public key fingerprint")}
        onClick={() => onCopyText(friend.fingerprint, L("公钥指纹已复制", "Fingerprint copied"))}
      >
        <span>{subMeta}</span>
        <Copy size={11.5} strokeWidth={1.9} aria-hidden="true" />
      </button>
      {friend.source === "plaza" && (
        <span
          className="friends-tag"
          title={friend.sourceNote ? L(`敲门留言：${friend.sourceNote}`, `Knock note: ${friend.sourceNote}`) : undefined}
        >
          {friend.sourceLabel
            ? L(`来自广场 · ${friend.sourceLabel}`, `Plaza · ${friend.sourceLabel}`)
            : L("来自广场", "From Plaza")}
        </span>
      )}
    </div>
  );
}

export interface FriendDetailHeaderProps {
  friend: FriendView;
  remoteMode: boolean;
  fallbackRelayUrl?: string;
  publicRelayDisabled?: boolean;
  probing: boolean;
  openingTopic: boolean;
  connOpen: boolean;
  onConnOpenChange: (next: boolean) => void;
  onProbe?: (deviceId: string) => void;
  onOpenTopic: (deviceId: string) => void;
  onCopyText: (text: string, okText: string) => void;
  onSnapshotChange: (next: FriendsSnapshot) => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
  onRequestRemove: () => void;
  onRequestBlock: () => void;
}

export function FriendDetailHeader({
  friend,
  remoteMode,
  fallbackRelayUrl,
  publicRelayDisabled,
  probing,
  openingTopic,
  connOpen,
  onConnOpenChange,
  onProbe,
  onOpenTopic,
  onCopyText,
  onSnapshotChange,
  onFlashNotice,
  onRequestRemove,
  onRequestBlock,
}: FriendDetailHeaderProps) {
  const { L } = useI18n();
  const manualLanKey = (friend.manualLanAddrs || []).join(", ");
  const [aliasDraft, setAliasDraft] = useState(friend.name || "");
  const [manualLanDraft, setManualLanDraft] = useState(manualLanKey);
  const [editingAlias, setEditingAlias] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);

  useEffect(() => {
    setAliasDraft(friend.name || "");
  }, [friend.name]);

  useEffect(() => {
    setManualLanDraft(manualLanKey);
  }, [manualLanKey]);

  useEffect(() => {
    if (!connOpen && !moreOpen) return;
    const closeAll = () => {
      onConnOpenChange(false);
      setMoreOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeAll();
    };
    window.addEventListener("click", closeAll);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("click", closeAll);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [connOpen, moreOpen, onConnOpenChange]);

  async function saveAlias() {
    const trimmed = aliasDraft.trim();
    setEditingAlias(false);
    if (!trimmed) {
      setAliasDraft(friend.name || "");
      return;
    }
    if (trimmed === friend.name) return;
    try {
      onSnapshotChange(await api.updateFriend(friend.deviceId, { name: trimmed }));
      onFlashNotice(L("已更新好友备注名", "Friend alias updated"));
    } catch (err) {
      setAliasDraft(friend.name || "");
      onFlashNotice(err instanceof Error ? err.message : L("更新失败", "Update failed"), true);
    }
  }

  async function saveManualLan() {
    const list = manualLanDraft.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    if (list.join(",") === (friend.manualLanAddrs || []).join(",")) return;
    try {
      onSnapshotChange(await api.updateFriend(friend.deviceId, { manualLanAddrs: list }));
      onFlashNotice(L("已更新手动内网地址", "Manual LAN addresses saved"));
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("保存失败", "Save failed"), true);
    }
  }

  const statusLabel = formatFriendStatusLabel(friend.status, friend.latencyMs, L);
  const subMeta = friend.deviceName ? `${friend.deviceName} · ${friend.fingerprint}` : friend.fingerprint;

  return (
    <header className="fd-head">
      <div className="fd-head-left">
        <HumanAvatar
          name={friend.name}
          avatar={friend.avatar}
          size={48}
          fallbackInitial="?"
          badge={<span className={`friends-status-dot is-on-canvas is-${friend.status}`} />}
        />
        <div className="fd-head-meta">
          <div className="fd-title-row">
            <FriendInlineAlias
              name={friend.name}
              remoteMode={remoteMode}
              editing={editingAlias}
              draft={aliasDraft}
              onStartEdit={() => setEditingAlias(true)}
              onCancelEdit={() => {
                setAliasDraft(friend.name || "");
                setEditingAlias(false);
              }}
              onDraftChange={setAliasDraft}
              onSave={() => void saveAlias()}
            />

            <FriendStatusTrigger
              friend={friend}
              remoteMode={remoteMode}
              statusLabel={statusLabel}
              fallbackRelayUrl={fallbackRelayUrl}
              publicRelayDisabled={publicRelayDisabled}
              probing={probing}
              manualLanDraft={manualLanDraft}
              connOpen={connOpen}
              onToggle={() => {
                setMoreOpen(false);
                onConnOpenChange(!connOpen);
              }}
              onManualLanDraftChange={setManualLanDraft}
              onSaveManualLan={() => void saveManualLan()}
              onProbe={onProbe}
            />
          </div>

          <FriendSubMetaRow friend={friend} subMeta={subMeta} onCopyText={onCopyText} />
        </div>
      </div>

      <div className="fd-head-actions">
        {!remoteMode && onProbe && (
          <button
            type="button"
            className="icon-btn"
            disabled={probing}
            title={probing ? L("测通中…", "Probing…") : L("测通连接", "Probe connection")}
            aria-label={L("测通连接", "Probe connection")}
            onClick={() => onProbe(friend.deviceId)}
          >
            <RefreshCw size={14} strokeWidth={1.9} />
          </button>
        )}
        <button
          type="button"
          className="btn primary btn-sm"
          disabled={openingTopic}
          onClick={() => onOpenTopic(friend.deviceId)}
        >
          <span>{L("打开对话", "Open Chat")}</span>
          <ArrowUpRight size={13} strokeWidth={1.9} />
        </button>
        {!remoteMode && (
          <FriendHeaderMoreMenu
            open={moreOpen}
            onToggle={() => {
              onConnOpenChange(false);
              setMoreOpen((v) => !v);
            }}
            onEditAlias={() => {
              setMoreOpen(false);
              setEditingAlias(true);
            }}
            onOpenConn={() => {
              setMoreOpen(false);
              onConnOpenChange(true);
            }}
            onRequestRemove={() => {
              setMoreOpen(false);
              onRequestRemove();
            }}
            onRequestBlock={() => {
              setMoreOpen(false);
              onRequestBlock();
            }}
          />
        )}
      </div>
    </header>
  );
}
