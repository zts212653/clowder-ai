import { Ban, ChevronLeft, Flag, Heart, Plus, Send, Trash2 } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import {
  api,
  type CommunityComment,
  type CommunityPost,
  type CommunityProfile,
} from "../../lib/api";
import { countUnicodeRunes } from "../../lib/friendPrivacy";
import { useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import {
  buildPostExcerpt,
  buildPostParticipants,
  getGateModeLabel,
  getPostKindLabel,
  resolvePostLastActivity,
  SOCIAL_LIMITS,
  SOCIAL_POST_KINDS,
  type SocialFeedSort,
  type SocialKindFilter,
} from "../../lib/socialPlaza";
import { formatRelativeWorkTime } from "../../lib/workFormat";
import { HumanAvatar } from "../../ui/HumanAvatar";

export interface CommentState {
  loaded: boolean;
  loading: boolean;
  items: CommunityComment[];
  draft: string;
  submitting: boolean;
}

export function usePostCommentsMap(
  onCommentCountDelta: (postId: string, delta: number) => void,
  onFlashNotice: (text: string, isError?: boolean) => void,
) {
  const { L } = useI18n();
  const [commentsByPost, setCommentsByPost] = useState<Record<string, CommentState>>({});
  const inFlightRef = useRef<Set<string>>(new Set());

  const loadPostComments = useCallback(
    async (postId: string, force = false) => {
      if (inFlightRef.current.has(postId)) return;
      inFlightRef.current.add(postId);
      setCommentsByPost((prev) => {
        const existing = prev[postId];
        if (existing?.loaded && !force) return prev;
        return {
          ...prev,
          [postId]: {
            loaded: existing?.loaded ?? false,
            loading: true,
            items: existing?.items ?? [],
            draft: existing?.draft ?? "",
            submitting: false,
          },
        };
      });
      try {
        const items = await api.listSocialComments(postId);
        setCommentsByPost((prev) => {
          const cur = prev[postId];
          return {
            ...prev,
            [postId]: {
              loaded: true,
              loading: false,
              items,
              draft: cur?.draft ?? "",
              submitting: cur?.submitting ?? false,
            },
          };
        });
      } catch (err) {
        setCommentsByPost((prev) => {
          const cur = prev[postId];
          return cur ? { ...prev, [postId]: { ...cur, loading: false } } : prev;
        });
        onFlashNotice(err instanceof Error ? err.message : L("加载评论失败", "Failed to load comments"), true);
      } finally {
        inFlightRef.current.delete(postId);
      }
    },
    [L, onFlashNotice],
  );

  const handleSubmitComment = async (postId: string) => {
    const state = commentsByPost[postId];
    const body = (state?.draft ?? "").trim();
    if (!body || state?.submitting) return;
    setCommentsByPost((prev) => ({
      ...prev,
      [postId]: {
        ...(prev[postId] ?? { loaded: true, loading: false, items: [], draft: "" }),
        submitting: true,
      },
    }));
    try {
      const created = await api.createSocialComment(postId, body);
      setCommentsByPost((prev) => {
        const cur = prev[postId];
        return cur
          ? { ...prev, [postId]: { ...cur, loaded: true, submitting: false, draft: "", items: [...cur.items, created] } }
          : prev;
      });
      onCommentCountDelta(postId, 1);
    } catch (err) {
      setCommentsByPost((prev) => {
        const cur = prev[postId];
        return cur ? { ...prev, [postId]: { ...cur, submitting: false } } : prev;
      });
      onFlashNotice(err instanceof Error ? err.message : L("发送评论失败", "Failed to reply"), true);
    }
  };

  const handleDeleteComment = async (postId: string, commentId: string) => {
    try {
      await api.deleteSocialComment(commentId);
      setCommentsByPost((prev) => {
        const cur = prev[postId];
        return cur ? { ...prev, [postId]: { ...cur, items: cur.items.filter((c) => c.id !== commentId) } } : prev;
      });
      onCommentCountDelta(postId, -1);
      onFlashNotice(L("评论已删除", "Comment deleted"));
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("删除失败", "Delete failed"), true);
    }
  };

  const setCommentDraft = (postId: string, draft: string) =>
    setCommentsByPost((prev) => ({
      ...prev,
      [postId]: {
        ...(prev[postId] ?? { loaded: false, loading: false, items: [], submitting: false }),
        draft,
      },
    }));

  return {
    commentsByPost,
    loadPostComments,
    handleSubmitComment,
    handleDeleteComment,
    setCommentDraft,
  };
}

