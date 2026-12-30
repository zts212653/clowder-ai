import { BellOff, Check, EyeOff, Terminal } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Agent, type FriendsSnapshot, type FriendView } from "../../lib/api";
import {
  MAX_SHARE_NOTE_RUNES,
  countUnicodeRunes,
  effectiveReplyPolicy,
  normalizeShareNoteForSave,
  sanitizeShareNoteInput,
} from "../../lib/friendPrivacy";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import "../../ui/OutboundSafetyUI.css";
import { FriendPolicyConfirmModal, RemoveFriendConfirmModal } from "./FriendConfirmModals";
import { FriendDetailHeader } from "./FriendDetailHeader";
import "./FriendDetailPane.css";
import {
  buildReplyPolicyTransition,
  friendCatToAgent,
  shellQuote,
  type ReplyPolicyTransition,
} from "./friendsUtils";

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

function formatRelayHost(url: string): string {
  return url.replace(/^wss?:\/\//i, "").replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

function FriendBidirectionalCatsCard({
  friend,
  agents,
  globalExposedCatIds,
  remoteMode,
  saving,
  onSavePrivacy,
  onCopyText,
  onGoToMyProfile,
  onFlashNotice,
}: {
  friend: FriendView;
  agents: Agent[];
  globalExposedCatIds: string[];
  remoteMode: boolean;
  saving: boolean;
  onSavePrivacy: (patch: Parameters<typeof api.updateFriend>[1]) => Promise<{ ok: boolean; error?: string }>;
  onCopyText: (text: string, okText: string) => void;
  onGoToMyProfile: (returnFriendId: string) => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
}) {
  const { L } = useI18n();
  const safePeerId = /^[A-Za-z0-9_-]{1,64}$/.test(friend.deviceId) ? friend.deviceId : shellQuote(friend.deviceId);
  const globalSet = new Set(globalExposedCatIds);
  const cats = agents.filter((a) => globalSet.has(a.id));
  const inherit = !friend.exposedCatIds?.length;
  const selected = cats.filter((a) => inherit || friend.exposedCatIds?.includes(a.id)).map((a) => a.id);

  function handleToggleCat(agentId: string) {
    if (cats.length <= 1 || saving) return;
    const picked = selected.includes(agentId);
    if (picked && selected.length === 1) {
      onFlashNotice(L("至少保留 1 只开放猫", "Keep at least 1 exposed cat"), true);
      return;
    }
    const nextIds = picked ? selected.filter((id) => id !== agentId) : [...selected, agentId];
    void onSavePrivacy({ exposedCatIds: nextIds });
  }

  return (
    <div className="friends-card">
      <div className="fd-bi-grid">
        <div className="fd-bi-col">
          <div className="fd-bi-head">
            <span>{L("对方接待猫", "Their Cats")}</span>
            <span>{friend.cats.length} {L("只", "cats")}</span>
          </div>
          {friend.cats.length === 0 ? (
            <div className="fd-bi-empty">{L("暂未同步对方开放的猫", "No cats synced yet")}</div>
          ) : (
            <div className="fd-peer-list">
              {friend.cats.map((c) => {
                const catFlag = c.isDefault ? "" : ` --cat ${shellQuote(c.id || c.name)}`;
                const cmd = `clowder friend send ${safePeerId}${catFlag} '...'`;
                return (
                  <div key={c.id || c.name} className="fd-peer-mini">
                    <AgentAvatar agent={friendCatToAgent(c)} size={AVATAR_SIZE.control} />
                    <div className="fd-peer-mini-meta">
                      <div className="fd-peer-mini-name">
                        <span>{c.name}</span>
                        {c.isDefault && <span className="friends-tag">{L("默认", "Default")}</span>}
                      </div>
                      {c.role && <div className="fd-peer-mini-role" title={c.role}>{c.role}</div>}
                    </div>
                    {!remoteMode && (
                      <button
                        type="button"
                        className="icon-btn is-sm"
                        title={L("复制 CLI 点名命令", "Copy CLI command")}
                        aria-label={L(`复制点名 ${c.name} 的命令`, `Copy CLI command for ${c.name}`)}
                        onClick={() => onCopyText(cmd, L("点名命令已复制", "Command copied"))}
                      >
                        <Terminal size={13} strokeWidth={1.9} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="fd-bi-col">
          <div className="fd-bi-head">
            <span>{L("我开放给 TA", "My Cats Open to Them")}</span>
            {cats.length === 0 ? (
              <button type="button" className="fd-inline-link" onClick={() => onGoToMyProfile(friend.deviceId)}>
                {L("去「我的名片」开放 ›", "Open My Card ›")}
              </button>
            ) : cats.length === 1 ? (
              <button type="button" className="fd-inline-link" onClick={() => onGoToMyProfile(friend.deviceId)}>
                {L("全局 1 只 ›", "1 global ›")}
              </button>
            ) : inherit ? (
              <button
                type="button"
                className="fd-inline-link"
                disabled={saving}
                onClick={() => onFlashNotice(L("直接点击下方猫头像即可单独开关", "Click any cat chip below to customize"))}
              >
                {L("沿用全局 · 点猫可改", "Global · Click to customize")}
              </button>
            ) : (
              <button
                type="button"
                className="fd-inline-link"
                disabled={saving}
                onClick={() => void onSavePrivacy({ exposedCatIds: [] })}
              >
                {L("恢复沿用全局", "Use global")}
              </button>
            )}
          </div>

          {cats.length === 0 ? (
            <div className="fd-bi-empty">{L("我的名片尚未开放接待猫", "No cats exposed in My Card")}</div>
          ) : (
            <div className="fd-cat-chips">
              {cats.map((a) => {
                const picked = selected.includes(a.id);
                const interactive = cats.length > 1;
                return (
                  <button
                    key={a.id}
                    type="button"
                    aria-pressed={picked}
                    disabled={saving || !interactive}
                    className={`fd-cat-chip${interactive ? " is-interactive" : ""}${picked ? " is-selected" : " is-dim"}`}
                    title={
                      !interactive
                        ? L(`${a.displayName}（当前全局仅开放这一只猫）`, `${a.displayName} (only global cat exposed)`)
                        : picked
                          ? L(`点击对 ${friend.name} 隐藏 ${a.displayName}`, `Hide ${a.displayName} from ${friend.name}`)
                          : L(`点击向 ${friend.name} 开放 ${a.displayName}`, `Expose ${a.displayName} to ${friend.name}`)
                    }
                    onClick={() => handleToggleCat(a.id)}
                  >
                    <AgentAvatar agent={a} size={20} />
                    <span>{a.displayName}</span>
                    {picked && interactive && (
                      <span className="fd-cat-chip-check" aria-hidden="true">
                        <Check size={9} strokeWidth={3} />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          <div className="fd-bi-foot">
            {!cats.length ? (
              L("开放后对方才可点名你的猫", "Expose cats in My Card so friends can reach them")
            ) : !selected.length ? (
              <span className="fd-bi-warn">
                {L("所选猫已不在开放范围，当前开放 0 只", "Previously selected cats are no longer exposed")}
                <button
                  type="button"
                  className="fd-inline-link"
                  onClick={() => void onSavePrivacy({ exposedCatIds: [] })}
                >
                  {L("恢复沿用全局", "Reset to global")}
                </button>
              </span>
            ) : inherit ? (
              L("自动同步「我的名片」后续新增开放的猫", "Includes future additions to My Card")
            ) : (
              L(`已单独指定 ${selected.length} 只（至少保留 1 只）`, `Custom subset (${selected.length} selected, min 1)`)
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function FriendPolicyAndNoteCard({
  friend,
  saving,
  onSavePrivacy,
}: {
  friend: FriendView;
  saving: boolean;
  onSavePrivacy: (patch: Parameters<typeof api.updateFriend>[1]) => Promise<{ ok: boolean; error?: string }>;
}) {
  const { L } = useI18n();
  const policy = effectiveReplyPolicy(friend.replyPolicy);
  const [draft, setDraft] = useState(friend.shareNote ?? "");
  const [pendingTransition, setPendingTransition] = useState<ReplyPolicyTransition | null>(null);
  const [policyError, setPolicyError] = useState<string | null>(null);

  useEffect(() => setDraft(friend.shareNote ?? ""), [friend.shareNote]);

  const count = countUnicodeRunes(draft);
  const over = count > MAX_SHARE_NOTE_RUNES;

  function commitNote(raw = draft) {
    if (countUnicodeRunes(raw) > MAX_SHARE_NOTE_RUNES) return;
    const shareNote = normalizeShareNoteForSave(raw);
    setDraft(shareNote);
    if (shareNote !== (friend.shareNote ?? "")) void onSavePrivacy({ shareNote });
  }

  async function confirmPendingPolicy() {
    if (!pendingTransition) return;
    setPolicyError(null);
    const res = await onSavePrivacy({ replyPolicy: pendingTransition.toPolicy });
    if (res.ok) setPendingTransition(null);
    else setPolicyError(res.error || L("保存失败，已保留原设置", "Save failed; original setting kept"));
  }

  const quickPresets = [
    {
      label: L("只聊公开接口", "Public APIs only"),
      text: L("只聊公开接口与设计思路，不透露未开源代码", "Discuss public APIs and design only; do not share private code"),
    },
    {
      label: L("不泄本机路径", "No local paths"),
      text: L("不分享本机路径、日志与私有配置信息", "Do not share local file paths, logs, or private config"),
    },
  ];

  return (
    <div className="friends-card">
      <div className="fd-sec-block">
        <div className="fd-sec-title">{L("本机猫代发规则", "Local Cat Relay Policy")}</div>
        <div className="fd-policy-grid" role="radiogroup" aria-label={L("本机猫代发规则", "Local cat relay policy")}>
          {(["ask_before_send", "auto"] as const).map((opt) => {
            const active = policy === opt;
            const isRisk = opt === "auto";
            return (
              <button
                key={opt}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={saving}
                className={`fd-policy-opt${active ? " is-active" : ""}${active && isRisk ? " is-risk" : ""}`}
                onClick={() => {
                  const transition = buildReplyPolicyTransition(friend.name, friend.replyPolicy, opt);
                  if (!transition) return;
                  setPolicyError(null);
                  setPendingTransition(transition);
                }}
              >
                <div className="fd-policy-opt-top">
                  <span>{isRisk ? L("自动放行", "Automatic") : L("发送前问我", "Ask before sending")}</span>
                  <span className="fd-radio-dot" aria-hidden="true" />
                </div>
                <div className="fd-policy-opt-desc">
                  {isRisk
                    ? L("仅管点对点跨机代发（不改变各群聊独立策略）：猫可直接向 TA 加密传出消息与文件", "Direct 1:1 peer relays only (group wake policies stay independent): local cats send without asking")
                    : L("仅管点对点跨机代发（不改变各群聊独立策略）：猫代发前先弹审批；你亲自发不拦", "Direct 1:1 peer relays only (group wake policies stay independent): ask before sending; direct sends never pause")}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      <FriendPolicyConfirmModal
        transition={pendingTransition}
        errorMessage={policyError}
        busy={saving}
        onCancel={() => {
          setPolicyError(null);
          setPendingTransition(null);
        }}
        onConfirm={confirmPendingPolicy}
      />

      <div className="fd-sec-block">
        <div className="fd-note-head">
          <label className="fd-sec-title" htmlFor={`share-note-${friend.deviceId}`}>
            {L("私密分享提醒", "Private Sharing Note")}
          </label>
          <span className="fd-privacy-tag">
            <EyeOff size={12} strokeWidth={1.9} aria-hidden="true" />
            <span>{L("只告诉自家猫", "Local cats only")}</span>
          </span>
        </div>

        <div className={`fd-note-box${over ? " is-over" : ""}`}>
          <textarea
            id={`share-note-${friend.deviceId}`}
            className="fd-note-textarea"
            rows={2}
            value={draft}
            disabled={saving}
            aria-invalid={over}
            placeholder={L("例如：只聊公开接口，不提本地项目代码与私密上下文…", "e.g. Public APIs only; never share local code or private context…")}
            onChange={(e) => setDraft(sanitizeShareNoteInput(e.target.value))}
            onBlur={() => commitNote()}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.blur();
              }
            }}
          />
          <div className="fd-note-foot">
            <span className={over ? "is-over" : undefined}>
              {over ? L("超出字数限制，尚未保存", "Over limit — not saved") : L("离开输入框自动保存", "Auto-saves on blur")}
            </span>
            <span className={`fd-note-count${over ? " is-over" : ""}`}>
              {count} / {MAX_SHARE_NOTE_RUNES}
            </span>
          </div>
        </div>

        {!draft.trim() && (
          <div className="fd-quick-pills">
            <span className="fd-quick-label">{L("常用：", "Quick fill:")}</span>
            {quickPresets.map((preset) => (
              <button
                key={preset.label}
                type="button"
                className="fd-quick-pill"
                disabled={saving}
                onClick={() => commitNote(preset.text)}
              >
                {preset.label}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function FriendDetailPane({
  friend,
  agents,
  globalExposedCatIds,
  remoteMode,
  fallbackRelayUrl,
  publicRelayDisabled,
  probing,
  openingTopic,
  onProbe,
  onOpenTopic,
  onGoToMyProfile,
  onCopyText,
  onSnapshotChange,
  onAfterRemove,
  onFlashNotice,
}: FriendDetailPaneProps) {
  const { L } = useI18n();
  const [connOpen, setConnOpen] = useState(false);
  const [savingPrivacy, setSavingPrivacy] = useState(false);
  const [removeModalOpen, setRemoveModalOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const topAnchorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setConnOpen(false);
    setRemoveModalOpen(false);
    setRemoveError(null);
  }, [friend.deviceId]);

  const handleSavePrivacy = useCallback(
    async (
      patch: Parameters<typeof api.updateFriend>[1],
      okMessage?: string,
    ): Promise<{ ok: boolean; error?: string }> => {
      setSavingPrivacy(true);
      try {
        onSnapshotChange(await api.updateFriend(friend.deviceId, patch));
        onFlashNotice(okMessage ?? L("好友隐私设置已保存", "Privacy settings saved"));
        return { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : L("保存失败", "Save failed");
        onFlashNotice(msg, true);
        return { ok: false, error: msg };
      } finally {
        setSavingPrivacy(false);
      }
    },
    [friend.deviceId, onSnapshotChange, onFlashNotice, L],
  );

  const handleConfirmRemove = useCallback(async () => {
    setRemoving(true);
    setRemoveError(null);
    try {
      const next = await api.removeFriend(friend.deviceId);
      setRemoveModalOpen(false);
      onAfterRemove(next);
      onFlashNotice(
        L(
          `已移除好友「${friend.name}」，其公钥已失效（已有群聊需在群设置中单独退出）`,
          `Removed ${friend.name}; public key revoked (leave existing groups from Group Settings if needed)`,
        ),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : L("移除失败", "Remove failed");
      setRemoveError(msg);
      onFlashNotice(msg, true);
    } finally {
      setRemoving(false);
    }
  }, [friend.deviceId, friend.name, onAfterRemove, onFlashNotice, L]);

  const effectiveRelay = friend.relayUrl || fallbackRelayUrl || "";
  const showRelay = !publicRelayDisabled || Boolean(fallbackRelayUrl);
  const footParts: string[] = [];
  if (friend.lanAddrs.length > 0) footParts.push(L(`内网 ${friend.lanAddrs[0]}`, `LAN ${friend.lanAddrs[0]}`));
  else if (friend.manualLanAddrs.length > 0) footParts.push(L(`手动内网 ${friend.manualLanAddrs[0]}`, `Manual LAN ${friend.manualLanAddrs[0]}`));
  if (showRelay && effectiveRelay) footParts.push(formatRelayHost(effectiveRelay));
  else if (!footParts.length) footParts.push(L("仅内网直连", "LAN Direct Only"));

  return (
    <div ref={topAnchorRef} className="fd-root">
      <FriendDetailHeader
        key={`head-${friend.deviceId}`}
        friend={friend}
        remoteMode={remoteMode}
        fallbackRelayUrl={fallbackRelayUrl}
        publicRelayDisabled={publicRelayDisabled}
        probing={probing}
        openingTopic={openingTopic}
        connOpen={connOpen}
        onConnOpenChange={setConnOpen}
        onProbe={remoteMode ? undefined : onProbe}
        onOpenTopic={onOpenTopic}
        onCopyText={onCopyText}
        onSnapshotChange={onSnapshotChange}
        onFlashNotice={onFlashNotice}
        onRequestRemove={() => {
          setRemoveError(null);
          setRemoveModalOpen(true);
        }}
      />

      <FriendBidirectionalCatsCard
        key={`cats-${friend.deviceId}`}
        friend={friend}
        agents={agents}
        globalExposedCatIds={globalExposedCatIds}
        remoteMode={remoteMode}
        saving={savingPrivacy}
        onSavePrivacy={handleSavePrivacy}
        onCopyText={onCopyText}
        onGoToMyProfile={onGoToMyProfile}
        onFlashNotice={onFlashNotice}
      />

      <FriendPolicyAndNoteCard
        key={`policy-${friend.deviceId}`}
        friend={friend}
        saving={savingPrivacy}
        onSavePrivacy={handleSavePrivacy}
      />

      <div className="friends-card fd-sec-block">
        <div className="mute-toggle-row">
          <div className="mute-toggle-meta">
            <div className="mute-toggle-title">
              <BellOff size={13.5} strokeWidth={1.85} className="muted-ico" aria-hidden="true" />
              <span>{L("消息免打扰", "Mute notifications")}</span>
            </div>
            <div className="mute-toggle-desc">
              {L(
                "静音与 TA 的 1 对 1 对话：不弹窗响铃、不计入全局红数，待审批与 @ 我仍安静可见",
                "Silence 1-on-1 alerts and global badge counts; approvals and @mentions stay quietly visible",
              )}
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={Boolean(friend.muted)}
            aria-label={L("消息免打扰", "Mute notifications")}
            className={`toggle-switch${friend.muted ? " is-on" : ""}`}
            disabled={savingPrivacy}
            onClick={() => {
              const nextMuted = !friend.muted;
              void handleSavePrivacy(
                { muted: nextMuted },
                nextMuted ? L("已开启消息免打扰", "Notifications muted") : L("已恢复消息提醒", "Notifications unmuted"),
              );
            }}
          />
        </div>
      </div>

      {!remoteMode && (
        <>
          <div className="fd-foot-bar">
            <span className="fd-foot-summary friends-mono">{footParts.join(" · ")}</span>
            <button
              type="button"
              className="fd-foot-link"
              onClick={(e) => {
                e.stopPropagation();
                setConnOpen(true);
                topAnchorRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
              }}
            >
              {L("网络配置 ›", "Network ›")}
            </button>
          </div>
          <RemoveFriendConfirmModal
            open={removeModalOpen}
            friendName={friend.name}
            busy={removing}
            errorMessage={removeError}
            onCancel={() => {
              setRemoveError(null);
              setRemoveModalOpen(false);
            }}
            onConfirm={handleConfirmRemove}
          />
        </>
      )}
    </div>
  );
}
