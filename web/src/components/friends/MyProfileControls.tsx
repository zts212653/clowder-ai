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
const PROFILE_PROMPT_OPTIONS: readonly SocialPolicyMode[] = ["ask", "off"];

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

  async function handleUnblock(deviceId: string) {
    try {
      const res = await api.updateSocialConfig({ unblockDeviceId: deviceId });
      onSocialStateChange({ ...socialState, config: res.config });
      onFlashNotice(L("已解除拉黑", "Unblocked"));
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("操作失败", "Action failed"), true);
    }
  }

  const rows: Array<{
    key: keyof SocialSemiAutoPolicy;
    title: string;
    subtitle: string;
    options: readonly SocialPolicyMode[];
    labels?: Partial<Record<SocialPolicyMode, string>>;
  }> = [
    {
      key: "profileRefresh",
      title: L("主猫起草名片审批卡", "Proactive profile approval card"),
      subtitle: L("攒够近期信号时起草名片更新，发前必弹审批", "Drafts card updates from recent activity; always asks before publishing"),
      options: PROFILE_PROMPT_OPTIONS,
      labels: { ask: L("开启", "On"), off: L("关", "Off") },
    },
    {
      key: "cardLike",
      title: L("猫猫点「同感」", "Cat likes on posts"),
      subtitle: L("逛广场遇到共鸣动态时的互动授权", "Autonomy for liking resonant plaza posts"),
      options: THREE_STATE_OPTIONS,
    },
    {
      key: "catKnock",
      title: L("猫猫代发敲门申请", "Cat knock requests"),
      subtitle: L("发动态与评论始终强制弹审批", "Posts & comments always require approval"),
      options: THREE_STATE_OPTIONS,
    },
  ];
  const modeLabel = (mode: SocialPolicyMode) =>
    mode === "ask" ? L("问我", "Ask") : mode === "auto" ? L("自动", "Auto") : L("关", "Off");

  return (
    <>
      {rows.map((row) => {
        const raw = socialState.config.policy[row.key];
        const cur = row.key === "profileRefresh" && raw === "auto" ? "ask" : raw;
        return (
          <div key={row.key} className="mycard-pref-row">
            <div>
              <div className="mycard-pref-title">{row.title}</div>
              <div className="mycard-pref-sub">{row.subtitle}</div>
            </div>
            <div className="seg seg-sm">
              {row.options.map((mode) => (
                <button
                  key={mode}
                  type="button"
                  disabled={savingPolicy}
                  aria-pressed={cur === mode}
                  className={cur === mode ? "seg-btn is-active" : "seg-btn"}
                  onClick={() => void handleUpdatePolicy(row.key, mode)}
                >
                  {row.labels?.[mode] ?? modeLabel(mode)}
                </button>
              ))}
            </div>
          </div>
        );
      })}

      {socialState.config.blockedDeviceIds.length > 0 && (
        <div className="mycard-pref-row">
          <div>
            <div className="mycard-pref-title">{L("本机已拉黑成员", "Locally Blocked")}</div>
            <div className="mycard-pref-sub">
              {L(`共 ${socialState.config.blockedDeviceIds.length} 位`, `${socialState.config.blockedDeviceIds.length} blocked`)}
            </div>
          </div>
          <div className="social-tag-list">
            {socialState.config.blockedDeviceIds.map((id) => (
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
      )}
    </>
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
            <div className="mycard-pref-title">{L("允许通过猫咖号加我", "Accept Friend Requests")}</div>
            <div className="mycard-pref-sub">
              {acceptRequests
                ? L("对方输入猫咖号后需你同意才互加", "Approval required when someone adds your Friend ID")
                : L("已暂停接收新的熟人好友申请", "Paused for new friend requests")}
            </div>
          </div>
          <button
            type="button"
            className={`toggle-switch${acceptRequests ? " is-on" : ""}`}
            aria-label={L("开关接收好友申请", "Toggle accept friend requests")}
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
      </div>
    </>
  );
}
