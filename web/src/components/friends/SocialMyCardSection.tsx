import { Edit3, EyeOff, Shield, Sparkles } from "lucide-react";
import { useState } from "react";
import {
  api,
  type CommunityCircle,
  type SocialPolicyMode,
  type SocialSemiAutoPolicy,
  type SocialStateView,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { getGateModeLabel } from "../../lib/socialPlaza";
import { useUserProfile } from "../../lib/uiStyle";
import { formatRelativeWorkTime } from "../../lib/workFormat";
import { HumanAvatar } from "../../ui/HumanAvatar";

export interface SocialMyCardSectionProps {
  socialState: SocialStateView;
  circles: CommunityCircle[];
  fallbackDisplayName: string;
  fallbackAvatar: string;
  onSocialStateChange: (next: SocialStateView) => void;
  onOpenEditProfile: () => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
}

const POLICY_OPTIONS: readonly SocialPolicyMode[] = ["ask", "auto", "off"];

function SocialPublicCardPreview({
  socialState,
  circles,
  fallbackDisplayName,
  fallbackAvatar,
}: {
  socialState: SocialStateView;
  circles: CommunityCircle[];
  fallbackDisplayName: string;
  fallbackAvatar: string;
}) {
  const { L, resolvedLocale } = useI18n();
  const { userProfile } = useUserProfile();
  const published = socialState.config.published;
  const remote = socialState.remoteProfile;
  const draft = socialState.config.draft;

  const shownName =
    (published ? remote?.displayName : "") ||
    draft.displayName.trim() ||
    userProfile.name.trim() ||
    fallbackDisplayName ||
    L("未命名", "Unnamed");
  const shownBio = (published ? remote?.bio : "") || draft.bio;
  const shownNow = (published ? remote?.nowText : "") || draft.nowText;
  const shownLooking = (published ? remote?.lookingFor : "") || draft.lookingFor;
  const shownTags = (published && remote?.tags?.length ? remote.tags : draft.tags) ?? [];
  const shownCircles = (published && remote?.circles?.length ? remote.circles : draft.circles) ?? [];
  const shownGate = (published ? remote?.gateMode : undefined) || draft.gateMode;
  const updatedAt = (published ? remote?.nowUpdatedAt || remote?.updatedAt : "") || socialState.config.publishedAt;
  const circleNameById = new Map(circles.map((c) => [c.id, c.name]));

  return (
    <div className="social-card">
      <div className="social-card-head">
        <div className="social-author-static">
          <HumanAvatar name={shownName} avatar={userProfile.avatar || fallbackAvatar} size={38} />
          <div className="social-author-meta">
            <div className="social-author-name">{shownName}</div>
            <div className="social-author-time">
              {shownBio || L("暂未填写一句话定位", "No one-line bio yet")}
            </div>
          </div>
        </div>
        <span className="social-tag">{getGateModeLabel(shownGate, resolvedLocale)}</span>
      </div>

      {shownNow ? (
        <div className="social-now-box">{shownNow}</div>
      ) : (
        <div className="social-now-box is-empty">
          {L(
            "主猫攒够近期工作信号后会自动弹脱敏名片审批卡，你也可以现在直接填写并发布。",
            "Your main cat will proactively propose a redacted card, or you can edit & publish right now.",
          )}
        </div>
      )}

      {shownLooking && (
        <div className="social-looking-line">
          {L("寻找同路人：", "Looking for: ")}
          {shownLooking}
        </div>
      )}

      <div className="social-card-meta-bar">
        <div className="social-tag-list">
          {shownCircles.map((cid) => (
            <span key={cid} className="social-tag is-blue">
              {circleNameById.get(cid) ?? cid}
            </span>
          ))}
          {shownTags.map((tag) => (
            <span key={tag} className="social-tag">
              {tag}
            </span>
          ))}
        </div>
        {updatedAt && (
          <span className="social-author-time">
            {L("更新于 ", "Updated ")}
            {formatRelativeWorkTime(updatedAt, resolvedLocale)}
          </span>
        )}
      </div>
    </div>
  );
}

function SocialPolicyCard({
  policy,
  saving,
  onUpdatePolicy,
}: {
  policy: SocialSemiAutoPolicy;
  saving: boolean;
  onUpdatePolicy: (key: keyof SocialSemiAutoPolicy, mode: SocialPolicyMode) => void;
}) {
  const { L } = useI18n();
  const rows: Array<{ key: keyof SocialSemiAutoPolicy; title: string; desc: string }> = [
    {
      key: "scout",
      title: L("定期逛圈子", "Browse circles periodically"),
      desc: L("结合近期工作静默筛出高匹配动态与同好", "Silently filter relevant posts & peers based on recent work"),
    },
    {
      key: "profileRefresh",
      title: L("焦点变化刷新名片", "Refresh card when focus shifts"),
      desc: L("「问我」会主动弹审批卡，绝不暗中上传本地记忆", "\"Ask\" drops an approval card; local memory never leaks"),
    },
    {
      key: "cardLike",
      title: L("自动点「同感」", "Auto-like resonant posts"),
      desc: L("允许猫猫对高共鸣卡片做轻量互动", "Allow cats to send lightweight likes on resonant posts"),
    },
    {
      key: "catKnock",
      title: L("代发敲门申请", "Send knock requests on your behalf"),
      desc: L("默认发前问我，确认后再走 E2EE 敲门", "Asks by default before sending an E2EE knock"),
    },
  ];
  const policyModeLabel = (mode: SocialPolicyMode) =>
    mode === "ask" ? L("问我", "Ask") : mode === "auto" ? L("自动", "Auto") : L("关", "Off");

  return (
    <div className="friends-card">
      {rows.map((row) => {
        const cur = policy[row.key];
        return (
          <div key={row.key} className="friends-row-item">
            <div>
              <div className="friends-row-label">{row.title}</div>
              <div className="friends-row-sub-text">{row.desc}</div>
            </div>
            <div className="seg seg-sm">
              {POLICY_OPTIONS.map((mode) => (
                <button
                  key={mode}
                  type="button"
                  disabled={saving}
                  aria-pressed={cur === mode}
                  className={cur === mode ? "seg-btn is-active" : "seg-btn"}
                  onClick={() => onUpdatePolicy(row.key, mode)}
                >
                  {policyModeLabel(mode)}
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function SocialMyCardSection({
  socialState,
  circles,
  fallbackDisplayName,
  fallbackAvatar,
  onSocialStateChange,
  onOpenEditProfile,
  onFlashNotice,
}: SocialMyCardSectionProps) {
  const { L } = useI18n();
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [unpublishing, setUnpublishing] = useState(false);
  const published = socialState.config.published;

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

  async function handleUnpublish() {
    if (unpublishing) return;
    setUnpublishing(true);
    try {
      const res = await api.unpublishSocialProfile();
      onSocialStateChange(res.state);
      onFlashNotice(L("已从广场隐身下架", "Profile unpublished from plaza"));
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("下架失败", "Unpublish failed"), true);
    } finally {
      setUnpublishing(false);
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

  return (
    <div className="social-my-section">
      <div className="social-page-head">
        <div>
          <div className="social-page-title-row">
            <h2 className="social-page-title">{L("我的名片", "My Public Card")}</h2>
            <span className={`social-tag ${published ? "is-green" : "is-amber"}`}>
              {published ? L("广场已公开", "Published") : L("未公开", "Unpublished")}
            </span>
          </div>
          <p className="social-page-desc">
            {L(
              "公开名片与本地私密活记忆物理隔离，仅展示你显式发布的内容。",
              "Physically isolated from private local memory; only published fields leave this device.",
            )}
          </p>
        </div>
        <div className="social-page-actions">
          {published ? (
            <>
              <button type="button" className="btn btn-sm" onClick={onOpenEditProfile}>
                <Edit3 size={13} strokeWidth={1.85} />
                <span>{L("刷新近况", "Edit / Refresh")}</span>
              </button>
              <button
                type="button"
                className="btn ghost btn-sm"
                disabled={unpublishing}
                onClick={() => void handleUnpublish()}
              >
                <EyeOff size={13} strokeWidth={1.85} />
                <span>{L("隐身下架", "Unpublish")}</span>
              </button>
            </>
          ) : (
            <button type="button" className="btn primary btn-sm" onClick={onOpenEditProfile}>
              <Sparkles size={13} strokeWidth={1.85} />
              <span>{L("编辑并发布", "Edit & Publish")}</span>
            </button>
          )}
        </div>
      </div>

      <SocialPublicCardPreview
        socialState={socialState}
        circles={circles}
        fallbackDisplayName={fallbackDisplayName}
        fallbackAvatar={fallbackAvatar}
      />

      <div className="friends-sec-label">
        <span>{L("猫猫半自动社交授权", "Cat Semi-Auto Policy")}</span>
        <span className="social-sec-shield">
          <Shield size={11.5} strokeWidth={1.9} />
          <span>{L("本地活记忆永不自动上传", "Local memory never auto-uploads")}</span>
        </span>
      </div>

      <SocialPolicyCard
        policy={socialState.config.policy}
        saving={savingPolicy}
        onUpdatePolicy={(k, m) => void handleUpdatePolicy(k, m)}
      />

      {socialState.config.blockedDeviceIds.length > 0 && (
        <div className="friends-card">
          <div className="friends-row-item">
            <div>
              <div className="friends-row-label">{L("本机已拉黑成员", "Locally Blocked")}</div>
              <div className="friends-row-sub-text">
                {L(
                  `已屏蔽 ${socialState.config.blockedDeviceIds.length} 个设备在广场的动态与名片`,
                  `Hiding ${socialState.config.blockedDeviceIds.length} blocked devices in the plaza`,
                )}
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
        </div>
      )}
    </div>
  );
}
