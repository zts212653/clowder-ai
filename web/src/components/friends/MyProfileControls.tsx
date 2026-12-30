import { Check } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  api,
  type Agent,
  type FriendsSnapshot,
  type SocialPolicyMode,
  type SocialSemiAutoPolicy,
  type SocialStateView,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";

export interface MyControlsCardProps {
  agents: Agent[];
  snapshot: FriendsSnapshot | null;
  plazaAvailable: boolean;
  socialState: SocialStateView | null;
  localExposedAgents: Agent[];
  defaultLocalAgent: Agent | null;
  highlightExposedCats?: boolean;
  onSetDefaultCat: (id: string) => void;
  onToggleExposeCat: (id: string) => void;
  onSaveProfile: (patch: Parameters<typeof api.updateFriendsProfile>[0], successText?: string) => Promise<boolean>;
  onSocialStateChange: (next: SocialStateView) => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
}

const THREE_STATE_OPTIONS: readonly SocialPolicyMode[] = ["ask", "auto", "off"];

function MySocialPolicyRows({
  socialState,
  onSocialStateChange,
  onFlashNotice,
}: {
  socialState: SocialStateView;
  onSocialStateChange: (next: SocialStateView) => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
}) {
  const { L } = useI18n();
  const [savingPolicy, setSavingPolicy] = useState(false);

  async function handleUpdatePolicy(key: keyof SocialSemiAutoPolicy, mode: SocialPolicyMode) {
    if (socialState.config.policy[key] === mode || savingPolicy) return;
    setSavingPolicy(true);
    try {
      const nextPolicy: SocialSemiAutoPolicy = { ...socialState.config.policy, [key]: mode };
      const res = await api.updateSocialConfig({ policy: nextPolicy });
      onSocialStateChange({ ...socialState, config: res.config });
      onFlashNotice(L("半自动授权已保存", "Autonomy policy saved"));
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("保存失败", "Save failed"), true);
    } finally {
      setSavingPolicy(false);
    }
  }

  const draftEnabled = socialState.config.policy.profileRefresh !== "off";
  const rows: Array<{
    key: keyof SocialSemiAutoPolicy;
    title: string;
    subtitle: string;
  }> = [
    {
      key: "cardLike",
      title: L("广场同感", "Plaza likes"),
      subtitle: L("猫猫逛广场遇到共鸣动态时", "When your cats spot resonant posts in the plaza"),
    },
    {
      key: "catKnock",
      title: L("广场敲门", "Plaza knocks"),
      subtitle: L("猫猫代发敲门招呼；发动态与评论始终需审批", "Cat-sent knocks; posts and comments always ask"),
    },
  ];
  const modeLabel = (mode: SocialPolicyMode) =>
    mode === "ask" ? L("问我", "Ask") : mode === "auto" ? L("自动", "Auto") : L("关", "Off");

  return (
    <>
      <div className="mycard-pref-row">
        <div>
          <div className="mycard-pref-title">{L("名片起草", "Card drafts")}</div>
          <div className="mycard-pref-sub">
            {L("主猫按近期动态起草更新，发布前必经审批", "Companion drafts updates from recent activity; always asks before publishing")}
          </div>
        </div>
        <button
          type="button"
          className={`toggle-switch${draftEnabled ? " is-on" : ""}`}
          disabled={savingPolicy}
          aria-pressed={draftEnabled}
          aria-label={L("开关名片自动起草", "Toggle automatic card drafts")}
          onClick={() => void handleUpdatePolicy("profileRefresh", draftEnabled ? "off" : "ask")}
        />
      </div>

      {rows.map((row) => {
        const cur = socialState.config.policy[row.key];
        return (
          <div key={row.key} className="mycard-pref-row">
            <div>
              <div className="mycard-pref-title">{row.title}</div>
              <div className="mycard-pref-sub">{row.subtitle}</div>
            </div>
            <div className="seg seg-sm">
              {THREE_STATE_OPTIONS.map((mode) => (
                <button
                  key={mode}
                  type="button"
                  disabled={savingPolicy}
                  aria-pressed={cur === mode}
                  className={cur === mode ? "seg-btn is-active" : "seg-btn"}
                  onClick={() => void handleUpdatePolicy(row.key, mode)}
                >
                  {modeLabel(mode)}
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </>
  );
}

function MyBlockedDevicesRow({
  blockedIds,
  socialState,
  onSocialStateChange,
  onFlashNotice,
}: {
  blockedIds: string[];
  socialState: SocialStateView | null;
  onSocialStateChange: (next: SocialStateView) => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
}) {
  const { L } = useI18n();
  const [hidden, setHidden] = useState<string[]>([]);
  const visible = blockedIds.filter((id) => !hidden.includes(id));
  if (visible.length === 0) return null;

  async function handleUnblock(deviceId: string) {
    try {
      await api.unblockFriend(deviceId);
      setHidden((prev) => [...prev, deviceId]);
      if (socialState) {
        onSocialStateChange({
          ...socialState,
          config: {
            ...socialState.config,
            blockedDeviceIds: socialState.config.blockedDeviceIds.filter((x) => x.toLowerCase() !== deviceId.toLowerCase()),
          },
        });
      }
      onFlashNotice(L("已解除拉黑", "Unblocked"));
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("操作失败", "Action failed"), true);
    }
  }

  return (
    <div className="mycard-pref-row">
      <div>
        <div className="mycard-pref-title">{L("本机已拉黑成员", "Locally Blocked")}</div>
        <div className="mycard-pref-sub">
          {L(`共 ${visible.length} 位（同步拦截敲门与来信）`, `${visible.length} blocked (knocks & messages dropped)`)}
        </div>
      </div>
      <div className="social-tag-list">
        {visible.map((id) => (
          <button
            key={id}
            type="button"
            className="btn ghost btn-sm"
            onClick={() => void handleUnblock(id)}
            title={L("点击解除拉黑", "Click to unblock")}
          >
            {id.slice(0, 8)} · {L("解除", "Unblock")}
          </button>
        ))}
      </div>
    </div>
  );
}

export function MyControlsCard({
  agents,
  snapshot,
  plazaAvailable,
  socialState,
  localExposedAgents,
  defaultLocalAgent,
  highlightExposedCats,
  onSetDefaultCat,
  onToggleExposeCat,
  onSaveProfile,
  onSocialStateChange,
  onFlashNotice,
}: MyControlsCardProps) {
  const { L } = useI18n();
  const exposedCardRef = useRef<HTMLDivElement | null>(null);
  const defId = snapshot?.profile.defaultCatId || defaultLocalAgent?.id;
  const exposedSet = new Set(snapshot?.profile.exposedCatIds ?? []);
  const acceptRequests = snapshot?.profile.acceptRequests ?? true;

  useEffect(() => {
    if (highlightExposedCats) {
      exposedCardRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [highlightExposedCats]);

  return (
    <>
      <div ref={exposedCardRef} className="friends-card">
        <div className={`mycard-cat-card-head${highlightExposedCats ? " is-highlight" : ""}`}>
          <div>
            <strong>{L("对外接待猫", "Exposed Reception Cats")}</strong>
            <span> · {L("勾选对外开放，默认猫恒开放", "Select exposed cats; default stays open")}</span>
          </div>
          <span>
            {L(`已开 ${localExposedAgents.length} / ${agents.length}`, `${localExposedAgents.length} / ${agents.length}`)}
          </span>
        </div>

        <div className="mycard-cat-grid">
          {agents.map((a) => {
            const exposed = exposedSet.has(a.id);
            const isDef = a.id === defId;
            const roleText = a.profile?.summary?.trim() || a.adapter;
            return (
              <div key={a.id} className={`mycard-cat-tile${exposed ? " is-on" : ""}`}>
                <button
                  type="button"
                  className="mycard-cat-tile-btn"
                  aria-pressed={exposed}
                  onClick={() => onToggleExposeCat(a.id)}
                >
                  <span className={`mycard-cat-chk${exposed ? " is-on" : ""}`} aria-hidden="true">
                    {exposed && <Check size={10} strokeWidth={3} />}
                  </span>
                  <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
                  <div className="mycard-cat-meta">
                    <div className="mycard-cat-name">
                      <span>{a.displayName}</span>
                      {isDef && <span className="friends-tag">{L("默认", "Default")}</span>}
                    </div>
                    <div className="mycard-cat-role" title={roleText}>{roleText}</div>
                  </div>
                </button>
                {exposed && !isDef && (
                  <button
                    type="button"
                    className="mycard-default-btn"
                    title={L(`将「${a.displayName}」设为默认接待猫`, `Set ${a.displayName} as default`)}
                    onClick={() => onSetDefaultCat(a.id)}
                  >
                    {L("设默认", "Set default")}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <div className="friends-card">
        <div className="mycard-pref-row">
          <div>
            <div className="mycard-pref-title">{L("好友申请", "Friend requests")}</div>
            <div className="mycard-pref-sub">
              {acceptRequests
                ? L("允许通过猫咖号加我，需你同意", "Allow friend requests via Friend ID (approval required)")
                : L("已暂停接收新的好友申请", "Paused for new friend requests")}
            </div>
          </div>
          <button
            type="button"
            className={`toggle-switch${acceptRequests ? " is-on" : ""}`}
            aria-pressed={acceptRequests}
            aria-label={L("开关好友申请", "Toggle friend requests")}
            onClick={() => void onSaveProfile({ acceptRequests: !acceptRequests })}
          />
        </div>

        {plazaAvailable && socialState && (
          <MySocialPolicyRows
            socialState={socialState}
            onSocialStateChange={onSocialStateChange}
            onFlashNotice={onFlashNotice}
          />
        )}
        <MyBlockedDevicesRow
          blockedIds={Array.from(
            new Set([
              ...(socialState?.config.blockedDeviceIds ?? []),
              ...(snapshot?.blockedDeviceIds ?? []),
            ]),
          )}
          socialState={socialState}
          onSocialStateChange={onSocialStateChange}
          onFlashNotice={onFlashNotice}
        />
      </div>
    </>
  );
}
