import { Plus, RefreshCw, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type CommunityCircle,
  type CommunityComment,
  type CommunityPost,
  type CommunityProfile,
  type FriendView,
  type SocialReportTargetType,
  type SocialStateView,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import {
  buildCatScoutPrompt,
  filterAndSortSocialPosts,
  resolvePostLastActivity,
  resolveSocialAvatar,
  socialPlazaCacheKey,
  type SocialFeedSort,
  type SocialKindFilter,
  type SocialPlazaCacheEntry,
} from "../../lib/socialPlaza";
import { useUserProfile } from "../../lib/uiStyle";
import { getCached, setCached, VIEW_CACHE_KEYS } from "../../lib/viewCache";
import { SearchField } from "../../ui/SearchField";
import {
  SocialForumDetail,
  SocialForumEmptyState,
  SocialForumList,
  SocialForumToolbar,
  SocialMemberCard,
  usePostCommentsMap,
} from "./SocialPlazaCards";

export interface MemberPeekTarget {
  deviceId: string;
  signPub?: string;
  displayName: string;
  avatar?: string;
  bio?: string;
  nowText?: string;
  lookingFor?: string;
  tags?: string[];
  gateMode?: string;
  updatedAt?: string;
}

export interface SocialPlazaPaneProps {
  socialState: SocialStateView;
  circles: CommunityCircle[];
  activeCircle: CommunityCircle | null;
  myDeviceId: string;
  friends: FriendView[];
  refreshTick: number;
  onSocialStateChange: (next: SocialStateView) => void;
  onOpenCompose: () => void;
  onPeekMember: (target: MemberPeekTarget) => void;
  onOpenReport: (targetType: SocialReportTargetType, targetId: string, label: string) => void;
  onOpenFriend: (deviceId: string) => void;
  onGoToMe: () => void;
  onScoutInCompanion?: (promptText: string) => void | Promise<void>;
  onFlashNotice: (text: string, isError?: boolean) => void;
}

type PlazaSubTab = "feed" | "people";

const SOCIAL_PLAZA_CACHE_OPTS = {
  bucketPrefix: VIEW_CACHE_KEYS.socialPlazaPrefix,
  maxBucketEntries: 16,
};

function useSocialPlazaFeed({
  socialState,
  activeCircle,
  searchQuery,
  refreshTick,
  onSocialStateChange,
  onFlashNotice,
}: {
  socialState: SocialStateView;
  activeCircle: CommunityCircle | null;
  searchQuery: string;
  refreshTick: number;
  onSocialStateChange: (next: SocialStateView) => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
}) {
  const { L } = useI18n();
  const circleId = activeCircle?.id ?? "";
  const cacheKey = socialPlazaCacheKey(circleId, searchQuery);
  const cachedEntry = getCached<SocialPlazaCacheEntry>(cacheKey);

  const [posts, setPosts] = useState<CommunityPost[]>(() => cachedEntry?.posts ?? []);
  const [members, setMembers] = useState<CommunityProfile[]>(() => cachedEntry?.members ?? []);
  const [loading, setLoading] = useState(() => !cachedEntry);
  const [loadedKey, setLoadedKey] = useState<string | null>(() => (cachedEntry ? cacheKey : null));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirmDeletePostId, setConfirmDeletePostId] = useState<string | null>(null);
  const [joiningCircle, setJoiningCircle] = useState(false);
  const reqSeqRef = useRef(0);

  const joinedCircles = socialState.config.joinedCircles ?? [];
  const isJoined = activeCircle ? joinedCircles.includes(activeCircle.id) : false;

  const patchPosts = useCallback(
    (updater: (list: CommunityPost[]) => CommunityPost[]) => {
      setPosts(updater);
      const prev = getCached<SocialPlazaCacheEntry>(cacheKey);
      if (prev) setCached(cacheKey, { ...prev, posts: updater(prev.posts) }, SOCIAL_PLAZA_CACHE_OPTS);
    },
    [cacheKey],
  );

  const loadData = useCallback(
    async (explicit = false) => {
      const seq = ++reqSeqRef.current;
      const hit = getCached<SocialPlazaCacheEntry>(cacheKey);
      if (hit) {
        setPosts(hit.posts);
        setMembers(hit.members);
        setLoadedKey(cacheKey);
        setLoadError(null);
      }
      if (!hit || explicit) setLoading(true);
      if (!hit) setLoadError(null);
      const params = { circle: circleId || undefined, q: searchQuery.trim() || undefined, limit: 40 };
      try {
        const [nextPosts, nextMembers] = await Promise.all([
          api.listSocialFeed(params),
          api.listSocialMembers(params),
        ]);
        setCached(cacheKey, { posts: nextPosts, members: nextMembers }, SOCIAL_PLAZA_CACHE_OPTS);
        if (seq !== reqSeqRef.current) return;
        setPosts(nextPosts);
        setMembers(nextMembers);
        setLoadError(null);
        setLoadedKey(cacheKey);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        const msg = err instanceof Error ? err.message : L("加载广场失败", "Failed to load plaza");
        if (hit) {
          if (explicit) onFlashNotice(msg, true);
        } else {
          setPosts([]);
          setMembers([]);
          setLoadError(msg);
          setLoadedKey(cacheKey);
        }
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    [cacheKey, circleId, searchQuery, L, onFlashNotice],
  );

  useEffect(() => {
    void loadData(false);
  }, [loadData, refreshTick]);

  const adjustCommentCount = useCallback(
    (postId: string, delta: number) => {
      patchPosts((list) =>
        list.map((p) => (p.id === postId ? { ...p, commentsCount: Math.max(0, p.commentsCount + delta) } : p)),
      );
    },
    [patchPosts],
  );

  const comments = usePostCommentsMap(adjustCommentCount, onFlashNotice);

  const handleToggleJoin = async () => {
    if (!activeCircle || joiningCircle) return;
    setJoiningCircle(true);
    try {
      const next = isJoined
        ? joinedCircles.filter((id) => id !== activeCircle.id)
        : [...joinedCircles, activeCircle.id];
      const res = await api.updateSocialConfig({ joinedCircles: next });
      onSocialStateChange({ ...socialState, config: res.config });
      onFlashNotice(
        isJoined
          ? L(`已退出「${activeCircle.name}」`, `Left ${activeCircle.name}`)
          : L(`已加入「${activeCircle.name}」`, `Joined ${activeCircle.name}`),
      );
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("操作失败", "Action failed"), true);
    } finally {
      setJoiningCircle(false);
    }
  };

  const handleToggleLike = async (post: CommunityPost) => {
    patchPosts((list) =>
      list.map((p) =>
        p.id === post.id
          ? { ...p, likedByMe: !p.likedByMe, likesCount: Math.max(0, p.likesCount + (p.likedByMe ? -1 : 1)) }
          : p,
      ),
    );
    try {
      const res = await api.toggleSocialLike(post.id);
      patchPosts((list) =>
        list.map((p) => (p.id === post.id ? { ...p, likedByMe: res.liked, likesCount: res.likesCount } : p)),
      );
    } catch (err) {
      patchPosts((list) => list.map((p) => (p.id === post.id ? post : p)));
      onFlashNotice(err instanceof Error ? err.message : L("操作失败", "Action failed"), true);
    }
  };

  const handleDeletePost = async (postId: string): Promise<boolean> => {
    if (confirmDeletePostId !== postId) {
      setConfirmDeletePostId(postId);
      return false;
    }
    try {
      await api.deleteSocialPost(postId);
      setConfirmDeletePostId(null);
      patchPosts((list) => list.filter((p) => p.id !== postId));
      onFlashNotice(L("动态已删除", "Post deleted"));
      return true;
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("删除失败", "Delete failed"), true);
      return false;
    }
  };

  const handleBlockAuthor = async (post: CommunityPost): Promise<boolean> => {
    try {
      const res = await api.updateSocialConfig({ blockDeviceId: post.deviceId });
      onSocialStateChange({ ...socialState, config: res.config });
      patchPosts((list) => list.filter((p) => p.deviceId !== post.deviceId));
      setMembers((prev) => prev.filter((m) => m.deviceId !== post.deviceId));
      const prev = getCached<SocialPlazaCacheEntry>(cacheKey);
      if (prev) {
        setCached(
          cacheKey,
          { ...prev, members: prev.members.filter((m) => m.deviceId !== post.deviceId) },
          SOCIAL_PLAZA_CACHE_OPTS,
        );
      }
      onFlashNotice(L(`已在本机屏蔽「${post.authorName}」`, `Blocked ${post.authorName} locally`));
      return true;
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("拉黑失败", "Block failed"), true);
      return false;
    }
  };

  const current = loadedKey === cacheKey;
  const activeEntry = current ? { posts, members } : cachedEntry;
  return {
    posts: activeEntry?.posts ?? [],
    members: activeEntry?.members ?? [],
    loading: activeEntry ? loading : true,
    loadError: current ? loadError : null,
    confirmDeletePostId,
    setConfirmDeletePostId,
    joiningCircle,
    joinedCircles,
    isJoined,
    comments,
    loadData,
    handleToggleJoin,
    handleToggleLike,
    handleDeletePost,
    handleBlockAuthor,
  };
}

