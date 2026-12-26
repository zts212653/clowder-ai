import { AlertTriangle, ArrowUpRight, Check, Copy, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Agent, type FriendsSnapshot, type FriendView } from "../../lib/api";
import {
  MAX_SHARE_NOTE_RUNES,
  effectiveReplyPolicy,
  countUnicodeRunes,
  normalizeShareNoteForSave,
  sanitizeShareNoteInput,
} from "../../lib/friendPrivacy";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { AutoAllowDangerModal } from "../../ui/OutboundSafetyUI";
import { formatFriendStatusLabel, friendCatToAgent, shellQuote } from "./friendsUtils";

export interface FriendDetailPaneProps {
  friend: FriendView;
  agents: Agent[];
  globalExposedCatIds: string[];
  remoteMode: boolean;
  fallbackRelayUrl?: string;
  publicRelayDisabled?: boolean;
  probing: boolean;
  openingTopic: boolean;
  onProbe?: (deviceId: string) => void;
  onOpenTopic: (deviceId: string) => void;
  onGoToMyProfile: (returnFriendId: string) => void;
  onCopyText: (text: string, okText: string) => void;
  onSnapshotChange: (next: FriendsSnapshot) => void;
  onAfterRemove: (next: FriendsSnapshot) => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
}

function FriendStatusPill({ status, latencyMs }: { status: FriendView["status"]; latencyMs?: number }) {
  const { L } = useI18n();
  return (
    <span className={`friends-link-pill is-${status}`}>
      <span className="friends-link-pill-dot" />
      {formatFriendStatusLabel(status, latencyMs, L)}
    </span>
  );
}

function FriendExposedCatsCard({ friend, onCopyText }: { friend: FriendView; onCopyText: (text: string, okText: string) => void }) {
  const { L } = useI18n();
  const safePeerId = /^[A-Za-z0-9_-]{1,64}$/.test(friend.deviceId) ? friend.deviceId : shellQuote(friend.deviceId);
  return (
    <div className="friends-card">
      {friend.cats.length === 0 ? (
        <div className="friends-row-item">
          <span className="friends-row-sub-text">{L("暂未同步对方猫列表", "No cat info yet")}</span>
        </div>
      ) : (
        friend.cats.map((c) => {
          const catFlag = c.isDefault ? "" : ` --cat ${shellQuote(c.id || c.name)}`;
          const cmd = `clowder friend send ${safePeerId}${catFlag} '...'`;
          return (
            <div key={c.id || c.name} className="friends-cat-row">
              <AgentAvatar agent={friendCatToAgent(c)} size={AVATAR_SIZE.control} />
              <div className="friends-cat-info">
                <div className="friends-cat-name-row">
                  <span>{c.name}</span>
                  {c.isDefault && <span className="friends-tag">{L("默认接待", "Default")}</span>}
                </div>
                {c.role && <div className="friends-cat-role">{c.role}</div>}
              </div>
              <button type="button" className="btn ghost btn-sm" onClick={() => onCopyText(cmd, L("点名命令已复制", "Command copied"))}>
                <Copy size={13} strokeWidth={1.85} /><span>{L("复制命令", "Copy CLI")}</span>
              </button>
            </div>
          );
        })
      )}
    </div>
  );
}