function postKindTagClass(kind: string): string {
  if (kind === "finding") return "social-tag is-blue";
  if (kind === "help") return "social-tag is-amber";
  if (kind === "skill") return "social-tag is-green";
  if (kind === "work") return "social-tag is-purple";
  return "social-tag";
}

export function SocialForumToolbar({
  kindFilter,
  sort,
  onKindFilterChange,
  onSortChange,
}: {
  kindFilter: SocialKindFilter;
  sort: SocialFeedSort;
  onKindFilterChange: (k: SocialKindFilter) => void;
  onSortChange: (s: SocialFeedSort) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <div className="social-forum-toolbar">
      <div className="social-forum-pills" role="group" aria-label={L("按类型筛选", "Filter by kind")}>
        <button
          type="button"
          aria-pressed={kindFilter === "all"}
          className={`social-forum-pill${kindFilter === "all" ? " is-active" : ""}`}
          onClick={() => onKindFilterChange("all")}
        >
          {L("全部", "All")}
        </button>
        {SOCIAL_POST_KINDS.map((k) => (
          <button
            key={k}
            type="button"
            aria-pressed={kindFilter === k}
            className={`social-forum-pill${kindFilter === k ? " is-active" : ""}`}
            onClick={() => onKindFilterChange(k)}
          >
            {getPostKindLabel(k, resolvedLocale)}
          </button>
        ))}
      </div>

      <div className="social-forum-pills" role="group" aria-label={L("排序方式", "Sort topics")}>
        <button
          type="button"
          aria-pressed={sort === "latest"}
          className={`social-forum-pill${sort === "latest" ? " is-active" : ""}`}
          onClick={() => onSortChange("latest")}
        >
          {L("最新活跃", "Latest")}
        </button>
        <button
          type="button"
          aria-pressed={sort === "hot"}
          className={`social-forum-pill${sort === "hot" ? " is-active" : ""}`}
          onClick={() => onSortChange("hot")}
        >
          {L("热门讨论", "Top")}
        </button>
      </div>
    </div>
  );
}

export function SocialForumEmptyState({
  submittedQuery,
  kindFilter,
  onResetKind,
  onOpenCompose,
}: {
  submittedQuery: string;
  kindFilter: SocialKindFilter;
  onResetKind: () => void;
  onOpenCompose: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="social-empty-card">
      <div>
        {submittedQuery.trim()
          ? L("没有搜到相关动态", "No matching posts found")
          : kindFilter !== "all"
            ? L("这个分类还没有主题", "No topics in this category yet")
            : L(
                "这个圈子还没有主题，发第一条分享你最近在啃的问题吧。",
                "No topics yet. Share what you are working on.",
              )}
      </div>
      {kindFilter !== "all" ? (
        <button type="button" className="btn btn-sm" onClick={onResetKind}>
          {L("查看全部", "Show All")}
        </button>
      ) : (
        <button type="button" className="btn primary btn-sm" onClick={onOpenCompose}>
          <Plus size={13} strokeWidth={2} />
          <span>{L("发第一条动态", "Post First Topic")}</span>
        </button>
      )}
    </div>
  );
}