function SocialPlazaHeader({
  activeCircle,
  joinedCount,
  totalActive7d,
  subTab,
  loading,
  joiningCircle,
  isJoined,
  plazaSearchDraft,
  onPlazaSearchDraftChange,
  onSubmitPlazaSearch,
  onClearPlazaSearch,
  onSelectSubTab,
  onRefresh,
  onToggleJoin,
  onOpenCompose,
  onScout,
}: {
  activeCircle: CommunityCircle | null;
  joinedCount: number;
  totalActive7d: number;
  subTab: PlazaSubTab;
  loading: boolean;
  joiningCircle: boolean;
  isJoined: boolean;
  plazaSearchDraft: string;
  onPlazaSearchDraftChange: (v: string) => void;
  onSubmitPlazaSearch: () => void;
  onClearPlazaSearch: () => void;
  onSelectSubTab: (tab: PlazaSubTab) => void;
  onRefresh: () => void;
  onToggleJoin: () => void;
  onOpenCompose: () => void;
  onScout?: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="social-page-head">
        <div>
          <div className="social-page-title-row">
            <h2 className="social-page-title">
              {activeCircle ? activeCircle.name : L("全部动态", "All Posts")}
            </h2>
            <span className="social-page-meta">
              {activeCircle
                ? L(`近 7 天 ${activeCircle.active7d} 人活跃`, `${activeCircle.active7d} active in 7d`)
                : L(
                    `已加入 ${joinedCount} 个圈子${totalActive7d > 0 ? ` · 近 7 天 ${totalActive7d} 活跃` : ""}`,
                    `${joinedCount} circles joined${totalActive7d > 0 ? ` · ${totalActive7d} active (7d)` : ""}`,
                  )}
            </span>
          </div>
          {activeCircle && <p className="social-page-desc">{activeCircle.description}</p>}
        </div>

        <div className="social-page-actions">
          {onScout && (
            <button
              type="button"
              className="btn ghost btn-sm"
              onClick={onScout}
              title={L("切到主猫日常并预填巡逻指令", "Open Main Cat with a plaza scout prompt")}
            >
              <Sparkles size={13} strokeWidth={1.9} />
              <span>{L("让猫逛", "Cat Scout")}</span>
            </button>
          )}
          <button type="button" className="btn primary btn-sm" onClick={onOpenCompose}>
            <Plus size={13} strokeWidth={2} />
            <span>{L("发动态", "New Post")}</span>
          </button>
        </div>
      </div>

      <div className="social-u-tabs">
        <div className="social-u-tabs-left" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={subTab === "feed"}
            className={`social-u-tab${subTab === "feed" ? " is-active" : ""}`}
            onClick={() => onSelectSubTab("feed")}
          >
            {L("动态", "Posts")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === "people"}
            className={`social-u-tab${subTab === "people" ? " is-active" : ""}`}
            onClick={() => onSelectSubTab("people")}
          >
            {L("人", "People")}
          </button>
        </div>

        <div className="social-inline-acts">
          <div className="social-plaza-search">
            <SearchField
              variant="card"
              size="sm"
              value={plazaSearchDraft}
              onChange={(v) => {
                onPlazaSearchDraftChange(v);
                if (!v.trim()) onClearPlazaSearch();
              }}
              onClear={onClearPlazaSearch}
              enterKeyHint="search"
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposing(e)) {
                  e.preventDefault();
                  onSubmitPlazaSearch();
                }
              }}
              placeholder={L("搜广场，回车查询…", "Search plaza (Enter)…")}
              ariaLabel={L("搜索广场动态与名片（回车提交）", "Search plaza posts and profiles (press Enter)")}
            />
          </div>
          <button
            type="button"
            className="btn ghost btn-sm"
            onClick={onRefresh}
            disabled={loading}
            title={L("刷新广场", "Refresh plaza")}
          >
            <RefreshCw size={12.5} strokeWidth={1.9} />
          </button>
          {activeCircle && (
            <button
              type="button"
              className="btn ghost btn-sm"
              disabled={joiningCircle}
              onClick={onToggleJoin}
            >
              {isJoined ? L("已加入", "Joined") : L("+ 加入", "+ Join")}
            </button>
          )}
        </div>
      </div>
    </>
  );
}

