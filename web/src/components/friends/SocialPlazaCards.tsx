import { Ban, Flag, Heart, MessageSquare, Send, Trash2 } from "lucide-react";
import { useState } from "react";
import {
  api,
  type CommunityComment,
  type CommunityPost,
  type CommunityProfile,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { getGateModeLabel, getPostKindLabel, SOCIAL_LIMITS } from "../../lib/socialPlaza";
import { formatRelativeWorkTime } from "../../lib/workFormat";
import { HumanAvatar } from "../../ui/HumanAvatar";

export interface CommentState {
  open: boolean;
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

  const handleToggleComments = async (postId: string) => {
    const existing = commentsByPost[postId];
    if (existing?.open) {
      setCommentsByPost((prev) => ({ ...prev, [postId]: { ...existing, open: false } }));
      return;
    }
    setCommentsByPost((prev) => ({
      ...prev,
      [postId]: {
        open: true,
        loading: true,
        items: existing?.items ?? [],
        draft: existing?.draft ?? "",
        submitting: false,
      },
    }));
    try {
      const items = await api.listSocialComments(postId);
      setCommentsByPost((prev) => {
        const cur = prev[postId];
        return cur ? { ...prev, [postId]: { ...cur, loading: false, items } } : prev;
      });
    } catch (err) {
      setCommentsByPost((prev) => {
        const cur = prev[postId];
        return cur ? { ...prev, [postId]: { ...cur, loading: false } } : prev;
      });
      onFlashNotice(err instanceof Error ? err.message : L("加载评论失败", "Failed to load comments"), true);
    }
  };

  const handleSubmitComment = async (postId: string) => {
    const state = commentsByPost[postId];
    const body = (state?.draft ?? "").trim();
    if (!body || state?.submitting) return;
    setCommentsByPost((prev) => ({ ...prev, [postId]: { ...prev[postId], submitting: true } }));
    try {
      const created = await api.createSocialComment(postId, body);
      setCommentsByPost((prev) => {
        const cur = prev[postId];
        return cur ? { ...prev, [postId]: { ...cur, submitting: false, draft: "", items: [...cur.items, created] } } : prev;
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
        ...(prev[postId] ?? { open: true, loading: false, items: [], submitting: false }),
        draft,
      },
    }));

  return {
    commentsByPost,
    handleToggleComments,
    handleSubmitComment,
    handleDeleteComment,
    setCommentDraft,
  };
}

function postKindTagClass(kind: string): string {
  if (kind === "finding") return "social-tag is-blue";
  if (kind === "help") return "social-tag is-amber";
  if (kind === "skill" || kind === "work") return "social-tag is-green";
  return "social-tag";
}

export function SocialPostCard({
  post,
  circleName,
  showCircleTag,
  myDeviceId,
  commentState,
  confirmDelete,
  onToggleLike,
  onToggleComments,
  onCommentDraftChange,
  onSubmitComment,
  onDeleteComment,
  onDeletePost,
  onPeekAuthor,
  onReport,
  onBlock,
}: {
  post: CommunityPost;
  circleName: string;
  showCircleTag: boolean;
  myDeviceId: string;
  commentState?: CommentState;
  confirmDelete: boolean;
  onToggleLike: () => void;
  onToggleComments: () => void;
  onCommentDraftChange: (v: string) => void;
  onSubmitComment: () => void;
  onDeleteComment: (commentId: string) => void;
  onDeletePost: () => void;
  onPeekAuthor: () => void;
  onReport: () => void;
  onBlock: () => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const isMine = Boolean(myDeviceId && post.deviceId === myDeviceId);
  const cmtOpen = Boolean(commentState?.open);

  return (
    <article className="social-card">
      <div className="social-card-head">
        <button
          type="button"
          className="social-author-btn"
          onClick={onPeekAuthor}
          title={isMine ? L("查看我的名片", "View my card") : L("查看名片或敲门", "View card or knock")}
        >
          <HumanAvatar name={post.authorName} size={24} fallbackInitial="?" />
          <span className="social-author-name">{post.authorName}</span>
          <span className="social-author-time">
            · {formatRelativeWorkTime(post.createdAt, resolvedLocale)}
          </span>
        </button>

        <div className="social-tag-list">
          {showCircleTag && circleName && <span className="social-tag">{circleName}</span>}
          <span className={postKindTagClass(post.kind)}>
            {getPostKindLabel(post.kind, resolvedLocale)}
          </span>
        </div>
      </div>

      <h3 className="social-post-title">{post.title}</h3>
      {post.body && <p className="social-post-body">{post.body}</p>}

      <div className="social-card-foot">
        <div className="social-foot-acts">
          <button
            type="button"
            className={`social-act${post.likedByMe ? " is-on" : ""}`}
            onClick={onToggleLike}
            aria-pressed={post.likedByMe}
          >
            <Heart size={13} strokeWidth={1.9} fill={post.likedByMe ? "currentColor" : "none"} />
            <span>{post.likesCount}</span>
          </button>
          <button
            type="button"
            className={`social-act${cmtOpen ? " is-on" : ""}`}
            onClick={onToggleComments}
            aria-expanded={cmtOpen}
          >
            <MessageSquare size={13} strokeWidth={1.9} />
            <span>{post.commentsCount}</span>
          </button>
        </div>

        <div className="social-foot-acts">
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

      {cmtOpen && (
        <div className="social-comments">
          {commentState?.loading ? (
            <div className="social-card-muted">{L("加载评论中…", "Loading comments…")}</div>
          ) : (commentState?.items.length ?? 0) === 0 ? (
            <div className="social-card-muted">{L("还没有评论，来写第一条吧", "No comments yet")}</div>
          ) : (
            commentState!.items.map((cm) => {
              const ownComment = Boolean(myDeviceId && cm.deviceId === myDeviceId);
              return (
                <div key={cm.id} className="social-comment-row">
                  <HumanAvatar name={cm.authorName} size={20} fallbackInitial="?" />
                  <div className="social-comment-body">
                    <div className="social-comment-head">
                      <span className="social-comment-author">{cm.authorName}</span>
                      <span className="social-author-time">
                        {formatRelativeWorkTime(cm.createdAt, resolvedLocale)}
                      </span>
                      {ownComment && (
                        <button
                          type="button"
                          className="social-comment-del"
                          onClick={() => onDeleteComment(cm.id)}
                          title={L("删除评论", "Delete comment")}
                        >
                          {L("删除", "Delete")}
                        </button>
                      )}
                    </div>
                    <div className="social-comment-text">{cm.body}</div>
                  </div>
                </div>
              );
            })
          )}

          <div className="social-comment-composer">
            <input
              type="text"
              className="social-comment-input"
              value={commentState?.draft ?? ""}
              maxLength={SOCIAL_LIMITS.commentBody}
              disabled={Boolean(commentState?.submitting)}
              placeholder={L("写一条轻量回应…", "Write a short reply…")}
              onChange={(e) => onCommentDraftChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  onSubmitComment();
                }
              }}
            />
            <button
              type="button"
              className="btn primary btn-sm"
              disabled={Boolean(commentState?.submitting) || !(commentState?.draft ?? "").trim()}
              onClick={onSubmitComment}
            >
              <Send size={12.5} strokeWidth={2} />
              <span>{L("回应", "Reply")}</span>
            </button>
          </div>
        </div>
      )}
    </article>
  );
}

export function SocialMemberCard({
  member,
  myDeviceId,
  isFriend,
  onPeek,
  onOpenFriend,
  onGoToMe,
}: {
  member: CommunityProfile;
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
          <HumanAvatar name={member.displayName} size={28} fallbackInitial="?" />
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
