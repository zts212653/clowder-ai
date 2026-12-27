import { Check, ChevronDown, Copy, Edit3, EyeOff, Pencil, QrCode, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  api,
  type Agent,
  type CommunityCircle,
  type FriendsSnapshot,
  type SocialGateMode,
  type SocialStateView,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { dedupeSocialTagsAgainstCircles, getGateModeLabel } from "../../lib/socialPlaza";
import { formatRelativeWorkTime } from "../../lib/workFormat";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatarPicker } from "../../ui/HumanAvatarPicker";

export interface MyProfileHeaderProps {
  snapshot: FriendsSnapshot | null;
  remoteMode: boolean;
  plazaAvailable: boolean;
  socialState: SocialStateView | null;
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

function MyVisibilityMenu({
  socialState,
  titleName,
  effectiveAvatar,
  published,
  shownGate,
  onOpenEditProfile,
  onSocialStateChange,
  onFlashNotice,
}: {
  socialState: SocialStateView;
  titleName: string;
  effectiveAvatar: string;
  published: boolean;
  shownGate?: SocialGateMode;
  onOpenEditProfile: () => void;
  onSocialStateChange: (next: SocialStateView) => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  async function handleGateChange(nextGate: SocialGateMode) {
    if (busy) return;
    if (published && shownGate === nextGate) {
      setOpen(false);
      return;
    }
    const remote = socialState.remoteProfile;
    const draft = socialState.config.draft;
    const displayName = (published ? remote?.displayName : "") || draft.displayName.trim() || titleName;
    const circles = (remote?.circles?.length ? remote.circles : draft.circles) ?? [];
    if (!published && circles.length === 0) {
      setOpen(false);
      onOpenEditProfile();
      return;
    }
    setBusy(true);
    try {
      const res = await api.publishSocialProfile({
        displayName,
        avatar: effectiveAvatar || (published ? remote?.avatar : "") || draft.avatar || "",
        bio: (published ? remote?.bio : "") || draft.bio || "",
        nowText: (published ? remote?.nowText : "") || draft.nowText || "",
        lookingFor: (published ? remote?.lookingFor : "") || draft.lookingFor || "",
        tags: (remote?.tags?.length ? remote.tags : draft.tags) ?? [],
        circles,
        gateMode: nextGate,
      });
      onSocialStateChange(res.state);
      setOpen(false);
      onFlashNotice(
        nextGate === "closed"
          ? L("已切换为「仅展示名片」", "Switched to display-only")
          : L("已切换为「开放敲门」", "Switched to open knocks"),
      );
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("切换失败", "Update failed"), true);
    } finally {
      setBusy(false);
    }
  }

  async function handleUnpublish() {
    if (busy) return;
    setBusy(true);
    try {
      const res = await api.unpublishSocialProfile();
      onSocialStateChange(res.state);
      setOpen(false);
      if (res.localSyncWarning) onFlashNotice(res.localSyncWarning, true);
      else onFlashNotice(L("已从广场隐身下架", "Profile unpublished from plaza"));
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("下架失败", "Unpublish failed"), true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mycard-status-anchor" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        className={`mycard-status-pill ${published ? "is-green" : "is-amber"}`}
        aria-expanded={open}
        disabled={busy}
        title={L("调整广场公开与敲门状态", "Adjust plaza visibility and knock gate")}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="mycard-status-dot" />
        <span>
          {published
            ? `${L("已公开", "Published")} · ${getGateModeLabel(shownGate, resolvedLocale)}`
            : L("尚未公开", "Unpublished")}
        </span>
        <ChevronDown size={12} strokeWidth={2.1} aria-hidden="true" />
      </button>
      {open && (
        <div className="mycard-pop" role="menu">
          <div className="mycard-pop-cap">{L("广场可见性", "Plaza visibility")}</div>
          {published ? (
            <>
              <button
                type="button"
                role="menuitem"
                className="mycard-pop-item"
                disabled={busy}
                onClick={() => void handleGateChange("open")}
              >
                <span>{L("公开名片 · 开放敲门", "Published · Open knocks")}</span>
                {shownGate !== "closed" && (
                  <span className="mycard-pop-check" aria-hidden="true"><Check size={13} strokeWidth={2.5} /></span>
                )}
              </button>
              <button
                type="button"
                role="menuitem"
                className="mycard-pop-item"
                disabled={busy}
                onClick={() => void handleGateChange("closed")}
              >
                <span>{L("公开名片 · 仅展示不接敲门", "Published · Display only")}</span>
                {shownGate === "closed" && (
                  <span className="mycard-pop-check" aria-hidden="true"><Check size={13} strokeWidth={2.5} /></span>
                )}
              </button>
              <div className="mycard-pop-div" />
              <button
                type="button"
                role="menuitem"
                className="mycard-pop-item is-danger"
                disabled={busy}
                onClick={() => void handleUnpublish()}
              >
                <span>{L("从广场隐身下架", "Unpublish from plaza")}</span>
                <EyeOff size={13} strokeWidth={1.9} aria-hidden="true" />
              </button>
            </>
          ) : (
            <button
              type="button"
              role="menuitem"
              className="mycard-pop-item is-accent"
              onClick={() => {
                setOpen(false);
                onOpenEditProfile();
              }}
            >
              <span>{L("发布到猫猫广场", "Publish to Cat Plaza")}</span>
              <Sparkles size={13} strokeWidth={1.9} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function MyProfileHeader({
  snapshot,
  remoteMode,
  plazaAvailable,
  socialState,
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
}: MyProfileHeaderProps) {
  const { L } = useI18n();
  const [editingAlias, setEditingAlias] = useState(false);
  const aliasInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editingAlias) {
      aliasInputRef.current?.focus();
      aliasInputRef.current?.select();
    }
  }, [editingAlias]);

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

  return (
    <header className="mycard-head">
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
            {showPlaza && socialState && (
              <MyVisibilityMenu
                socialState={socialState}
                titleName={titleName}
                effectiveAvatar={effectiveAvatar}
                published={published}
                shownGate={shownGate}
                onOpenEditProfile={onOpenEditProfile}
                onSocialStateChange={onSocialStateChange}
                onFlashNotice={onFlashNotice}
              />
            )}
          </div>

          <div className="mycard-submeta-row">
            {!remoteMode && friendId && (
              <>
                <button
                  type="button"
                  className="friends-hero-id-btn mycard-id-btn"
                  title={L("点击复制永久猫咖号发给朋友", "Click to copy permanent Friend ID")}
                  onClick={() => onCopyFriendId(friendId)}
                >
                  <span>{friendId}</span>
                  <Copy size={11.5} strokeWidth={1.9} aria-hidden="true" />
                </button>
                <span className="mycard-meta-sep" aria-hidden="true" />
              </>
            )}

            {editingAlias ? (
              <input
                ref={aliasInputRef}
                className="mycard-alias-input"
                value={displayNameDraft}
                aria-label={showPlaza ? L("熟人称呼", "Friend name") : L("对外显示名", "Display name")}
                placeholder={L("你的称呼", "Your name")}
                onChange={(e) => onDisplayNameDraftChange(e.target.value)}
                onBlur={() => {
                  setEditingAlias(false);
                  onCommitDisplayName();
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur();
                  else if (e.key === "Escape") {
                    e.preventDefault();
                    onDisplayNameDraftChange(effectiveName);
                    setEditingAlias(false);
                  }
                }}
              />
            ) : (
              <button
                type="button"
                className="mycard-alias-btn"
                title={L("点击修改好友清单与跨机来信中显示的称呼", "Click to edit your display name shown to friends")}
                onClick={() => setEditingAlias(true)}
              >
                <span>{showPlaza ? L("熟人称呼", "Friend name") : L("对外显示名", "Display name")}</span>
                <strong>{displayNameDraft || L("未设置", "Unset")}</strong>
                <Pencil size={11} strokeWidth={1.95} className="mycard-alias-pencil" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="mycard-head-actions">
        {!remoteMode && (
          <button
            type="button"
            className="btn primary btn-sm"
            onClick={onOpenCard}
            disabled={loadingCard}
            title={L("展示二维码名片让朋友扫码或复制猫咖号加你", "Show QR Friend Card so friends can add you")}
          >
            <QrCode size={13.5} strokeWidth={1.9} />
            <span>{L("分享名片", "Share Card")}</span>
          </button>
        )}
        {showPlaza && (
          <button type="button" className="btn btn-sm" onClick={onOpenEditProfile}>
            {published ? <Edit3 size={13} strokeWidth={1.85} /> : <Sparkles size={13} strokeWidth={1.85} />}
            <span>{published ? L("编辑名片", "Edit Card") : L("发布名片", "Publish")}</span>
          </button>
        )}
      </div>
    </header>
  );
}

export function MyPublicCard({
  socialState,
  circles,
  localExposedAgents,
  defaultCatId,
  onOpenEditProfile,
  onManagePrefs,
}: {
  socialState: SocialStateView;
  circles: CommunityCircle[];
  localExposedAgents: Agent[];
  defaultCatId?: string;
  onOpenEditProfile: () => void;
  onManagePrefs: () => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const published = socialState.config.published;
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
    <div className="friends-card mycard-pad">
      {!published ? (
        <div className="mycard-draft-box">
          <p className="mycard-draft-hint">
            {L(
              "尚未向广场公开名片；公开内容与本地私密活记忆完全物理隔离，主猫攒够近期信号也会弹审批卡。",
              "Not published yet. Public fields stay physically isolated from private local memory.",
            )}
          </p>
          <button type="button" className="btn btn-sm" onClick={onOpenEditProfile}>
            <Sparkles size={13} strokeWidth={1.85} />
            <span>{L("去发布", "Publish")}</span>
          </button>
        </div>
      ) : (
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
      )}

      <div className="mycard-cats-strip">
        <div className="mycard-chip-row">
          <span className="mycard-strip-label">{L("对外接待猫", "Reception cats")}</span>
          {localExposedAgents.length === 0 ? (
            <span className="mycard-strip-label">{L("尚未开放", "None exposed")}</span>
          ) : (
            localExposedAgents.map((a) => {
              const isDef = a.id === defaultCatId;
              return (
                <span key={a.id} className={`mycard-cat-chip${isDef ? " is-default" : ""}`}>
                  <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
                  <span>{a.displayName}</span>
                  {isDef && <span className="friends-tag">{L("默认", "Default")}</span>}
                </span>
              );
            })
          )}
        </div>
        <button type="button" className="mycard-manage-link" onClick={onManagePrefs}>
          {L("管理接待与偏好 ›", "Reception & prefs ›")}
        </button>
      </div>

      {(socialState.localSyncWarning || socialState.remoteSyncError) && (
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