function SocialMembersSection({
  members,
  myDeviceId,
  friendIds,
  submittedQuery,
  resolveAvatar,
  onPeekMember,
  onOpenFriend,
  onGoToMe,
}: {
  members: readonly CommunityProfile[];
  myDeviceId: string;
  friendIds: ReadonlySet<string>;
  submittedQuery: string;
  resolveAvatar: (deviceId: string, remoteAvatar?: string) => string;
  onPeekMember: (target: MemberPeekTarget) => void;
  onOpenFriend: (deviceId: string) => void;
  onGoToMe: () => void;
}) {
  const { L } = useI18n();
  if (members.length === 0) {
    return (
      <div className="social-empty-card">
        <div>
          {submittedQuery.trim()
            ? L("没有搜到相关名片", "No matching profiles found")
            : L("这个圈子还没有公开名片，去「我的名片」发布第一张吧。", "No public cards here yet.")}
        </div>
        <button type="button" className="btn btn-sm" onClick={onGoToMe}>
          {L("去看我的名片", "Open My Card")}
        </button>
      </div>
    );
  }
  return (
    <div className="social-member-grid">
      {members.map((member) => {
        const avatar = resolveAvatar(member.deviceId, member.avatar);
        return (
          <SocialMemberCard
            key={member.deviceId}
            member={member}
            avatar={avatar}
            myDeviceId={myDeviceId}
            isFriend={friendIds.has(member.deviceId)}
            onPeek={() =>
              onPeekMember({
                deviceId: member.deviceId,
                signPub: member.signPub,
                displayName: member.displayName,
                avatar,
                bio: member.bio,
                nowText: member.nowText,
                lookingFor: member.lookingFor,
                tags: member.tags,
                gateMode: member.gateMode,
                updatedAt: member.nowUpdatedAt || member.updatedAt,
              })
            }
            onOpenFriend={() => onOpenFriend(member.deviceId)}
            onGoToMe={onGoToMe}
          />
        );
      })}
    </div>
  );
}

