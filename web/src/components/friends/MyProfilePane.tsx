import { ArrowLeft, ChevronDown, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  Agent,
  api,
  CommunityCircle,
  FriendsSnapshot,
  SocialStateView,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { useUserProfile } from "../../lib/uiStyle";
import { parseLanPortDraft, resolveLanPortRollback } from "./friendsUtils";
import { MyControlsCard } from "./MyProfileControls";
import { MyProfileHeader, MyPublicCard } from "./MyProfileIdentity";
import "./MyProfilePane.css";

export interface MyProfilePaneProps {
  agents: Agent[];
  snapshot: FriendsSnapshot | null;
  remoteMode: boolean;
  plazaAvailable: boolean;
  socialState: SocialStateView | null;
  circles: CommunityCircle[];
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
  onSocialStateChange: (next: SocialStateView) => void;
  onOpenEditProfile: () => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
}

function MyNetworkDock({
  snapshot,
  lanPortDraft,
  onLanPortDraftChange,
  onCommitLanPort,
  onSaveProfile,
  onRefresh,
}: {
  snapshot: FriendsSnapshot | null;
  lanPortDraft: string;
  onLanPortDraftChange: (v: string) => void;
  onCommitLanPort: () => void;
  onSaveProfile: MyProfilePaneProps["onSaveProfile"];
  onRefresh: () => void;
}) {
  const { L } = useI18n();
  const [expanded, setExpanded] = useState(Boolean(snapshot?.lanError));

  useEffect(() => {
    if (snapshot?.lanError) setExpanded(true);
  }, [snapshot?.lanError]);

  const acceptRequests = snapshot?.profile.acceptRequests ?? true;
  const isDormant = snapshot?.activated === false;
  const lanOn = Boolean(snapshot?.profile.lanEnabled);
  const lanPortShown = snapshot?.effectiveLanPort || snapshot?.profile.lanPort || 18991;
  const lanAddrCount = (snapshot?.detectedLanAddrs || []).length;
  const isHealthy = Boolean(snapshot?.lanListening || snapshot?.relayConnected);

  const lanSummary = !lanOn
    ? L("内网已关", "LAN off")
    : snapshot?.lanError
      ? L("内网异常", "LAN error")
      : isDormant
        ? L(`内网待机 :${lanPortShown}`, `LAN standby :${lanPortShown}`)
        : L(`内网 :${lanPortShown}`, `LAN :${lanPortShown}`);

  const relaySummary = snapshot?.publicRelayDisabled && !snapshot?.relayUrl
    ? L("仅内网直连", "LAN only")
    : snapshot?.relayConnected
      ? L("中继长连在线", "Relay online")
      : isDormant
        ? L("中继待机", "Relay standby")
        : L("中继重连中", "Relay reconnecting");

  const addrSummary = lanOn && lanAddrCount > 0
    ? L(` · ${lanAddrCount} 个局域网地址`, ` · ${lanAddrCount} LAN addr${lanAddrCount > 1 ? "s" : ""}`)
    : "";

  return (
    <div className="friends-card">
      <button
        type="button"
        className="mycard-dock-bar"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="mycard-dock-left">
          <span className={`mycard-status-inline ${snapshot?.lanError ? "is-amber" : isHealthy ? "is-green" : ""}`}>
            <span className="mycard-status-dot" />
            {L("直连网络", "Network")}
          </span>
          <span className="mycard-dock-summary friends-mono">
            {lanSummary} · {relaySummary}{addrSummary}
          </span>
        </span>
        <span className="mycard-dock-toggle">
          <span>{expanded ? L("收起", "Hide") : L("配置", "Configure")}</span>
          <ChevronDown
            size={14}
            strokeWidth={1.9}
            className={expanded ? "mycard-dock-chev is-open" : "mycard-dock-chev"}
          />
        </span>
      </button>

      {expanded && (
        <div className="mycard-dock-body">
          <div className="friends-row-item">
            <div>
              <div className="friends-row-label">{L("内网直连独立端口", "Isolated LAN Direct Listener")}</div>
              <div className="friends-row-sub-text">
                {L("仅收发验签加密好友包，主服务继续仅监听 127.0.0.1", "Accepts signed E2EE friend packets only; main API stays loopback-only")}
              </div>
            </div>
            <button
              type="button"
              className={`toggle-switch${lanOn ? " is-on" : ""}`}
              aria-label={L("开关内网直连", "Toggle LAN direct")}
              onClick={() => void onSaveProfile({ lanEnabled: !(snapshot?.profile.lanEnabled ?? true) })}
            />
          </div>

          {lanOn && (
            <>
              <div className="friends-row-item">
                <div>
                  <div className="friends-row-label">{L("直连监听端口", "LAN Port")}</div>
                  <div className="friends-row-sub-text">
                    {snapshot?.lanError ||
                      (isDormant
                        ? L(
                            `按需待机（打开名片、加好友或保存设置时自动启动 · 默认 ${snapshot?.profile.lanPort || 18991}）`,
                            `Standby until needed (starts automatically · port ${snapshot?.profile.lanPort || 18991})`,
                          )
                        : L(`当前生效端口：${snapshot?.effectiveLanPort || "未启动"}（0 为自动分配）`, `Active port: ${snapshot?.effectiveLanPort || "stopped"} (0 = auto)`))}
                  </div>
                </div>
                <input
                  className="friends-inline-input is-mono"
                  style={{ width: 96, minWidth: 96 }}
                  inputMode="numeric"
                  value={lanPortDraft}
                  onChange={(e) => onLanPortDraftChange(e.target.value.replace(/[^\d]/g, ""))}
                  onBlur={onCommitLanPort}
                  onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
                />
              </div>

              <div className="friends-row-item">
                <div style={{ minWidth: 0 }}>
                  <div className="friends-row-label">{L("本机可达内网地址", "Detected LAN Addresses")}</div>
                  <div className="friends-row-sub-text friends-mono">
                    {(snapshot?.detectedLanAddrs || []).length > 0
                      ? snapshot!.detectedLanAddrs.join(" · ")
                      : isDormant
                        ? L("激活后自动探测局域网地址", "Detected automatically once activated")
                        : L("未检测到局域网 IPv4 地址", "No private IPv4 detected")}
                  </div>
                </div>
                <button type="button" className="btn ghost btn-sm" onClick={onRefresh}>
                  <RefreshCw size={13} strokeWidth={1.85} />
                  <span>{L("刷新", "Refresh")}</span>
                </button>
              </div>
            </>
          )}

          <div className="friends-row-item">
            <div style={{ minWidth: 0 }}>
              <div className="friends-row-label">
                {snapshot?.publicRelayDisabled && snapshot?.relayUrl
                  ? L("盲转中继", "Blind Relay")
                  : L("公网盲转中继", "Public Blind Relay")}
              </div>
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
      )}
    </div>
  );
}

function MyProfileTabs({
  activeTab,
  exposedCount,
  autoCount,
  onSelectTab,
}: {
  activeTab: "card" | "prefs";
  exposedCount: number;
  autoCount: number;
  onSelectTab: (next: "card" | "prefs") => void;
}) {
  const { L } = useI18n();
  return (
    <div className="social-u-tabs mycard-tabs" role="tablist" aria-label={L("我的名片分区", "My Card sections")}>
      <div className="social-u-tabs-left">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "card"}
          className={`social-u-tab mycard-tab-btn${activeTab === "card" ? " is-active" : ""}`}
          onClick={() => onSelectTab("card")}
        >
          <span>{L("公开名片", "Public Card")}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "prefs"}
          className={`social-u-tab mycard-tab-btn${activeTab === "prefs" ? " is-active" : ""}`}
          onClick={() => onSelectTab("prefs")}
        >
          <span>{L("接待与偏好", "Reception & Prefs")}</span>
          <span className="friends-tag">
            {L(`${exposedCount} 猫`, `${exposedCount} cats`)}
            {autoCount > 0 ? L(` · ${autoCount} 自动`, ` · ${autoCount} auto`) : ""}
          </span>
        </button>
      </div>
    </div>
  );
}