function FriendReachabilityCard({
  friend, fallbackRelayUrl, publicRelayDisabled, aliasDraft, onAliasDraftChange, onSaveAlias,
  manualLanDraft, onManualLanDraftChange, onSaveManualLan, confirmRemoveId, onRemove,
}: {
  friend: FriendView;
  fallbackRelayUrl?: string;
  publicRelayDisabled?: boolean;
  aliasDraft: string;
  onAliasDraftChange: (v: string) => void;
  onSaveAlias: () => void;
  manualLanDraft: string;
  onManualLanDraftChange: (v: string) => void;
  onSaveManualLan: () => void;
  confirmRemoveId: string | null;
  onRemove: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="friends-card">
      <div className="friends-row-item">
        <div>
          <div className="friends-row-label">{L("好友备注名", "Alias")}</div>
          <div className="friends-row-sub-text">{L("仅本机显示的备注名称", "Local display alias for this friend")}</div>
        </div>
        <input className="friends-inline-input" value={aliasDraft} onChange={(e) => onAliasDraftChange(e.target.value)} onBlur={onSaveAlias} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
      </div>
      <div className="friends-row-item">
        <div style={{ minWidth: 0 }}>
          <div className="friends-row-label">{L("自动探测内网地址", "Auto LAN Addresses")}</div>
          <div className="friends-row-sub-text friends-mono">
            {friend.lanAddrs.length > 0
              ? friend.lanAddrs.join(" · ")
              : publicRelayDisabled && !fallbackRelayUrl
                ? L("未通告内网地址，请手动补充", "None announced — add manually")
                : L("未通告内网地址，自动走中继", "None announced — uses relay")}
          </div>
        </div>
        <span className="friends-tag">{friend.status === "lan" ? L("当前使用", "Active") : friend.lanAddrs.length > 0 ? L("备用", "Standby") : L("未配置", "None")}</span>
      </div>
      <div className="friends-row-item">
        <div>
          <div className="friends-row-label">{L("手动补充内网地址", "Manual LAN Address")}</div>
          <div className="friends-row-sub-text">{L("支持多个，逗号分隔，如 10.0.1.8:18991", "Comma-separated, e.g. 10.0.1.8:18991")}</div>
        </div>
        <input className="friends-inline-input is-mono" value={manualLanDraft} onChange={(e) => onManualLanDraftChange(e.target.value)} onBlur={onSaveManualLan} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} placeholder="192.168.x.x:18991" />
      </div>
      {(!publicRelayDisabled || Boolean(fallbackRelayUrl)) && (
        <div className="friends-row-item">
          <div style={{ minWidth: 0 }}>
            <div className="friends-row-label">
              {publicRelayDisabled && fallbackRelayUrl
                ? L("盲转中继", "Blind Relay")
                : L("公网中继", "Blind Relay")}
            </div>
            <div className="friends-row-sub-text friends-mono">{friend.relayUrl || fallbackRelayUrl || "—"}</div>
          </div>
          <span className="friends-tag">{friend.status === "relay" ? L("当前使用", "Active") : L("兜底通道", "Fallback")}</span>
        </div>
      )}
      <div className="friends-row-item">
        <div>
          <div className="friends-row-label">{L("信任关系", "Trust")}</div>
          <div className="friends-row-sub-text">{L("移除后对方公钥立即作废，无法再发消息", "Removing revokes their key immediately")}</div>
        </div>
        <button type="button" className="btn danger-ghost btn-sm" onClick={onRemove}>
          <Trash2 size={13} strokeWidth={1.85} />
          <span>{confirmRemoveId === friend.deviceId ? L("再点确认移除", "Confirm Remove") : L("移除好友", "Remove")}</span>
        </button>
      </div>
    </div>
  );
}

function FriendDetailHero({
  friend,
  probing,
  openingTopic,
  onProbe,
  onOpenTopic,
}: Pick<FriendDetailPaneProps, "friend" | "probing" | "openingTopic" | "onProbe" | "onOpenTopic">) {
  const { L } = useI18n();
  return (
    <div className="friends-hero">
      <div className="friends-hero-left">
        <HumanAvatar
          name={friend.name}
          avatar={friend.avatar}
          size={44}
          fallbackInitial="?"
          badge={<span className={`friends-status-dot is-${friend.status}`} />}
        />
        <div style={{ minWidth: 0 }}>
          <div className="friends-hero-title-row">
            <span className="friends-hero-name">{friend.name}</span>
            <FriendStatusPill status={friend.status} latencyMs={friend.latencyMs} />
          </div>
          <div className="friends-hero-id">{friend.deviceName ? `${friend.deviceName} · ` : ""}{friend.fingerprint}</div>
        </div>
      </div>
      <div className="friends-hero-actions">
        {onProbe && <button type="button" className="btn btn-sm" disabled={probing} onClick={() => onProbe(friend.deviceId)}>
          <RefreshCw size={13} strokeWidth={1.85} /><span>{probing ? L("测通中…", "Probing…") : L("测通", "Probe")}</span>
        </button>}
        <button type="button" className="btn primary btn-sm" disabled={openingTopic} onClick={() => onOpenTopic(friend.deviceId)}>
          <span>{L("打开对话", "Open Chat")}</span><ArrowUpRight size={13} strokeWidth={1.9} />
        </button>
      </div>
    </div>
  );
}