function useForumViewState({
  posts,
  commentsByPost,
  activeCircleId,
  submittedQuery,
  isFeedTab,
  onClearDeleteConfirm,
}: {
  posts: readonly CommunityPost[];
  commentsByPost: ReturnType<typeof usePostCommentsMap>["commentsByPost"];
  activeCircleId: string;
  submittedQuery: string;
  isFeedTab: boolean;
  onClearDeleteConfirm: () => void;
}) {
  const [kindFilter, setKindFilter] = useState<SocialKindFilter>("all");
  const [feedSort, setFeedSort] = useState<SocialFeedSort>("latest");
  const [selectedPostId, setSelectedPostId] = useState<string | null>(null);

  useEffect(() => {
    setSelectedPostId(null);
    onClearDeleteConfirm();
  }, [activeCircleId, submittedQuery, onClearDeleteConfirm]);

  useEffect(() => {
    if (!selectedPostId || !isFeedTab) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      if (document.querySelector(".modal-backdrop")) return;
      setSelectedPostId(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedPostId, isFeedTab]);

  const visiblePosts = useMemo(() => {
    const lastActivityByPost: Record<string, string> = {};
    for (const post of posts) {
      lastActivityByPost[post.id] = resolvePostLastActivity(post, commentsByPost[post.id]?.items);
    }
    return filterAndSortSocialPosts(posts, { kindFilter, sort: feedSort, lastActivityByPost });
  }, [posts, commentsByPost, kindFilter, feedSort]);

  const selectedPost = useMemo(
    () => (selectedPostId ? posts.find((p) => p.id === selectedPostId) ?? null : null),
    [posts, selectedPostId],
  );

  return {
    kindFilter,
    setKindFilter,
    feedSort,
    setFeedSort,
    selectedPostId,
    setSelectedPostId,
    visiblePosts,
    selectedPost,
  };
}

function useSocialAvatarResolver(
  myDeviceId: string,
  myAvatar: string,
  friends: readonly FriendView[],
  members: readonly CommunityProfile[],
) {
  const friendAvatarByDeviceId = useMemo(() => {
    const out = new Map<string, string>();
    for (const f of friends) {
      if (f.avatar) out.set(f.deviceId, f.avatar);
    }
    return out;
  }, [friends]);
  const memberAvatarByDeviceId = useMemo(() => {
    const out = new Map<string, string>();
    for (const m of members) {
      if (m.avatar) out.set(m.deviceId, m.avatar);
    }
    return out;
  }, [members]);
  return useCallback(
    (deviceId: string, remoteAvatar?: string) =>
      resolveSocialAvatar(deviceId, remoteAvatar, {
        myDeviceId,
        myAvatar,
        friendAvatarByDeviceId,
        memberAvatarByDeviceId,
      }),
    [myDeviceId, myAvatar, friendAvatarByDeviceId, memberAvatarByDeviceId],
  );
}

export function SocialPlazaPane({
  socialState,
  circles,
  activeCircle,
  myDeviceId,
  friends,
  refreshTick,
  onSocialStateChange,
  onOpenCompose,
  onPeekMember,
  onOpenReport,
  onOpenFriend,
  onGoToMe,
  onScoutInCompanion,
  onFlashNotice,
}: SocialPlazaPaneProps) {
  const { L, resolvedLocale } = useI18n();
  const { userProfile } = useUserProfile();
  const [subTab, setSubTab] = useState<PlazaSubTab>("feed");
  const [plazaSearchDraft, setPlazaSearchDraft] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");

  const st = useSocialPlazaFeed({
    socialState,
    activeCircle,
    searchQuery: submittedQuery,
    refreshTick,
    onSocialStateChange,
    onFlashNotice,
  });

  const clearDeleteConfirm = useCallback(() => st.setConfirmDeletePostId(null), [st.setConfirmDeletePostId]);
  const forum = useForumViewState({
    posts: st.posts,
    commentsByPost: st.comments.commentsByPost,
    activeCircleId: activeCircle?.id ?? "",
    submittedQuery,
    isFeedTab: subTab === "feed",
    onClearDeleteConfirm: clearDeleteConfirm,
  });

  const circleNameById = useMemo(() => new Map(circles.map((c) => [c.id, c.name])), [circles]);
  const friendIds = useMemo(() => new Set(friends.map((f) => f.deviceId)), [friends]);
  const memberByDeviceId = useMemo(() => new Map(st.members.map((m) => [m.deviceId, m])), [st.members]);
  const resolveAvatar = useSocialAvatarResolver(myDeviceId, userProfile.avatar, friends, st.members);
  const totalActive7d = circles.reduce((sum, c) => sum + (c.active7d || 0), 0);

  const peekDevice = (
    deviceId: string,
    name: string,
    remoteAvatar?: string,
    signPub?: string,
    gate?: string,
  ) => {
    if (myDeviceId && deviceId === myDeviceId) {
      onGoToMe();
      return;
    }
    const known = memberByDeviceId.get(deviceId);
    onPeekMember({
      deviceId,
      signPub: known?.signPub || signPub,
      displayName: known?.displayName || name,
      avatar: resolveAvatar(deviceId, remoteAvatar || known?.avatar),
      bio: known?.bio,
      nowText: known?.nowText,
      lookingFor: known?.lookingFor,
      tags: known?.tags,
      gateMode: known?.gateMode || gate,
      updatedAt: known?.nowUpdatedAt || known?.updatedAt,
    });
  };

  return (
    <div className="social-col">
      <SocialPlazaHeader
        activeCircle={activeCircle}
        joinedCount={st.joinedCircles.length}
        totalActive7d={totalActive7d}
        subTab={subTab}
        loading={st.loading}
        joiningCircle={st.joiningCircle}
        isJoined={st.isJoined}
        plazaSearchDraft={plazaSearchDraft}
        onPlazaSearchDraftChange={setPlazaSearchDraft}
        onSubmitPlazaSearch={() => setSubmittedQuery(plazaSearchDraft.trim())}
        onClearPlazaSearch={() => {
          setPlazaSearchDraft("");
          setSubmittedQuery("");
        }}
        onSelectSubTab={(next) => {
          setSubTab(next);
          if (next === "people") forum.setSelectedPostId(null);
        }}
        onRefresh={() => {
          void st.loadData(true);
          if (forum.selectedPostId) void st.comments.loadPostComments(forum.selectedPostId, true);
        }}
        onToggleJoin={() => void st.handleToggleJoin()}
        onOpenCompose={onOpenCompose}
        onScout={
          onScoutInCompanion
            ? () => void onScoutInCompanion(buildCatScoutPrompt(activeCircle, resolvedLocale))
            : undefined
        }
      />

      {st.loadError ? (
        <div className="social-empty-card">
          <div>{st.loadError}</div>
          <button type="button" className="btn btn-sm" onClick={() => void st.loadData(true)}>
            {L("重试", "Retry")}
          </button>
        </div>
      ) : st.loading && st.posts.length === 0 && st.members.length === 0 ? (
        <div className="social-empty-card">{L("正在同步广场内容…", "Loading plaza…")}</div>
      ) : subTab === "feed" ? (
        forum.selectedPost ? (
          <SocialForumDetail
            post={forum.selectedPost}
            circleName={circleNameById.get(forum.selectedPost.circleId) ?? forum.selectedPost.circleId}
            myDeviceId={myDeviceId}
            commentState={st.comments.commentsByPost[forum.selectedPost.id]}
            confirmDelete={st.confirmDeletePostId === forum.selectedPost.id}
            resolveAvatar={resolveAvatar}
            onBack={() => {
              forum.setSelectedPostId(null);
              clearDeleteConfirm();
            }}
            onToggleLike={() => void st.handleToggleLike(forum.selectedPost!)}
            onCommentDraftChange={(v) => st.comments.setCommentDraft(forum.selectedPost!.id, v)}
            onSubmitComment={() => void st.comments.handleSubmitComment(forum.selectedPost!.id)}
            onDeleteComment={(cid) => void st.comments.handleDeleteComment(forum.selectedPost!.id, cid)}
            onDeletePost={() => {
              void st.handleDeletePost(forum.selectedPost!.id).then((deleted) => {
                if (deleted) forum.setSelectedPostId(null);
              });
            }}
            onPeekAuthor={() => {
              const p = forum.selectedPost!;
              peekDevice(p.deviceId, p.authorName, p.authorAvatar, p.authorSignPub, p.authorGate);
            }}
            onPeekCommentAuthor={(cm: CommunityComment) =>
              peekDevice(cm.deviceId, cm.authorName, cm.authorAvatar)
            }
            onReport={() => onOpenReport("post", forum.selectedPost!.id, forum.selectedPost!.title)}
            onBlock={() => {
              void st.handleBlockAuthor(forum.selectedPost!).then((blocked) => {
                if (blocked) forum.setSelectedPostId(null);
              });
            }}
          />
        ) : (
          <>
            <SocialForumToolbar
              kindFilter={forum.kindFilter}
              sort={forum.feedSort}
              onKindFilterChange={forum.setKindFilter}
              onSortChange={forum.setFeedSort}
            />
            {forum.visiblePosts.length === 0 ? (
              <SocialForumEmptyState
                submittedQuery={submittedQuery}
                kindFilter={forum.kindFilter}
                onResetKind={() => forum.setKindFilter("all")}
                onOpenCompose={onOpenCompose}
              />
            ) : (
              <SocialForumList
                posts={forum.visiblePosts}
                circleNameById={circleNameById}
                showCircleTag={!activeCircle}
                commentsByPost={st.comments.commentsByPost}
                resolveAvatar={resolveAvatar}
                onOpenPost={(postId) => {
                  forum.setSelectedPostId(postId);
                  clearDeleteConfirm();
                  void st.comments.loadPostComments(postId);
                }}
              />
            )}
          </>
        )
      ) : (
        <SocialMembersSection
          members={st.members}
          myDeviceId={myDeviceId}
          friendIds={friendIds}
          submittedQuery={submittedQuery}
          resolveAvatar={resolveAvatar}
          onPeekMember={onPeekMember}
          onOpenFriend={onOpenFriend}
          onGoToMe={onGoToMe}
        />
      )}
    </div>
  );
}
