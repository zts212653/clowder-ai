import { Copy, Edit3, EyeOff, QrCode, Sparkles } from "lucide-react";
import { useState } from "react";
import {
  api,
  type CommunityCircle,
  type FriendsSnapshot,
  type SocialStateView,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { dedupeSocialTagsAgainstCircles, getGateModeLabel } from "../../lib/socialPlaza";
import { formatRelativeWorkTime } from "../../lib/workFormat";
import { AVATAR_SIZE } from "../../ui/AgentAvatar";
import { HumanAvatarPicker } from "../../ui/HumanAvatarPicker";

export interface MyIdentityCardProps {
  snapshot: FriendsSnapshot | null;
  remoteMode: boolean;
  plazaAvailable: boolean;
  socialState: SocialStateView | null;
  circles: CommunityCircle[];
  effectiveName: string;
  effectiveAvatar: string;
  displayNameDraft: string;
  loadingCard: boolean;
  onDisplayNameDraftChange: (v: string) => void;
  onCommitDisplayName: () => void;
  onChangeAvatar: (nextAvatar: string) => Promise<void>;
  onAvatarError: (message: string) => void;
  onCopyFriendId: (friendId: string) => void;
  onOpenCard: () => void;
  onOpenEditProfile: () => void;
  onSocialStateChange: (next: SocialStateView) => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
}

function MyPublicCardBody({
  socialState,
  circles,
}: {
  socialState: SocialStateView;
  circles: CommunityCircle[];
}) {
  const { L, resolvedLocale } = useI18n();
  const published = socialState.config.published;
  if (!published) {
    return (
      <p className="mycard-draft-hint">
        {L(
          "尚未向广场公开名片；公开内容与本地私密活记忆完全物理隔离，主猫攒够近期信号也会弹审批卡。",
          "Not published yet. Public fields stay physically isolated from private local memory.",
        )}
      </p>
    );
  }

  const remote = socialState.remoteProfile;
  const draft = socialState.config.draft;
  const shownBio = remote?.bio || draft.bio || "";
  const shownNow = remote?.nowText || draft.nowText || "";
  const shownLooking = remote?.lookingFor || draft.lookingFor || "";
  const shownCircles = (remote?.circles?.length ? remote.circles : draft.circles) ?? [];
  const rawTags = (remote?.tags?.length ? remote.tags : draft.tags) ?? [];
  const dedupedTags = dedupeSocialTagsAgainstCircles(rawTags, circles, shownCircles);
  const updatedAt = remote?.nowUpdatedAt || remote?.updatedAt || socialState.config.publishedAt;
  const circleById = new Map(circles.map((c) => [c.id, c]));

  return (
    <>
      {shownBio && <p className="mycard-bio">{shownBio}</p>}
      {(shownNow || shownLooking) && (
        <div className="mycard-split">
          {shownNow && (
            <div className="mycard-field-row">
              <span className="mycard-field-k">{L("最近在忙", "Now")}</span>
              <span className="mycard-field-v">{shownNow}</span>
            </div>
          )}
          {shownLooking && (
            <div className="mycard-field-row">
              <span className="mycard-field-k">{L("同路人", "Looking for")}</span>
              <span className="mycard-field-v is-muted">{shownLooking}</span>
            </div>
          )}
        </div>
      )}
      {(shownCircles.length > 0 || dedupedTags.length > 0 || updatedAt) && (
        <div className="mycard-meta-foot">
          <div className="social-tag-list">
            {shownCircles.map((cid) => {
              const circle = circleById.get(cid);
              return (
                <span key={cid} className="mycard-circle-pill">
                  <span
                    className="social-circle-dot"
                    style={{ backgroundColor: circle?.color || "var(--blue)" }}
                  />
                  <span>{circle?.name ?? cid}</span>
                </span>
              );
            })}
            {shownCircles.length > 0 && dedupedTags.length > 0 && (
              <span className="mycard-meta-sep" aria-hidden="true" />
            )}
            {dedupedTags.map((tag) => (
              <span key={tag} className="mycard-hash-tag">
                #{tag}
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
      )}
    </>
  );
}

export function MyIdentityCard({
  snapshot,
  remoteMode,
  plazaAvailable,
  socialState,
  circles,
  effectiveName,
  effectiveAvatar,
  displayNameDraft,
  loadingCard,
  onDisplayNameDraftChange,
  onCommitDisplayName,
  onChangeAvatar,
  onAvatarError,
  onCopyFriendId,
  onOpenCard,
  onOpenEditProfile,
  onSocialStateChange,
  onFlashNotice,
}: MyIdentityCardProps) {
  const { L, resolvedLocale } = useI18n();
  const [unpublishing, setUnpublishing] = useState(false);

  const showPlaza = Boolean(plazaAvailable && socialState);
  const published = Boolean(showPlaza && socialState?.config.published);
  const remote = socialState?.remoteProfile;
  const draft = socialState?.config.draft;

  const publicName =
    (published ? remote?.displayName : "") ||
    draft?.displayName.trim() ||
    effectiveName ||
    L("我的猫咖", "My Clowder");
  const titleName = published ? publicName : effectiveName || L("我的猫咖", "My Clowder");
  const shownGate = (published ? remote?.gateMode : undefined) || draft?.gateMode;
  const friendId = snapshot?.friendId || snapshot?.fingerprint || "";

  async function handleUnpublish() {
    if (unpublishing) return;
    setUnpublishing(true);
    try {
      const res = await api.unpublishSocialProfile();
      onSocialStateChange(res.state);
      if (res.localSyncWarning) onFlashNotice(res.localSyncWarning, true);
      else onFlashNotice(L("已从广场隐身下架", "Profile unpublished from plaza"));
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("下架失败", "Unpublish failed"), true);
    } finally {
      setUnpublishing(false);
    }
  }

  return (
    <div className="friends-card mycard-pad">
      <div className={`mycard-head${published ? "" : " is-compact"}`}>
        <div className="mycard-person">
          <HumanAvatarPicker
            name={titleName}
            avatar={effectiveAvatar}
            size={AVATAR_SIZE.hero}
            onChangeAvatar={onChangeAvatar}
            onError={onAvatarError}
          />
          <div className="mycard-person-meta">
            <div className="mycard-name-row">
              <span className="mycard-name">{titleName}</span>
              {showPlaza && (
                <span className={`mycard-status-inline ${published ? "is-green" : "is-amber"}`}>
                  <span className="mycard-status-dot" />
                  {published
                    ? `${L("广场已公开", "Published")} · ${getGateModeLabel(shownGate, resolvedLocale)}`
                    : L("未公开", "Unpublished")}
                </span>
              )}
            </div>

            <div className="mycard-submeta-row">
              {!remoteMode && friendId && (
                <>
                  <button
                    type="button"
                    className="friends-hero-id-btn mycard-id-btn"
                    title={L("点击复制永久猫咖号", "Click to copy permanent Friend ID")}
                    onClick={() => onCopyFriendId(friendId)}
                  >
                    <span>{friendId}</span>
                    <Copy size={11.5} strokeWidth={1.9} />
                  </button>
                  <span className="mycard-meta-sep" aria-hidden="true" />
                </>
              )}
              <label
                className="mycard-inline-alias"
                title={L("点击直接修改好友清单与跨机来信中显示的称呼", "Click to edit your display name shown to friends")}
              >
                <span>{showPlaza ? L("熟人称呼", "Friend name") : L("对外显示名", "Display name")}</span>
                <input
                  value={displayNameDraft}
                  onChange={(e) => onDisplayNameDraftChange(e.target.value)}
                  onBlur={onCommitDisplayName}
                  onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
                  placeholder={L("你的称呼", "Your name")}
                  aria-label={L("对外显示名", "Display Name")}
                />
              </label>
            </div>
          </div>
        </div>

        <div className="mycard-head-actions">
          {!remoteMode && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={onOpenCard}
              disabled={loadingCard}
              title={L("查看我的二维码名片", "Show QR Friend Card")}
            >
              <QrCode size={13.5} strokeWidth={1.85} />
              <span>{L("二维码", "QR Card")}</span>
            </button>
          )}
          {showPlaza && (
            published ? (
              <>
                <button type="button" className="btn btn-sm" onClick={onOpenEditProfile}>
                  <Edit3 size={13} strokeWidth={1.85} />
                  <span>{L("刷新近况", "Edit / Refresh")}</span>
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  disabled={unpublishing}
                  onClick={() => void handleUnpublish()}
                  title={L("从广场隐身下架", "Unpublish from plaza")}
                  aria-label={L("从广场隐身下架", "Unpublish from plaza")}
                >
                  <EyeOff size={14} strokeWidth={1.85} />
                </button>
              </>
            ) : (
              <button type="button" className="btn primary btn-sm" onClick={onOpenEditProfile}>
                <Sparkles size={13} strokeWidth={1.85} />
                <span>{L("发布", "Publish")}</span>
              </button>
            )
          )}
        </div>
      </div>

      {showPlaza && socialState && <MyPublicCardBody socialState={socialState} circles={circles} />}

      {showPlaza && (socialState?.localSyncWarning || socialState?.remoteSyncError) && (
        <div className="social-sync-note">
          {socialState.localSyncWarning ||
            L(
              `暂时无法核对远端公开状态：${socialState.remoteSyncError}`,
              `Could not verify remote status: ${socialState.remoteSyncError}`,
            )}
        </div>
      )}
    </div>
  );
}
