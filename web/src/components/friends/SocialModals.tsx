import { ArrowUpRight, Flag, Send, Shield, X } from "lucide-react";
import { useState } from "react";
import {
  api,
  type CommunityCircle,
  type CommunityPost,
  type CommunityProfileInput,
  type FriendsSnapshot,
  type SocialGateMode,
  type SocialPostKind,
  type SocialReportTargetType,
  type SocialStateView,
} from "../../lib/api";
import { countUnicodeRunes } from "../../lib/friendPrivacy";
import { useI18n } from "../../lib/i18n";
import {
  buildKnockIntroPlaceholder,
  formatSocialTagsInput,
  getGateModeLabel,
  getPostKindLabel,
  parseSocialTagsInput,
  SOCIAL_GATE_MODES,
  SOCIAL_LIMITS,
  SOCIAL_POST_KINDS,
  validateProfileInput,
} from "../../lib/socialPlaza";
import { useUserProfile } from "../../lib/uiStyle";
import { formatRelativeWorkTime } from "../../lib/workFormat";
import { HumanAvatar } from "../../ui/HumanAvatar";
import type { MemberPeekTarget } from "./SocialPlazaPane";

export function SocialMemberKnockModal({
  target,
  isFriend,
  onClose,
  onOpenFriend,
  onCompleted,
  onFlashNotice,
}: {
  target: MemberPeekTarget;
  isFriend: boolean;
  onClose: () => void;
  onOpenFriend: (deviceId: string) => void;
  onCompleted: (nextSnapshot: FriendsSnapshot) => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const [intro, setIntro] = useState(() =>
    buildKnockIntroPlaceholder(target.displayName, target.tags ?? [], resolvedLocale),
  );
  const [submitting, setSubmitting] = useState(false);

  const count = countUnicodeRunes(intro.trim());
  const over = count > SOCIAL_LIMITS.knockIntro;
  const closed = target.gateMode === "closed";

  async function handleSubmit() {
    const trimmed = intro.trim();
    if (!trimmed || over || submitting) return;
    setSubmitting(true);
    try {
      const res = await api.knockSocialMember({
        deviceId: target.deviceId,
        signPub: target.signPub,
        displayName: target.displayName,
        intro: trimmed,
      });
      onCompleted(res.snapshot);
      onFlashNotice(
        res.status === "accepted"
          ? L(`已与「${target.displayName}」互加好友`, `Connected with ${target.displayName}`)
          : L(`已向「${target.displayName}」发出敲门申请`, `Knock sent to ${target.displayName}`),
      );
      onClose();
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("敲门失败", "Failed to knock"), true);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="friends-modal" role="dialog" aria-modal="true" aria-label={target.displayName}>
        <div className="modal-head friends-modal-head">
          <div className="social-author-static">
            <HumanAvatar name={target.displayName} avatar={target.avatar} size={32} fallbackInitial="?" />
            <div className="social-author-meta">
              <h3 className="modal-title">{target.displayName}</h3>
              {target.bio && <div className="social-author-time">{target.bio}</div>}
            </div>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label={L("关闭", "Close")}
          >
            <X size={15} strokeWidth={1.9} />
          </button>
        </div>

        <div className="friends-modal-body">
          {target.nowText && (
            <div className="social-now-box">
              {target.updatedAt && (
                <div className="social-now-cap">
                  {L("最近在忙 · ", "Now · ")}
                  {formatRelativeWorkTime(target.updatedAt, resolvedLocale)}
                  {L("更新", " updated")}
                </div>
              )}
              <div>{target.nowText}</div>
            </div>
          )}

          {target.lookingFor && (
            <div className="social-looking-line">
              {L("寻找同路人：", "Looking for: ")}
              {target.lookingFor}
            </div>
          )}

          <div className="social-card-meta-bar">
            <div className="social-tag-list">
              {(target.tags ?? []).map((tag) => (
                <span key={tag} className="social-tag">
                  {tag}
                </span>
              ))}
            </div>
            <span className="social-tag">{getGateModeLabel(target.gateMode, resolvedLocale)}</span>
          </div>

          {isFriend ? (
            <div className="friends-modal-foot">
              <button type="button" className="btn ghost btn-sm" onClick={onClose}>
                {L("关闭", "Close")}
              </button>
              <button
                type="button"
                className="btn primary btn-sm"
                onClick={() => {
                  onClose();
                  onOpenFriend(target.deviceId);
                }}
              >
                <span>{L("查看好友详情", "Open Friend")}</span>
                <ArrowUpRight size={13} strokeWidth={2} />
              </button>
            </div>
          ) : closed ? (
            <>
              <p className="friends-modal-desc">
                {L("对方当前仅展示名片，暂未开放陌生人敲门。", "This member is not accepting knocks right now.")}
              </p>
              <div className="friends-modal-foot">
                <button type="button" className="btn btn-sm" onClick={onClose}>
                  {L("知道了", "OK")}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="social-field-group">
                <div className="social-field-label-row">
                  <label className="social-field-label" htmlFor="social-knock-intro">
                    {L("敲门来意", "Knock Intro")}
                  </label>
                  <span className={`social-field-count${over ? " is-over" : ""}`}>
                    {count}/{SOCIAL_LIMITS.knockIntro}
                  </span>
                </div>
                <textarea
                  id="social-knock-intro"
                  className="social-textarea"
                  rows={3}
                  value={intro}
                  onChange={(e) => setIntro(e.target.value)}
                  placeholder={L("简短说明你想交流的具体问题或方向…", "Briefly share what you'd like to discuss…")}
                />
              </div>
              <div className="friends-modal-foot">
                <button type="button" className="btn ghost btn-sm" onClick={onClose}>
                  {L("取消", "Cancel")}
                </button>
                <button
                  type="button"
                  className="btn primary btn-sm"
                  disabled={submitting || !intro.trim() || over}
                  onClick={() => void handleSubmit()}
                >
                  <Send size={13} strokeWidth={2} />
                  <span>{submitting ? L("发送中…", "Sending…") : L("附名片敲门", "Send Knock")}</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export function SocialComposeModal({
  circles,
  initialCircleId,
  onClose,
  onCreated,
  onFlashNotice,
}: {
  circles: CommunityCircle[];
  initialCircleId: string;
  onClose: () => void;
  onCreated: (post: CommunityPost) => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const [circleId, setCircleId] = useState(initialCircleId || circles[0]?.id || "rsi");
  const [kind, setKind] = useState<SocialPostKind>("finding");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const titleCount = countUnicodeRunes(title.trim());
  const bodyCount = countUnicodeRunes(body.trim());
  const invalid =
    !title.trim() || titleCount > SOCIAL_LIMITS.postTitle || bodyCount > SOCIAL_LIMITS.postBody;

  async function handleSubmit() {
    if (invalid || submitting) return;
    setSubmitting(true);
    try {
      const post = await api.createSocialPost({
        circleId,
        kind,
        title: title.trim(),
        body: body.trim(),
      });
      onCreated(post);
      onFlashNotice(L("动态已发布到圈子", "Post published"));
      onClose();
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("发布失败", "Publish failed"), true);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="friends-modal"
        role="dialog"
        aria-modal="true"
        aria-label={L("发一条动态", "New Post")}
      >
        <div className="modal-head friends-modal-head">
          <h3 className="modal-title">{L("发一条动态", "New Post")}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
            <X size={15} strokeWidth={1.9} />
          </button>
        </div>

        <div className="friends-modal-body">
          <div className="social-field-group">
            <span className="social-field-label">{L("选择圈子", "Circle")}</span>
            <div className="social-chip-row">
              {circles.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  aria-pressed={circleId === c.id}
                  className={`social-choice-chip${circleId === c.id ? " is-active" : ""}`}
                  onClick={() => setCircleId(c.id)}
                >
                  <span className="social-circle-dot" style={{ backgroundColor: c.color }} />
                  <span>{c.name}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="social-field-group">
            <span className="social-field-label">{L("类型", "Kind")}</span>
            <div className="seg seg-sm">
              {SOCIAL_POST_KINDS.map((k) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={kind === k}
                  className={kind === k ? "seg-btn is-active" : "seg-btn"}
                  onClick={() => setKind(k)}
                >
                  {getPostKindLabel(k, resolvedLocale)}
                </button>
              ))}
            </div>
          </div>

          <div className="social-field-group">
            <div className="social-field-label-row">
              <label className="social-field-label" htmlFor="social-post-title">
                {L("标题", "Title")}
              </label>
              <span className={`social-field-count${titleCount > SOCIAL_LIMITS.postTitle ? " is-over" : ""}`}>
                {titleCount}/{SOCIAL_LIMITS.postTitle}
              </span>
            </div>
            <input
              id="social-post-title"
              type="text"
              className="social-input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={L("一句说清发现、卡点或想法", "One sentence summarizing your finding or question")}
            />
          </div>

          <div className="social-field-group">
            <div className="social-field-label-row">
              <label className="social-field-label" htmlFor="social-post-body">
                {L("补充细节（可选）", "Details (optional)")}
              </label>
              <span className={`social-field-count${bodyCount > SOCIAL_LIMITS.postBody ? " is-over" : ""}`}>
                {bodyCount}/{SOCIAL_LIMITS.postBody}
              </span>
            </div>
            <textarea
              id="social-post-body"
              className="social-textarea"
              rows={4}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder={L("请确认不含本地敏感路径或未公开仓库细节", "Make sure no private paths or secrets are included")}
            />
          </div>

          <div className="friends-modal-foot">
            <button type="button" className="btn ghost btn-sm" onClick={onClose}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn primary btn-sm"
              disabled={submitting || invalid}
              onClick={() => void handleSubmit()}
            >
              {submitting ? L("发布中…", "Publishing…") : L("发布", "Publish")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function SocialProfileFormFields({
  circles,
  displayName,
  bio,
  nowText,
  lookingFor,
  tagsText,
  selectedCircles,
  gateMode,
  onDisplayNameChange,
  onBioChange,
  onNowTextChange,
  onLookingForChange,
  onTagsTextChange,
  onToggleCircle,
  onGateModeChange,
}: {
  circles: CommunityCircle[];
  displayName: string;
  bio: string;
  nowText: string;
  lookingFor: string;
  tagsText: string;
  selectedCircles: string[];
  gateMode: SocialGateMode;
  onDisplayNameChange: (v: string) => void;
  onBioChange: (v: string) => void;
  onNowTextChange: (v: string) => void;
  onLookingForChange: (v: string) => void;
  onTagsTextChange: (v: string) => void;
  onToggleCircle: (id: string) => void;
  onGateModeChange: (m: SocialGateMode) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <>
      <div className="social-field-group">
        <label className="social-field-label" htmlFor="social-prof-name">
          {L("展示名", "Display Name")}
        </label>
        <input
          id="social-prof-name"
          type="text"
          className="social-input"
          value={displayName}
          onChange={(e) => onDisplayNameChange(e.target.value)}
          placeholder={L("你在广场显示的称呼", "Name shown in the plaza")}
        />
      </div>

      <div className="social-field-group">
        <label className="social-field-label" htmlFor="social-prof-bio">
          {L("一句话定位", "One-line Bio")}
        </label>
        <input
          id="social-prof-bio"
          type="text"
          className="social-input"
          value={bio}
          onChange={(e) => onBioChange(e.target.value)}
          placeholder={L("例如：独立工具构建者 · 本地优先 AI 工作台", "e.g. Independent builder · local-first AI tools")}
        />
      </div>

      <div className="social-field-group">
        <label className="social-field-label" htmlFor="social-prof-now">
          {L("最近在忙（Now）", "Working on Now")}
        </label>
        <textarea
          id="social-prof-now"
          className="social-textarea"
          rows={3}
          value={nowText}
          onChange={(e) => onNowTextChange(e.target.value)}
          placeholder={L("写写最近真正在啃的问题或实验（注意脱敏）", "What problem or experiment are you working on right now?")}
        />
      </div>

      <div className="social-field-group">
        <label className="social-field-label" htmlFor="social-prof-looking">
          {L("寻找同路人", "Looking For")}
        </label>
        <input
          id="social-prof-looking"
          type="text"
          className="social-input"
          value={lookingFor}
          onChange={(e) => onLookingForChange(e.target.value)}
          placeholder={L("例如：想找一起打磨 RSI 评测或 Skill 的同行", "e.g. Peers exploring RSI evals or useful Skills")}
        />
      </div>

      <div className="social-field-group">
        <label className="social-field-label" htmlFor="social-prof-tags">
          {L("兴趣标签（逗号分隔，最多 6 个）", "Tags (comma-separated, up to 6)")}
        </label>
        <input
          id="social-prof-tags"
          type="text"
          className="social-input"
          value={tagsText}
          onChange={(e) => onTagsTextChange(e.target.value)}
          placeholder="RSI, Skill, UI"
        />
      </div>

      <div className="social-field-group">
        <span className="social-field-label">{L("亮相圈子", "Circles")}</span>
        <div className="social-chip-row">
          {circles.map((c) => {
            const active = selectedCircles.includes(c.id);
            return (
              <button
                key={c.id}
                type="button"
                aria-pressed={active}
                className={`social-choice-chip${active ? " is-active" : ""}`}
                onClick={() => onToggleCircle(c.id)}
              >
                <span className="social-circle-dot" style={{ backgroundColor: c.color }} />
                <span>{c.name}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="social-field-group">
        <span className="social-field-label">{L("建联门禁", "Knock Gate")}</span>
        <div className="seg seg-sm">
          {SOCIAL_GATE_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={gateMode === mode}
              className={gateMode === mode ? "seg-btn is-active" : "seg-btn"}
              onClick={() => onGateModeChange(mode)}
            >
              {getGateModeLabel(mode, resolvedLocale)}
            </button>
          ))}
        </div>
      </div>
    </>
  );
}

export function SocialProfileEditModal({
  socialState,
  circles,
  defaultDisplayName,
  onClose,
  onPublished,
  onFlashNotice,
}: {
  socialState: SocialStateView;
  circles: CommunityCircle[];
  defaultDisplayName: string;
  onClose: () => void;
  onPublished: (nextState: SocialStateView) => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const { userProfile } = useUserProfile();
  const base = socialState.config.published && socialState.remoteProfile
    ? socialState.remoteProfile
    : socialState.config.draft;

  const [displayName, setDisplayName] = useState(base.displayName || defaultDisplayName);
  const [bio, setBio] = useState(base.bio || "");
  const [nowText, setNowText] = useState(base.nowText || "");
  const [lookingFor, setLookingFor] = useState(base.lookingFor || "");
  const [tagsText, setTagsText] = useState(formatSocialTagsInput(base.tags ?? []));
  const [selectedCircles, setSelectedCircles] = useState<string[]>(
    base.circles?.length ? base.circles : socialState.config.joinedCircles,
  );
  const [gateMode, setGateMode] = useState<SocialGateMode>(
    base.gateMode === "closed" ? "closed" : "open",
  );
  const [saving, setSaving] = useState(false);

  const formInput: CommunityProfileInput = {
    displayName: displayName.trim(),
    avatar: userProfile.avatar || base.avatar || "",
    bio: bio.trim(),
    nowText: nowText.trim(),
    lookingFor: lookingFor.trim(),
    tags: parseSocialTagsInput(tagsText),
    circles: selectedCircles,
    gateMode,
  };
  const validationError = validateProfileInput(formInput, resolvedLocale);

  function toggleCircle(id: string) {
    setSelectedCircles((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }

  async function handlePublish() {
    if (validationError || saving) return;
    setSaving(true);
    try {
      const res = await api.publishSocialProfile(formInput);
      onPublished(res.state);
      if (res.localSyncWarning) {
        onFlashNotice(res.localSyncWarning, true);
      } else {
        onFlashNotice(L("公开猫猫名片已发布到广场", "Public card published"));
      }
      onClose();
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("发布失败", "Publish failed"), true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="friends-modal social-modal-wide"
        role="dialog"
        aria-modal="true"
        aria-label={L("编辑公开名片", "Edit Public Card")}
      >
        <div className="modal-head friends-modal-head">
          <h3 className="modal-title">{L("编辑公开猫猫名片", "Edit Public Cat Card")}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
            <X size={15} strokeWidth={1.9} />
          </button>
        </div>

        <div className="friends-modal-body">
          <div className="social-privacy-hint">
            <Shield size={13} strokeWidth={1.9} />
            <span>
              {L(
                "仅上传下方公开字段，绝不上传本地文件路径、私有仓库或活记忆。",
                "Only the fields below are uploaded; local paths, private repos, and memories never leave your device.",
              )}
            </span>
          </div>

          <SocialProfileFormFields
            circles={circles}
            displayName={displayName}
            bio={bio}
            nowText={nowText}
            lookingFor={lookingFor}
            tagsText={tagsText}
            selectedCircles={selectedCircles}
            gateMode={gateMode}
            onDisplayNameChange={setDisplayName}
            onBioChange={setBio}
            onNowTextChange={setNowText}
            onLookingForChange={setLookingFor}
            onTagsTextChange={setTagsText}
            onToggleCircle={toggleCircle}
            onGateModeChange={setGateMode}
          />

          {validationError && <div className="social-form-err">{validationError}</div>}

          <div className="friends-modal-foot">
            <button type="button" className="btn ghost btn-sm" onClick={onClose}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn primary btn-sm"
              disabled={saving || Boolean(validationError)}
              onClick={() => void handlePublish()}
            >
              {saving ? L("发布中…", "Publishing…") : L("保存并发布", "Save & Publish")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function SocialReportModal({
  targetType,
  targetId,
  label,
  onClose,
  onFlashNotice,
}: {
  targetType: SocialReportTargetType;
  targetId: string;
  label: string;
  onClose: () => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
}) {
  const { L } = useI18n();
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const count = countUnicodeRunes(reason.trim());
  const over = count > SOCIAL_LIMITS.reportReason;

  async function handleSubmit() {
    const trimmed = reason.trim();
    if (!trimmed || over || submitting) return;
    setSubmitting(true);
    try {
      await api.reportSocialTarget({ targetType, targetId, reason: trimmed });
      onFlashNotice(L("举报已提交，感谢反馈", "Report submitted"));
      onClose();
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("提交失败", "Failed to submit"), true);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="friends-modal" role="dialog" aria-modal="true" aria-label={L("举报内容", "Report Content")}>
        <div className="modal-head friends-modal-head">
          <h3 className="modal-title">{L("举报内容", "Report Content")}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
            <X size={15} strokeWidth={1.9} />
          </button>
        </div>
        <div className="friends-modal-body">
          <p className="friends-modal-desc">
            {L("举报对象：", "Target: ")}
            {label}
          </p>
          <div className="social-field-group">
            <div className="social-field-label-row">
              <label className="social-field-label" htmlFor="social-report-reason">
                {L("举报原因", "Reason")}
              </label>
              <span className={`social-field-count${over ? " is-over" : ""}`}>
                {count}/{SOCIAL_LIMITS.reportReason}
              </span>
            </div>
            <textarea
              id="social-report-reason"
              className="social-textarea"
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={L("简述违规、垃圾广告或骚扰情况…", "Describe spam, abuse, or policy issues…")}
            />
          </div>
          <div className="friends-modal-foot">
            <button type="button" className="btn ghost btn-sm" onClick={onClose}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn danger btn-sm"
              disabled={submitting || !reason.trim() || over}
              onClick={() => void handleSubmit()}
            >
              <Flag size={13} strokeWidth={1.9} />
              <span>{submitting ? L("提交中…", "Submitting…") : L("提交举报", "Submit Report")}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
