import { ArrowLeft, Check, Copy, QrCode, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Agent, api, FriendsSnapshot } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { useUserProfile } from "../../lib/uiStyle";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatarPicker } from "../../ui/HumanAvatarPicker";
import { parseLanPortDraft, resolveLanPortRollback } from "./friendsUtils";

export interface MyProfilePaneProps {
  agents: Agent[];
  snapshot: FriendsSnapshot | null;
  remoteMode: boolean;
  localExposedAgents: Agent[];
  defaultLocalAgent: Agent | null;
  loadingCard: boolean;
  highlightExposedCats?: boolean;
  returnFriendName?: string | null;
  onReturnToFriend?: () => void;
  onOpenCard: () => void;
  onCopyText: (text: string, okText: string) => void;
  onRefresh: () => void;
  onSaveProfile: (patch: Parameters<typeof api.updateFriendsProfile>[0], successText?: string) => Promise<boolean>;
  onFlashNotice: (text: string, isError?: boolean) => void;
}

function MyProfileCardSection({
  agents, snapshot, localExposedAgents, defaultLocalAgent, highlightExposedCats,
  displayNameDraft, onDisplayNameDraftChange, onCommitDisplayName, onSetDefaultCat, onToggleExposeCat, onSaveProfile,
}: {
  agents: Agent[];
  snapshot: FriendsSnapshot | null;
  localExposedAgents: Agent[];
  defaultLocalAgent: Agent | null;
  highlightExposedCats?: boolean;
  displayNameDraft: string;
  onDisplayNameDraftChange: (v: string) => void;
  onCommitDisplayName: () => void;
  onSetDefaultCat: (id: string) => void;
  onToggleExposeCat: (id: string) => void;
  onSaveProfile: MyProfilePaneProps["onSaveProfile"];
}) {
  const { L } = useI18n();
  const defId = snapshot?.profile.defaultCatId || defaultLocalAgent?.id;
  const acceptRequests = snapshot?.profile.acceptRequests ?? true;
  const exposedRowRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (highlightExposedCats) {
      exposedRowRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [highlightExposedCats]);
  return (
    <div className="friends-card">
      <div className="friends-row-item">
        <div>
          <div className="friends-row-label">{L("对外显示名", "Display Name")}</div>
          <div className="friends-row-sub-text">{L("好友清单和跨机来信中显示的称呼", "Shown in friends' contact list and messages")}</div>
        </div>
        <input className="friends-inline-input" value={displayNameDraft} onChange={(e) => onDisplayNameDraftChange(e.target.value)} onBlur={onCommitDisplayName} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} placeholder={L("例如：小明 · Mac Mini", "e.g. Alex · Mac Mini")} />
      </div>

      <div className={`friends-row-item${highlightExposedCats ? " is-highlight" : ""}`}>
        <div>
          <div className="friends-row-label">{L("允许通过猫咖号加我", "Accept Friend Requests")}</div>
          <div className="friends-row-sub-text">
            {acceptRequests
              ? L("他人输入你的猫咖号可发送申请，需你同意后才会互加", "Others can send requests via your Friend ID; approval required")
              : L("已暂停接收新的好友申请，现有好友不受影响", "New friend requests paused; existing friends unaffected")}
          </div>
        </div>
        <button
          type="button"
          className={`friends-toggle${acceptRequests ? " is-on" : ""}`}
          aria-label={L("开关接收好友申请", "Toggle accept friend requests")}
          onClick={() => void onSaveProfile({ acceptRequests: !acceptRequests })}
        />
      </div>

      <div className="friends-row-item">
        <div>
          <div className="friends-row-label">{L("默认接待猫", "Default Reception Cat")}</div>
          <div className="friends-row-sub-text">{L(`好友未指名时由 ${defaultLocalAgent?.displayName || "—"} 接待`, `Handles unsolicited messages: ${defaultLocalAgent?.displayName || "—"}`)}</div>
        </div>
        <div className="friends-avatar-picker">
          {agents.map((a) => {
            const picked = a.id === defId;
            return (
              <button
                key={a.id}
                type="button"
                className={`friends-avatar-pick ${picked ? "is-picked" : "is-dim"}`}
                title={L(`设为默认接待猫：${a.displayName}`, `Set default: ${a.displayName}`)}
                onClick={() => onSetDefaultCat(a.id)}
              >
                <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
                {picked && <span className="friends-avatar-check is-primary"><Check size={9} strokeWidth={3} /></span>}
              </button>
            );
          })}
        </div>
      </div>

      <div ref={exposedRowRef} className={`friends-row-item${highlightExposedCats ? " is-highlight" : ""}`}>
        <div>
          <div className="friends-row-label">{L("允许好友点名找的猫", "Cats Exposed to Friends")}</div>
          <div className="friends-row-sub-text">{L(`已开放 ${localExposedAgents.length} 只（默认接待猫始终开放）`, `${localExposedAgents.length} exposed (default cat is always exposed)`)}</div>
        </div>
        <div className="friends-avatar-picker">
          {agents.map((a) => {
            const exposed = (snapshot?.profile.exposedCatIds ?? []).includes(a.id);
            const isDef = a.id === defId;
            return (
              <button
                key={a.id}
                type="button"
                className={`friends-avatar-pick ${exposed ? "is-picked" : "is-dim"}`}
                title={isDef
                      ? L(`${a.displayName}（默认接待猫）`, `${a.displayName} (Default)`)
                      : exposed
                        ? L(`${a.displayName}（已开放，点击隐藏）`, `${a.displayName} (Exposed, click to hide)`)
                        : L(`${a.displayName}（未开放，点击勾开）`, `${a.displayName} (Hidden, click to expose)`)
                }
                onClick={() => onToggleExposeCat(a.id)}
              >
                <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
                {exposed && <span className="friends-avatar-check"><Check size={9} strokeWidth={3} /></span>}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function MyTransportCardSection({
  snapshot, lanPortDraft, onLanPortDraftChange, onCommitLanPort, onSaveProfile, onRefresh,
}: {
  snapshot: FriendsSnapshot | null;
  lanPortDraft: string;
  onLanPortDraftChange: (v: string) => void;
  onCommitLanPort: () => void;
  onSaveProfile: MyProfilePaneProps["onSaveProfile"];
  onRefresh: () => void;
}) {
  const { L } = useI18n();
  const acceptRequests = snapshot?.profile.acceptRequests ?? true;
  const isDormant = snapshot?.activated === false;
  return (
    <div className="friends-card">
      <div className="friends-row-item">
        <div>
          <div className="friends-row-label">{L("内网直连独立端口", "Isolated LAN Direct Listener")}</div>
          <div className="friends-row-sub-text">{L("仅收发验签加密好友包，主服务继续仅监听 127.0.0.1", "Accepts signed E2EE friend packets only; main API stays loopback-only")}</div>
        </div>
        <button
          type="button" className={`friends-toggle${snapshot?.profile.lanEnabled ? " is-on" : ""}`}
          aria-label={L("开关内网直连", "Toggle LAN direct")}
          onClick={() => void onSaveProfile({ lanEnabled: !(snapshot?.profile.lanEnabled ?? true) })}
        />
      </div>

      {snapshot?.profile.lanEnabled && (
        <>
          <div className="friends-row-item">
            <div>
              <div className="friends-row-label">{L("直连监听端口", "LAN Port")}</div>
              <div className="friends-row-sub-text">
                {snapshot.lanError ||
                  (isDormant
                    ? L(
                        `按需待机（打开名片、加好友或保存设置时自动启动 · 默认 ${snapshot.profile.lanPort || 18991}）`,
                        `Standby until needed (starts automatically when sharing card or adding friends · port ${snapshot.profile.lanPort || 18991})`,
                      )
                    : L(`当前生效端口：${snapshot.effectiveLanPort || "未启动"}（0 为自动分配）`, `Active port: ${snapshot.effectiveLanPort || "stopped"} (0 = auto)`))}
              </div>
            </div>
            <input className="friends-inline-input is-mono" style={{ width: 96, minWidth: 96 }} inputMode="numeric" value={lanPortDraft} onChange={(e) => onLanPortDraftChange(e.target.value.replace(/[^\d]/g, ""))} onBlur={onCommitLanPort} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
          </div>
          <div className="friends-row-item">
            <div style={{ minWidth: 0 }}>
              <div className="friends-row-label">{L("本机可达内网地址", "Detected LAN Addresses")}</div>
              <div className="friends-row-sub-text friends-mono">
                {(snapshot.detectedLanAddrs || []).length > 0
                  ? snapshot.detectedLanAddrs.join(" · ")
                  : isDormant
                    ? L("激活后自动探测局域网地址", "Detected automatically once activated")
                    : L("未检测到局域网 IPv4 地址", "No private IPv4 detected")}
              </div>
            </div>
            <button type="button" className="btn ghost btn-sm" onClick={onRefresh}>
              <RefreshCw size={13} strokeWidth={1.85} /><span>{L("刷新", "Refresh")}</span>
            </button>
          </div>
        </>
      )}

      <div className="friends-row-item">
        <div style={{ minWidth: 0 }}>
          <div className="friends-row-label">{L("公网盲转中继", "Public Blind Relay")}</div>
          <div className="friends-row-sub-text friends-mono">
            {snapshot?.relayUrl
              ? snapshot.relayUrl
              : snapshot?.publicRelayDisabled
                ? L("当前环境策略已禁用公网中继", "Disabled by host policy")
                : "—"}
          </div>
        </div>
        {snapshot?.publicRelayDisabled && !snapshot?.relayUrl ? (
          <span className="friends-link-pill is-offline">
            <span className="friends-link-pill-dot" />
            {L("已禁用 · 仅内网直连", "Disabled · LAN only")}
          </span>
        ) : (
          <span className={`friends-link-pill ${snapshot?.relayConnected ? "is-relay" : "is-offline"}`}>
            <span className="friends-link-pill-dot" />
            {snapshot?.relayConnected
              ? L("长连在线 · 零落盘", "Connected · Stateless")
              : isDormant
                ? L("待机 · 按需连接", "Standby · On demand")
                : !acceptRequests && (snapshot?.friends.length ?? 0) === 0
                  ? L("已暂停 · 按需连接", "Idle · On demand")
                  : L("重连中", "Reconnecting")}
          </span>
        )}
      </div>
    </div>
  );
}

function MyProfileHero({
  snapshot,
  displayName,
  avatar,
  loadingCard,
  onOpenCard,
  onCopyFriendId,
  onChangeAvatar,
  onAvatarError,
}: Pick<MyProfilePaneProps, "snapshot" | "loadingCard" | "onOpenCard"> & {
  displayName: string;
  avatar: string;
  onCopyFriendId: (friendId: string) => void;
  onChangeAvatar: (nextAvatar: string) => Promise<void>;
  onAvatarError: (message: string) => void;
}) {
  const { L } = useI18n();
  const friendId = snapshot?.friendId || snapshot?.fingerprint || "";
  return (
    <div className="friends-hero">
      <div className="friends-hero-left">
        <div className="friends-hero-avatar-box">
          <HumanAvatarPicker
            name={displayName}
            avatar={avatar}
            size={AVATAR_SIZE.hero}
            onChangeAvatar={onChangeAvatar}
            onError={onAvatarError}
          />
        </div>
        <div style={{ minWidth: 0 }}>
          <div className="friends-hero-title-row">
            <span className="friends-hero-name">{displayName || L("我的猫咖", "My Clowder")}</span>
          </div>
          {friendId ? (
            <button
              type="button"
              className="friends-hero-id-btn"
              title={L("点击复制永久猫咖号", "Click to copy permanent Friend ID")}
              onClick={() => onCopyFriendId(friendId)}
            >
              <span>{friendId}</span>
              <Copy size={11.5} strokeWidth={1.9} />
            </button>
          ) : (
            <div className="friends-hero-id">—</div>
          )}
        </div>
      </div>
      <div className="friends-hero-actions">
        <button type="button" className="btn primary btn-sm" onClick={onOpenCard} disabled={loadingCard}>
          <QrCode size={14} strokeWidth={1.85} /><span>{L("我的名片", "My Card")}</span>
        </button>
      </div>
    </div>
  );
}

export function MyProfilePane({
  agents, snapshot, remoteMode, localExposedAgents, defaultLocalAgent,
  loadingCard, highlightExposedCats, returnFriendName, onReturnToFriend,
  onOpenCard, onCopyText, onRefresh, onSaveProfile, onFlashNotice,
}: MyProfilePaneProps) {
  const { L } = useI18n();
  const { userProfile } = useUserProfile();
  const effectiveName = userProfile.name.trim() || snapshot?.profile.displayName || "";
  const effectiveAvatar = userProfile.avatar || snapshot?.profile.avatar || "";
  const [displayNameDraft, setDisplayNameDraft] = useState(effectiveName);
  const [lanPortDraft, setLanPortDraft] = useState(String(snapshot?.profile.lanPort ?? 18991));

  const syncedDisplayNameRef = useRef<string | null>(effectiveName || null);
  const syncedLanPortRef = useRef<number | null>(snapshot ? (snapshot.profile.lanPort ?? 18991) : null);
  const serverLanPort = snapshot?.profile.lanPort;

  useEffect(() => {
    if (effectiveName && syncedDisplayNameRef.current !== effectiveName) {
      syncedDisplayNameRef.current = effectiveName;
      setDisplayNameDraft(effectiveName);
    }
    if (snapshot) {
      const nextPort = serverLanPort ?? 18991;
      if (syncedLanPortRef.current !== nextPort) { syncedLanPortRef.current = nextPort; setLanPortDraft(String(nextPort)); }
    }
  }, [Boolean(snapshot), effectiveName, serverLanPort]);

  const handleSetDefaultCat = useCallback((agentId: string) => {
    const prevExposed = snapshot?.profile.exposedCatIds ?? [];
    const nextExposed = prevExposed.includes(agentId) ? prevExposed : [agentId, ...prevExposed];
    void onSaveProfile({ defaultCatId: agentId, exposedCatIds: nextExposed });
  }, [snapshot, onSaveProfile]);

  const handleToggleExposeCat = useCallback((agentId: string) => {
    const defId = snapshot?.profile.defaultCatId || defaultLocalAgent?.id;
    if (agentId === defId) {
      onFlashNotice(L("默认接待猫需保持对好友公开", "Default reception cat stays exposed"), true);
      return;
    }
    const prev = snapshot?.profile.exposedCatIds ?? [];
    const exists = prev.includes(agentId);
    const next = exists ? prev.filter((id) => id !== agentId) : [...prev, agentId];
    void onSaveProfile({ exposedCatIds: next });
  }, [snapshot, defaultLocalAgent, onSaveProfile, onFlashNotice, L]);

  const handleCommitDisplayName = useCallback(async () => {
    const trimmed = displayNameDraft.trim();
    if (trimmed && trimmed !== effectiveName) {
      const ok = await onSaveProfile({ displayName: trimmed });
      if (!ok) {
        const fallbackName = syncedDisplayNameRef.current ?? effectiveName;
        setDisplayNameDraft((cur) => (cur.trim() === trimmed ? fallbackName : cur));
      }
    }
  }, [displayNameDraft, effectiveName, onSaveProfile]);

  const handleChangeAvatar = useCallback(async (nextAvatar: string) => {
    const ok = await onSaveProfile({ avatar: nextAvatar }, L("头像已同步更新", "Avatar updated"));
    if (!ok) throw new Error(L("头像保存失败，请重试", "Failed to save avatar"));
  }, [onSaveProfile, L]);

  const handleCommitLanPort = useCallback(async () => {
    const serverPort = syncedLanPortRef.current ?? snapshot?.profile.lanPort ?? 18991;
    const parsed = parseLanPortDraft(lanPortDraft);
    if (parsed === null) {
      setLanPortDraft(String(serverPort));
      onFlashNotice(L("端口范围需在 0–65535 之间", "Port must be between 0 and 65535"), true);
      return;
    }
    if (parsed !== snapshot?.profile.lanPort) {
      const ok = await onSaveProfile({ lanPort: parsed });
      if (!ok) {
        const rollbackPort = syncedLanPortRef.current ?? snapshot?.profile.lanPort ?? 18991;
        setLanPortDraft((cur) => resolveLanPortRollback(cur, parsed, rollbackPort));
      }
    }
  }, [lanPortDraft, snapshot, onSaveProfile, onFlashNotice, L]);

  const handleCopyFriendId = useCallback((friendId: string) => {
    onCopyText(friendId, L("猫咖号已复制，发给朋友即可申请加你", "Friend ID copied"));
    if (snapshot?.activated === false) {
      void onSaveProfile({ activated: true });
    }
  }, [onCopyText, L, snapshot?.activated, onSaveProfile]);

  return (
    <>
      {returnFriendName && onReturnToFriend && (
        <div className="friends-return-bar">
          <span>
            {L(
              `正在为「${returnFriendName}」补充可用接待猫`,
              `Adding exposed cats for "${returnFriendName}"`,
            )}
          </span>
          <button type="button" className="btn btn-sm" onClick={onReturnToFriend}>
            <ArrowLeft size={13} strokeWidth={1.9} />
            <span>{L("返回原好友", "Back to friend")}</span>
          </button>
        </div>
      )}

      {!remoteMode && (
      <MyProfileHero
        snapshot={snapshot}
        displayName={effectiveName}
        avatar={effectiveAvatar}
        loadingCard={loadingCard}
        onOpenCard={onOpenCard}
        onCopyFriendId={handleCopyFriendId}
        onChangeAvatar={handleChangeAvatar}
        onAvatarError={(msg) => onFlashNotice(msg, true)}
      />
      )}

      <div className="friends-sec-label">
        <span>{L("本机对外名片", "Local Card")}</span>
        <span>{L("永久猫咖号 · 头像直选接待猫", "Permanent Friend ID · Click avatars to pick")}</span>
      </div>
      <MyProfileCardSection
        agents={agents} snapshot={snapshot}
        localExposedAgents={localExposedAgents} defaultLocalAgent={defaultLocalAgent}
        highlightExposedCats={highlightExposedCats}
        displayNameDraft={displayNameDraft} onDisplayNameDraftChange={setDisplayNameDraft}
        onCommitDisplayName={() => void handleCommitDisplayName()} onSetDefaultCat={handleSetDefaultCat} onToggleExposeCat={handleToggleExposeCat}
        onSaveProfile={onSaveProfile}
      />

      {!remoteMode && <>
      <div className="friends-sec-label">
        <span>{L("最近可达网络", "Nearest Reachable Transport")}</span>
        <span>
          {snapshot?.publicRelayDisabled && !snapshot?.relayUrl
            ? L("仅内网直连", "LAN Direct Only")
            : L("内网直连优先 · 中继兜底", "LAN Direct First · Relay Fallback")}
        </span>
      </div>
      <MyTransportCardSection
        snapshot={snapshot} lanPortDraft={lanPortDraft} onLanPortDraftChange={setLanPortDraft}
        onCommitLanPort={() => void handleCommitLanPort()} onSaveProfile={onSaveProfile} onRefresh={onRefresh}
      />
      </>}
    </>
  );
}