function FriendPrivacyCard({ friend, agents, globalExposedCatIds, onSnapshotChange, onFlashNotice, onGoToMyProfile }:
  Pick<FriendDetailPaneProps, "friend" | "agents" | "globalExposedCatIds" | "onSnapshotChange" | "onFlashNotice" | "onGoToMyProfile">) {
  const { L } = useI18n();
  const policy = effectiveReplyPolicy(friend.replyPolicy);
  const [draft, setDraft] = useState(friend.shareNote ?? "");
  const [saving, setSaving] = useState(false);
  const [confirmAutoOpen, setConfirmAutoOpen] = useState(false);
  useEffect(() => setDraft(friend.shareNote ?? ""), [friend.shareNote]);
  const count = countUnicodeRunes(draft);
  const over = count > MAX_SHARE_NOTE_RUNES;
  const global = new Set(globalExposedCatIds);
  const cats = agents.filter(a => global.has(a.id));
  const inherit = !friend.exposedCatIds?.length;
  const selected = cats.filter(a => inherit || friend.exposedCatIds?.includes(a.id)).map(a => a.id);

  async function save(patch: Parameters<typeof api.updateFriend>[1]) {
    setSaving(true);
    try {
      onSnapshotChange(await api.updateFriend(friend.deviceId, patch));
      onFlashNotice(L("好友隐私设置已保存", "Privacy settings saved"));
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("保存失败", "Save failed"), true);
    } finally {
      setSaving(false);
    }
  }

  function commitNote() {
    if (over) return;
    const shareNote = normalizeShareNoteForSave(draft);
    setDraft(shareNote);
    if (shareNote !== (friend.shareNote ?? "")) void save({ shareNote });
  }

  return (
    <div className="friends-card">
      <div className="friends-row-item">
        <div>
          <div className="friends-row-label">{L("本机猫代发消息", "Local cat relays")}</div>
          <div className="friends-row-sub-text">
            {L(
              "新好友默认「发送前问我」；你直传给对方猫的消息无需确认",
              "New friends default to \"Ask before sending\". Direct sends never require confirmation.",
            )}
          </div>
          {policy === "auto" && (
            <div className="safety-policy-warn-hint">
              <AlertTriangle size={12} strokeWidth={2.2} aria-hidden="true" />
              <span>{L("当前为自动放行，本机猫可能直接发出敏感信息", "Automatic sending enabled — local cats may share sensitive context directly")}</span>
            </div>
          )}
        </div>
        <div className="seg seg-sm">
          {(["ask_before_send", "auto"] as const).map((replyPolicy) => (
            <button key={replyPolicy} type="button" disabled={saving} aria-pressed={policy === replyPolicy}
              className={policy === replyPolicy ? "seg-btn is-active" : "seg-btn"}
              onClick={() => {
                if (policy === replyPolicy) return;
                if (replyPolicy === "auto") {
                  setConfirmAutoOpen(true);
                  return;
                }
                void save({ replyPolicy });
              }}>
              {replyPolicy === "auto" ? L("自动放行", "Automatic") : L("发送前问我", "Ask before sending")}
            </button>
          ))}
        </div>
      </div>
      <AutoAllowDangerModal
        open={confirmAutoOpen}
        kind="friend_auto"
        targetName={friend.name}
        busy={saving}
        onCancel={() => setConfirmAutoOpen(false)}
        onConfirm={async () => {
          await save({ replyPolicy: "auto" });
          setConfirmAutoOpen(false);
        }}
      />
      <div className="friends-row-item">
        <div>
          <div className="friends-row-label">{L("分享提醒", "Sharing reminder")}</div>
          <div className="friends-row-sub-text">{L("只提醒自家猫，不发给对方", "Only visible to your cats")}</div>
        </div>
        <div className="friends-share-note-wrap">
          <div className="friends-share-note-row">
            <input className="friends-inline-input friends-share-note-input" value={draft}
              aria-label={L("分享提醒", "Sharing reminder")} disabled={saving} aria-invalid={over}
              placeholder={L("例如：只聊公开接口", "e.g. Public APIs only")}
              onChange={e => setDraft(sanitizeShareNoteInput(e.target.value))}
              onBlur={commitNote}
              onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur(); }}
            />
            <span className="friends-share-note-count">{count}/{MAX_SHARE_NOTE_RUNES}</span>
          </div>
          {over && <div className="friends-share-note-err">{L("超出字数限制，尚未保存", "Too long to save")}</div>}
        </div>
      </div>
      <div className="friends-row-item">
        <div>
          <div className="friends-row-label">{L("开放给 TA 的猫", "Cats available to this friend")}</div>
          <div className="friends-row-sub-text">
            {!cats.length ? L("我的名片尚未开放接待猫", "No cats exposed in My Card")
              : !selected.length ? L("所选猫已不在开放范围，目前开放 0 只", "No selected cats are exposed")
              : inherit ? L("沿用我的名片，包含以后新开放的猫", "Includes future additions to My Card")
              : L("只开放勾选的猫，至少保留一只", "Only selected cats, at least one")}
          </div>
          {!selected.length && <button type="button" className="btn btn-sm" onClick={() => onGoToMyProfile(friend.deviceId)}>
            {L("去「我的名片」开放", "Open My Card")}
          </button>}
        </div>
        {cats.length > 0 && <div className="friends-exposed-controls">
          <button type="button" className="btn btn-sm" disabled={saving || inherit}
            onClick={() => void save({ exposedCatIds: [] })}>{L("沿用全局", "Use global")}</button>
          <div className="friends-avatar-picker">
            {cats.map(a => {
              const picked = selected.includes(a.id);
              return (
                <button key={a.id} type="button" title={a.displayName} aria-pressed={picked}
                  disabled={saving || (picked && selected.length === 1)}
                  className={`friends-avatar-pick ${picked ? "is-picked" : "is-dim"}`}
                  onClick={() => void save({ exposedCatIds: picked ? selected.filter(id => id !== a.id) : [...selected, a.id] })}>
                  <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
                  {picked && <span className="friends-avatar-check"><Check size={9} strokeWidth={3} /></span>}
                </button>
              );
            })}
          </div>
        </div>}
      </div>
    </div>
  );
}