function MyProfileReturnBar({
  friendName,
  onReturn,
}: {
  friendName: string;
  onReturn: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="friends-return-bar">
      <span>
        {L(`正在为「${friendName}」补充可用接待猫`, `Adding exposed cats for "${friendName}"`)}
      </span>
      <button type="button" className="btn btn-sm" onClick={onReturn}>
        <ArrowLeft size={13} strokeWidth={1.9} />
        <span>{L("返回原好友", "Back to friend")}</span>
      </button>
    </div>
  );
}

export function MyProfilePane({
  agents,
  snapshot,
  remoteMode,
  plazaAvailable,
  socialState,
  circles,
  localExposedAgents,
  defaultLocalAgent,
  loadingCard,
  highlightExposedCats,
  returnFriendName,
  onReturnToFriend,
  onOpenCard,
  onCopyText,
  onRefresh,
  onSaveProfile,
  onSocialStateChange,
  onOpenEditProfile,
  onFlashNotice,
}: MyProfilePaneProps) {
  const { L } = useI18n();
  const { userProfile } = useUserProfile();
  const effectiveName = userProfile.name.trim() || snapshot?.profile.displayName || "";
  const effectiveAvatar = userProfile.avatar || snapshot?.profile.avatar || "";
  const showPlaza = Boolean(plazaAvailable && socialState);
  const [activeTab, setActiveTab] = useState<"card" | "prefs">(() => (highlightExposedCats ? "prefs" : "card"));
  const [displayNameDraft, setDisplayNameDraft] = useState(effectiveName);
  const [lanPortDraft, setLanPortDraft] = useState(String(snapshot?.profile.lanPort ?? 18991));

  const syncedDisplayNameRef = useRef<string | null>(effectiveName || null);
  const syncedLanPortRef = useRef<number | null>(snapshot ? (snapshot.profile.lanPort ?? 18991) : null);
  const serverLanPort = snapshot?.profile.lanPort;

  useEffect(() => {
    if (highlightExposedCats) setActiveTab("prefs");
  }, [highlightExposedCats]);

  useEffect(() => {
    if (effectiveName && syncedDisplayNameRef.current !== effectiveName) {
      syncedDisplayNameRef.current = effectiveName;
      setDisplayNameDraft(effectiveName);
    }
    if (snapshot) {
      const nextPort = serverLanPort ?? 18991;
      if (syncedLanPortRef.current !== nextPort) {
        syncedLanPortRef.current = nextPort;
        setLanPortDraft(String(nextPort));
      }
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

  const autoCount = socialState
    ? [socialState.config.policy.cardLike, socialState.config.policy.catKnock].filter((v) => v === "auto").length
    : 0;
  const defId = snapshot?.profile.defaultCatId || defaultLocalAgent?.id;
  const showPrefs = !showPlaza || activeTab === "prefs";

  return (
    <div className="mycard-root">
      {returnFriendName && onReturnToFriend && (
        <MyProfileReturnBar friendName={returnFriendName} onReturn={onReturnToFriend} />
      )}

      <MyProfileHeader
        snapshot={snapshot}
        remoteMode={remoteMode}
        plazaAvailable={plazaAvailable}
        socialState={socialState}
        effectiveName={effectiveName}
        effectiveAvatar={effectiveAvatar}
        displayNameDraft={displayNameDraft}
        loadingCard={loadingCard}
        onDisplayNameDraftChange={setDisplayNameDraft}
        onCommitDisplayName={() => void handleCommitDisplayName()}
        onChangeAvatar={handleChangeAvatar}
        onAvatarError={(msg) => onFlashNotice(msg, true)}
        onCopyFriendId={handleCopyFriendId}
        onOpenCard={onOpenCard}
        onOpenEditProfile={onOpenEditProfile}
        onSocialStateChange={onSocialStateChange}
        onFlashNotice={onFlashNotice}
      />

      {showPlaza && socialState && (
        <MyProfileTabs
          activeTab={activeTab}
          exposedCount={localExposedAgents.length}
          autoCount={autoCount}
          onSelectTab={setActiveTab}
        />
      )}

      {showPlaza && socialState && activeTab === "card" && (
        <MyPublicCard
          socialState={socialState}
          circles={circles}
          localExposedAgents={localExposedAgents}
          defaultCatId={defId}
          onOpenEditProfile={onOpenEditProfile}
          onManagePrefs={() => setActiveTab("prefs")}
        />
      )}

      {showPrefs && (
        <>
          <MyControlsCard
            agents={agents}
            snapshot={snapshot}
            plazaAvailable={plazaAvailable}
            socialState={socialState}
            localExposedAgents={localExposedAgents}
            defaultLocalAgent={defaultLocalAgent}
            highlightExposedCats={highlightExposedCats}
            onSetDefaultCat={handleSetDefaultCat}
            onToggleExposeCat={handleToggleExposeCat}
            onSaveProfile={onSaveProfile}
            onSocialStateChange={onSocialStateChange}
            onFlashNotice={onFlashNotice}
          />

          {!remoteMode && (
            <MyNetworkDock
              snapshot={snapshot}
              lanPortDraft={lanPortDraft}
              onLanPortDraftChange={setLanPortDraft}
              onCommitLanPort={() => void handleCommitLanPort()}
              onSaveProfile={onSaveProfile}
              onRefresh={onRefresh}
            />
          )}
        </>
      )}
    </div>
  );
}