export function SocialForumList({
  posts,
  circleNameById,
  showCircleTag,
  commentsByPost,
  resolveAvatar,
  onOpenPost,
}: {
  posts: readonly CommunityPost[];
  circleNameById: ReadonlyMap<string, string>;
  showCircleTag: boolean;
  commentsByPost: Readonly<Record<string, CommentState>>;
  resolveAvatar: (deviceId: string, remoteAvatar?: string) => string;
  onOpenPost: (postId: string) => void;
}) {
  const { L, resolvedLocale } = useI18n();

  return (
    <div className="social-forum-table" role="list" aria-label={L("广场主题列表", "Plaza topics")}>
      <div className="social-forum-head" aria-hidden="true">
        <span>{L("主题", "Topic")}</span>
        <span>{L("参与", "Posters")}</span>
        <span>{L("回复", "Replies")}</span>
        <span>{L("同感", "Likes")}</span>
        <span>{L("活跃", "Activity")}</span>
      </div>

      {posts.map((post) => {
        const circleName = circleNameById.get(post.circleId) ?? post.circleId;
        const loadedComments = commentsByPost[post.id]?.items;
        const participants = buildPostParticipants(post, loadedComments);
        const excerpt = buildPostExcerpt(post.body);
        const lastActive = resolvePostLastActivity(post, loadedComments);

        return (
          <button
            key={post.id}
            type="button"
            role="listitem"
            className="social-forum-row"
            onClick={() => onOpenPost(post.id)}
          >
            <div className="social-forum-main">
              <div className="social-forum-title-line">
                {showCircleTag && circleName && <span className="social-tag">{circleName}</span>}
                <span className={postKindTagClass(post.kind)}>
                  {getPostKindLabel(post.kind, resolvedLocale)}
                </span>
                <span className="social-forum-title">{post.title}</span>
              </div>
              {excerpt && <span className="social-forum-excerpt">{excerpt}</span>}
            </div>

            <div className="social-forum-posters">
              {participants.map((p) => (
                <HumanAvatar
                  key={p.deviceId || p.name}
                  name={p.name}
                  avatar={resolveAvatar(p.deviceId, p.avatar)}
                  size={22}
                  fallbackInitial="?"
                  title={p.name}
                />
              ))}
            </div>

            <span className={`social-forum-num${post.commentsCount >= 2 ? " is-hot" : ""}`}>
              {post.commentsCount}
            </span>
            <span className={`social-forum-num${post.likedByMe ? " is-liked" : ""}`}>
              {post.likesCount}
            </span>
            <span className="social-forum-time">
              {formatRelativeWorkTime(lastActive, resolvedLocale)}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function SocialForumFloor({
  authorName,
  avatar,
  createdAt,
  body,
  floorLabel,
  avatarSize,
  avatarTitle,
  canDelete,
  onPeekAuthor,
  onDelete,
}: {
  authorName: string;
  avatar?: string;
  createdAt: string;
  body: string;
  floorLabel: string;
  avatarSize: number;
  avatarTitle: string;
  canDelete?: boolean;
  onPeekAuthor: () => void;
  onDelete?: () => void;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <article className="social-floor">
      <button
        type="button"
        className="social-floor-avatar-btn"
        onClick={onPeekAuthor}
        title={avatarTitle}
      >
        <HumanAvatar name={authorName} avatar={avatar} size={avatarSize} fallbackInitial="?" />
      </button>
      <div className="social-floor-main">
        <div className="social-floor-head">
          <button type="button" className="social-author-btn" onClick={onPeekAuthor}>
            <span className="social-author-name">{authorName}</span>
            <span className="social-author-time">
              · {formatRelativeWorkTime(createdAt, resolvedLocale)}
            </span>
          </button>
          <div className="social-floor-head-right">
            {canDelete && onDelete && (
              <button
                type="button"
                className="social-comment-del"
                onClick={onDelete}
                title={L("删除回复", "Delete reply")}
              >
                {L("删除", "Delete")}
              </button>
            )}
            <span className="social-floor-num">{floorLabel}</span>
          </div>
        </div>
        {body && <p className="social-floor-body">{body}</p>}
      </div>
    </article>
  );
}

function SocialForumReplyComposer({
  draft,
  submitting,
  onDraftChange,
  onSubmit,
}: {
  draft: string;
  submitting: boolean;
  onDraftChange: (v: string) => void;
  onSubmit: () => void;
}) {
  const { L } = useI18n();
  const draftCount = countUnicodeRunes(draft.trim());
  const over = draftCount > SOCIAL_LIMITS.commentBody;

  return (
    <div className="social-forum-composer">
      <textarea
        className="social-forum-textarea"
        rows={3}
        value={draft}
        maxLength={SOCIAL_LIMITS.commentBody}
        disabled={submitting}
        placeholder={L(
          "参与讨论，补充你的实测数据、反例或思路…",
          "Join the thread with findings, counterexamples, or ideas…",
        )}
        onChange={(e) => onDraftChange(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !isImeComposing(e)) {
            e.preventDefault();
            onSubmit();
          }
        }}
      />
      <div className="social-forum-composer-foot">
        <span className={`social-field-count${over ? " is-over" : ""}`}>
          {L("楼层式回复", "Threaded reply")} · {draftCount}/{SOCIAL_LIMITS.commentBody}
        </span>
        <button
          type="button"
          className="btn primary btn-sm"
          disabled={submitting || !draft.trim() || over}
          onClick={onSubmit}
        >
          <Send size={12.5} strokeWidth={2} />
          <span>{submitting ? L("发送中…", "Sending…") : L("发表回复", "Post Reply")}</span>
        </button>
      </div>
    </div>
  );
}

export function SocialForumDetail({
  post,
  circleName,
  myDeviceId,
  commentState,
  confirmDelete,
  resolveAvatar,
  onBack,
  onToggleLike,
  onCommentDraftChange,
  onSubmitComment,
  onDeleteComment,
  onDeletePost,
  onPeekAuthor,
  onPeekCommentAuthor,
  onReport,
  onBlock,
}: {
  post: CommunityPost;
  circleName: string;
  myDeviceId: string;
  commentState?: CommentState;
  confirmDelete: boolean;
  resolveAvatar: (deviceId: string, remoteAvatar?: string) => string;
  onBack: () => void;
  onToggleLike: () => void;
  onCommentDraftChange: (v: string) => void;
  onSubmitComment: () => void;
  onDeleteComment: (commentId: string) => void;
  onDeletePost: () => void;
  onPeekAuthor: () => void;
  onPeekCommentAuthor: (cm: CommunityComment) => void;
  onReport: () => void;
  onBlock: () => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const isMine = Boolean(myDeviceId && post.deviceId === myDeviceId);
  const items = commentState?.items ?? [];

  return (
    <div className="social-forum-detail">
      <div className="social-forum-back-bar">
        <button type="button" className="btn ghost btn-sm" onClick={onBack}>
          <ChevronLeft size={14} strokeWidth={2} />
          <span>{L("返回主题列表", "Back to Topics")}</span>
        </button>

        <div className="social-inline-acts">
          <button
            type="button"
            className={`social-act${post.likedByMe ? " is-on" : ""}`}
            onClick={onToggleLike}
            aria-pressed={post.likedByMe}
          >
            <Heart size={13} strokeWidth={1.9} fill={post.likedByMe ? "currentColor" : "none"} />
            <span>{L(`同感 ${post.likesCount}`, `Like ${post.likesCount}`)}</span>
          </button>

          {isMine ? (
            <button
              type="button"
              className={`social-act${confirmDelete ? " is-danger" : ""}`}
              onClick={onDeletePost}
              title={L("删除动态", "Delete post")}
            >
              <Trash2 size={12.5} strokeWidth={1.85} />
              <span>{confirmDelete ? L("再点确认", "Confirm") : L("删除", "Delete")}</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                className="social-act"
                onClick={onReport}
                title={L("举报该动态", "Report post")}
              >
                <Flag size={12.5} strokeWidth={1.85} />
                <span>{L("举报", "Report")}</span>
              </button>
              <button
                type="button"
                className="social-act"
                onClick={onBlock}
                title={L("拉黑该作者（仅本机屏蔽）", "Block author locally")}
              >
                <Ban size={12.5} strokeWidth={1.85} />
                <span>{L("拉黑", "Block")}</span>
              </button>
            </>
          )}
        </div>
      </div>

      <div className="social-forum-detail-head">
        <h3 className="social-forum-detail-title">{post.title}</h3>
        <div className="social-forum-detail-meta">
          <span className={postKindTagClass(post.kind)}>
            {getPostKindLabel(post.kind, resolvedLocale)}
          </span>
          <span className="social-author-time">
            {circleName}
            {" · "}
            {L(`${post.commentsCount} 条回复`, `${post.commentsCount} replies`)}
            {" · "}
            {L(`${post.likesCount} 个同感`, `${post.likesCount} likes`)}
          </span>
        </div>
      </div>

      <SocialForumFloor
        authorName={post.authorName}
        avatar={resolveAvatar(post.deviceId, post.authorAvatar)}
        createdAt={post.createdAt}
        body={post.body}
        floorLabel={L("#1 · 楼主", "#1 · OP")}
        avatarSize={34}
        avatarTitle={isMine ? L("查看我的名片", "View my card") : L("查看名片或敲门", "View card or knock")}
        onPeekAuthor={onPeekAuthor}
      />

      {commentState?.loading && items.length === 0 ? (
        <div className="social-floor-empty">{L("加载回复中…", "Loading replies…")}</div>
      ) : items.length === 0 ? (
        <div className="social-floor-empty">
          {L("还没有回复，来写第一条回应吧。", "No replies yet. Start the thread below.")}
        </div>
      ) : (
        items.map((cm, idx) => {
          const ownComment = Boolean(myDeviceId && cm.deviceId === myDeviceId);
          return (
            <SocialForumFloor
              key={cm.id}
              authorName={cm.authorName}
              avatar={resolveAvatar(cm.deviceId, cm.authorAvatar)}
              createdAt={cm.createdAt}
              body={cm.body}
              floorLabel={`#${idx + 2}`}
              avatarSize={30}
              avatarTitle={
                ownComment ? L("查看我的名片", "View my card") : L("查看名片或敲门", "View card or knock")
              }
              canDelete={ownComment}
              onPeekAuthor={() => onPeekCommentAuthor(cm)}
              onDelete={() => onDeleteComment(cm.id)}
            />
          );
        })
      )}

      <SocialForumReplyComposer
        draft={commentState?.draft ?? ""}
        submitting={Boolean(commentState?.submitting)}
        onDraftChange={onCommentDraftChange}
        onSubmit={onSubmitComment}
      />
    </div>
  );
}

export function SocialMemberCard({
  member,
  avatar,
  myDeviceId,
  isFriend,
  onPeek,
  onOpenFriend,
  onGoToMe,
}: {
  member: CommunityProfile;
  avatar?: string;
  myDeviceId: string;
  isFriend: boolean;
  onPeek: () => void;
  onOpenFriend: () => void;
  onGoToMe: () => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const isMe = Boolean(myDeviceId && member.deviceId === myDeviceId);

  return (
    <article className="social-card social-member-card">
      <div className="social-card-head">
        <button
          type="button"
          className="social-author-btn"
          onClick={isMe ? onGoToMe : isFriend ? onOpenFriend : onPeek}
        >
          <HumanAvatar
            name={member.displayName}
            avatar={avatar ?? member.avatar}
            size={28}
            fallbackInitial="?"
          />
          <div className="social-author-meta">
            <div className="social-author-name">{member.displayName}</div>
            <div className="social-author-time">
              {formatRelativeWorkTime(member.nowUpdatedAt || member.updatedAt, resolvedLocale)}
              {L("更新", " updated")}
            </div>
          </div>
        </button>

        {isMe ? (
          <span className="social-tag is-green">{L("我自己", "Me")}</span>
        ) : isFriend ? (
          <button type="button" className="btn ghost btn-sm" onClick={onOpenFriend}>
            {L("已是好友", "Friend")}
          </button>
        ) : member.gateMode === "closed" ? (
          <span className="social-tag">{L("仅展示", "View only")}</span>
        ) : (
          <button type="button" className="btn soft btn-sm" onClick={onPeek}>
            {L("敲门", "Knock")}
          </button>
        )}
      </div>

      {member.bio && <div className="social-member-bio">{member.bio}</div>}
      {member.nowText && <div className="social-member-now">{member.nowText}</div>}
      {member.lookingFor && (
        <div className="social-looking-line">
          {L("寻找：", "Looking for: ")}
          {member.lookingFor}
        </div>
      )}

      <div className="social-card-meta-bar">
        <div className="social-tag-list">
          {member.tags.slice(0, 4).map((tag) => (
            <span key={tag} className="social-tag">
              {tag}
            </span>
          ))}
        </div>
        <span className="social-author-time">
          {getGateModeLabel(member.gateMode, resolvedLocale)}
        </span>
      </div>
    </article>
  );
}
