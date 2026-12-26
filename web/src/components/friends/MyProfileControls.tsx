import { Check, Shield } from "lucide-react";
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
    options: readonly SocialPolicyMode[];
    labels?: Partial<Record<SocialPolicyMode, string>>;
  }> = [
    {
      key: "profileRefresh",
      title: L("主猫起草名片审批卡", "Proactive profile approval card"),
      options: PROFILE_PROMPT_OPTIONS,
      labels: { ask: L("开启", "On"), off: L("关", "Off") },
    },
    {
      key: "cardLike",
      title: L("猫猫点「同感」", "Cat likes on posts"),
      options: THREE_STATE_OPTIONS,
    },
    {
      key: "catKnock",
      title: L("猫猫代发敲门申请", "Cat knock requests"),
      options: THREE_STATE_OPTIONS,
    },
  ];
  const modeLabel = (mode: SocialPolicyMode) =>
    mode === "ask" ? L("问我", "Ask") : mode === "auto" ? L("自动", "Auto") : L("关", "Off");

  return (
    <>
      <div className="mycard-subhead">
        <span>{L("广场半自动社交授权", "Plaza Semi-Auto Policy")}</span>
        <span className="social-sec-shield">
          <Shield size={11.5} strokeWidth={1.9} />
          <span>{L("发动态与评论恒弹审批", "Posts & comments always ask")}</span>
        </span>
      </div>

      {rows.map((row) => {
        const raw = socialState.config.policy[row.key];
        const cur = row.key === "profileRefresh" && raw === "auto" ? "ask" : raw;
        return (
          <div key={row.key} className="mycard-compact-row">
            <span className="mycard-row-title">{row.title}</span>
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
        <div className="mycard-compact-row">
          <div className="mycard-row-title">
            <span>{L("本机已拉黑成员", "Locally Blocked")}</span>
            <span className="mycard-row-hint">
              {L(`${socialState.config.blockedDeviceIds.length} 个`, `${socialState.config.blockedDeviceIds.length}`)}
            </span>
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
  const exposedRowRef = useRef<HTMLDivElement | null>(null);
  const defId = snapshot?.profile.defaultCatId || defaultLocalAgent?.id;
  const acceptRequests = snapshot?.profile.acceptRequests ?? true;

  useEffect(() => {
    if (highlightExposedCats) {
      exposedRowRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [highlightExposedCats]);

  return (
    <div className="friends-card">
      <div className="mycard-subhead is-first">
        <span>{L("熟人接待", "Friend Reception")}</span>
        <span>{L("点击头像切换默认与开放猫", "Click avatars to pick default & exposed cats")}</span>
      </div>

      <div className={`mycard-compact-row${highlightExposedCats ? " is-highlight" : ""}`}>
        <div className="mycard-row-title">
          <span>{L("允许通过猫咖号加我", "Accept Friend Requests")}</span>
          <span className="mycard-row-hint">
            {acceptRequests ? L("需你同意后互加", "Approval required") : L("已暂停新申请", "Paused")}
          </span>
        </div>
        <button
          type="button"
          className={`toggle-switch${acceptRequests ? " is-on" : ""}`}
          aria-label={L("开关接收好友申请", "Toggle accept friend requests")}
          onClick={() => void onSaveProfile({ acceptRequests: !acceptRequests })}
        />
      </div>

      <div className="mycard-compact-row">
        <div className="mycard-row-title">
          <span>{L("默认接待猫", "Default Reception Cat")}</span>
          <span className="mycard-row-hint">{defaultLocalAgent?.displayName || "—"}</span>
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

      <div ref={exposedRowRef} className={`mycard-compact-row${highlightExposedCats ? " is-highlight" : ""}`}>
        <div className="mycard-row-title">
          <span>{L("好友可点名的猫", "Cats Exposed to Friends")}</span>
          <span className="mycard-row-hint">
            {L(`已开 ${localExposedAgents.length} 只`, `${localExposedAgents.length} exposed`)}
          </span>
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
                title={
                  isDef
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

      {plazaAvailable && socialState && (
        <MySocialPolicyRows
          socialState={socialState}
          onSocialStateChange={onSocialStateChange}
          onFlashNotice={onFlashNotice}
        />
      )}
    </div>
  );
}