export function FriendDetailPane({
  friend, agents, globalExposedCatIds, remoteMode, fallbackRelayUrl, publicRelayDisabled,
  probing, openingTopic, onProbe, onOpenTopic, onGoToMyProfile,
  onCopyText, onSnapshotChange, onAfterRemove, onFlashNotice,
}: FriendDetailPaneProps) {
  const { L } = useI18n();
  const [aliasDraft, setAliasDraft] = useState(friend.name || "");
  const [manualLanDraft, setManualLanDraft] = useState((friend.manualLanAddrs || []).join(", "));
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  const syncedDeviceRef = useRef(friend.deviceId);
  const syncedNameRef = useRef(friend.name || "");
  const syncedManualLanRef = useRef((friend.manualLanAddrs || []).join(", "));
  const manualLanKey = (friend.manualLanAddrs || []).join(", ");

  useEffect(() => {
    const switchedDevice = syncedDeviceRef.current !== friend.deviceId;
    if (switchedDevice) {
      syncedDeviceRef.current = friend.deviceId;
      setConfirmRemoveId(null);
    }
    if (switchedDevice || syncedNameRef.current !== (friend.name || "")) {
      syncedNameRef.current = friend.name || "";
      setAliasDraft(friend.name || "");
    }
    if (switchedDevice || syncedManualLanRef.current !== manualLanKey) {
      syncedManualLanRef.current = manualLanKey;
      setManualLanDraft(manualLanKey);
    }
  }, [friend.deviceId, friend.name, manualLanKey]);

  const handleSaveAlias = useCallback(async () => {
    const trimmed = aliasDraft.trim();
    if (!trimmed || trimmed === friend.name) return;
    try {
      onSnapshotChange(await api.updateFriend(friend.deviceId, { name: trimmed }));
      onFlashNotice(L("已更新好友备注名", "Friend alias updated"));
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("更新失败", "Update failed"), true);
    }
  }, [friend.deviceId, friend.name, aliasDraft, onSnapshotChange, onFlashNotice, L]);

  const handleSaveManualLan = useCallback(async () => {
    const list = manualLanDraft.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    if (list.join(",") === (friend.manualLanAddrs || []).join(",")) return;
    try {
      onSnapshotChange(await api.updateFriend(friend.deviceId, { manualLanAddrs: list }));
      onFlashNotice(L("已更新手动内网地址", "Manual LAN addresses saved"));
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("保存失败", "Save failed"), true);
    }
  }, [friend.deviceId, friend.manualLanAddrs, manualLanDraft, onSnapshotChange, onFlashNotice, L]);

  const handleRemove = useCallback(async () => {
    if (confirmRemoveId !== friend.deviceId) {
      setConfirmRemoveId(friend.deviceId);
      return;
    }
    try {
      const next = await api.removeFriend(friend.deviceId);
      setConfirmRemoveId(null);
      onAfterRemove(next);
      onFlashNotice(L(`已移除好友「${friend.name}」，其公钥已失效`, `Removed ${friend.name}; public key revoked`));
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("移除失败", "Remove failed"), true);
    }
  }, [confirmRemoveId, friend.deviceId, friend.name, onAfterRemove, onFlashNotice, L]);

  return (
    <>
      <FriendDetailHero
        friend={friend}
        probing={probing}
        openingTopic={openingTopic}
        onProbe={remoteMode ? undefined : onProbe}
        onOpenTopic={onOpenTopic}
      />

      <div className="friends-sec-label">
        <span>{L("好友隐私", "Privacy")}</span>
      </div>
      <FriendPrivacyCard key={friend.deviceId} friend={friend} agents={agents} globalExposedCatIds={globalExposedCatIds}
        onSnapshotChange={onSnapshotChange} onFlashNotice={onFlashNotice} onGoToMyProfile={onGoToMyProfile} />

      <div className="friends-sec-label">
        <span>{L("对方开放点名的猫", "Exposed Cats")}</span>
        <span>{friend.cats.length} {L("只", "cats")}</span>
      </div>
      <FriendExposedCatsCard friend={friend} onCopyText={onCopyText} />

      {!remoteMode && <>
        <div className="friends-sec-label">
          <span>{L("最近可达路径与备注", "Reachability & Alias")}</span>
          <span>
            {publicRelayDisabled && !fallbackRelayUrl
              ? L("仅内网直连", "LAN Direct Only")
              : L("内网优先 · 中继兜底", "LAN First · Relay Fallback")}
          </span>
        </div>
        <FriendReachabilityCard
          friend={friend} fallbackRelayUrl={fallbackRelayUrl} publicRelayDisabled={publicRelayDisabled}
          aliasDraft={aliasDraft} onAliasDraftChange={setAliasDraft} onSaveAlias={() => void handleSaveAlias()}
          manualLanDraft={manualLanDraft} onManualLanDraftChange={setManualLanDraft} onSaveManualLan={() => void handleSaveManualLan()}
          confirmRemoveId={confirmRemoveId} onRemove={() => void handleRemove()}
        />
      </>}
    </>
  );
}
