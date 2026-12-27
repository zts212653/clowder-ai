import { req } from "./client.ts";
import type { FriendAddResponse } from "./friends.ts";
import type { Approval } from "./topics.ts";

export type SocialPolicyMode = "ask" | "auto" | "off";
export type SocialGateMode = "open" | "cat_screen" | "closed";
export type SocialPostKind = "finding" | "help" | "skill" | "work";
export type SocialReportTargetType = "profile" | "post" | "comment";

export interface SocialSemiAutoPolicy {
  scout: SocialPolicyMode;
  profileRefresh: SocialPolicyMode;
  cardLike: SocialPolicyMode;
  catKnock: SocialPolicyMode;
}

export interface CommunityCircle {
  id: string;
  name: string;
  description: string;
  color: string;
  sortOrder: number;
  active7d: number;
  cards7d: number;
  members: number;
}

export interface CommunityProfileInput {
  displayName: string;
  avatar?: string;
  bio: string;
  nowText: string;
  lookingFor: string;
  tags: string[];
  circles: string[];
  gateMode: SocialGateMode;
}

export interface CommunityProfile {
  deviceId: string;
  signPub: string;
  displayName: string;
  avatar?: string;
  bio: string;
  nowText: string;
  nowUpdatedAt: string;
  lookingFor: string;
  tags: string[];
  circles: string[];
  gateMode: SocialGateMode;
  stale: boolean;
  updatedAt: string;
}

export interface CommunityPostInput {
  circleId: string;
  kind: SocialPostKind;
  title: string;
  body: string;
}

export interface CommunityPost {
  id: string;
  circleId: string;
  deviceId: string;
  authorName: string;
  authorAvatar?: string;
  authorSignPub?: string;
  authorGate?: SocialGateMode | string;
  kind: SocialPostKind | string;
  title: string;
  body: string;
  likesCount: number;
  commentsCount: number;
  likedByMe: boolean;
  heatScore: number;
  createdAt: string;
}

export interface CommunityComment {
  id: string;
  postId: string;
  deviceId: string;
  authorName: string;
  authorAvatar?: string;
  body: string;
  createdAt: string;
}

export interface CommunityReportInput {
  targetType: SocialReportTargetType;
  targetId: string;
  reason: string;
}

export interface SocialLocalConfig {
  published: boolean;
  publishedAt?: string;
  draft: CommunityProfileInput;
  joinedCircles: string[];
  policy: SocialSemiAutoPolicy;
  blockedDeviceIds: string[];
  profilePromptDismissedAt?: string;
  lastProfileProposedAt?: string;
}

export interface SocialConfigPatch {
  draft?: CommunityProfileInput;
  joinedCircles?: string[];
  policy?: SocialSemiAutoPolicy;
  blockDeviceId?: string;
  unblockDeviceId?: string;
  resetPromptState?: boolean;
}

export interface SocialStateView {
  enabled: boolean;
  disabledReason?: string;
  relayUrl?: string;
  deviceId?: string;
  config: SocialLocalConfig;
  remoteProfile?: CommunityProfile | null;
  remoteSyncError?: string;
  localSyncWarning?: string;
}

export interface SocialUpdatedEvent {
  published?: boolean;
}

export interface SocialKnockRequest {
  deviceId: string;
  signPub?: string;
  displayName?: string;
  intro: string;
}

function buildSocialQuery(params?: { circle?: string; q?: string; limit?: number }): string {
  if (!params) return "";
  const sp = new URLSearchParams();
  if (params.circle?.trim()) sp.set("circle", params.circle.trim());
  if (params.q?.trim()) sp.set("q", params.q.trim());
  if (params.limit && params.limit > 0) sp.set("limit", String(params.limit));
  const qs = sp.toString();
  return qs ? `?${qs}` : "";
}

export const socialApi = {
  getSocialState: (remote = false) =>
    req<SocialStateView>(`/api/v1/social/state${remote ? "?remote=1" : ""}`),

  updateSocialConfig: (patch: SocialConfigPatch) =>
    req<{ config: SocialLocalConfig }>("/api/v1/social/config", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  publishSocialProfile: (input: CommunityProfileInput) =>
    req<{ profile: CommunityProfile; state: SocialStateView; localSyncWarning?: string }>(
      "/api/v1/social/profile",
      {
        method: "PUT",
        body: JSON.stringify(input),
      },
    ),

  unpublishSocialProfile: () =>
    req<{ ok: boolean; state: SocialStateView; localSyncWarning?: string }>(
      "/api/v1/social/profile",
      {
        method: "DELETE",
      },
    ),

  proposeSocialProfile: (payload: {
    topicId?: string;
    fromAgentId?: string;
    profile: CommunityProfileInput;
  }) =>
    req<{ status: "proposed" | "already_pending"; approval?: Approval }>(
      "/api/v1/social/profile/propose",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),

  listSocialCircles: () =>
    req<{ circles: CommunityCircle[] }>("/api/v1/social/circles").then((r) => r.circles ?? []),

  listSocialFeed: (params?: { circle?: string; q?: string; limit?: number }) =>
    req<{ posts: CommunityPost[] }>(`/api/v1/social/feed${buildSocialQuery(params)}`).then(
      (r) => r.posts ?? [],
    ),

  listSocialMembers: (params?: { circle?: string; q?: string; limit?: number }) =>
    req<{ members: CommunityProfile[] }>(`/api/v1/social/members${buildSocialQuery(params)}`).then(
      (r) => r.members ?? [],
    ),

  createSocialPost: (input: CommunityPostInput) =>
    req<{ post: CommunityPost }>("/api/v1/social/posts", {
      method: "POST",
      body: JSON.stringify(input),
    }).then((r) => r.post),

  deleteSocialPost: (postId: string) =>
    req<{ ok: boolean }>(`/api/v1/social/posts/${encodeURIComponent(postId)}`, {
      method: "DELETE",
    }),

  toggleSocialLike: (postId: string) =>
    req<{ liked: boolean; likesCount: number }>(
      `/api/v1/social/posts/${encodeURIComponent(postId)}/like`,
      { method: "POST", body: "{}" },
    ),

  listSocialComments: (postId: string) =>
    req<{ comments: CommunityComment[] }>(
      `/api/v1/social/posts/${encodeURIComponent(postId)}/comments`,
    ).then((r) => r.comments ?? []),

  createSocialComment: (postId: string, body: string) =>
    req<{ comment: CommunityComment }>(
      `/api/v1/social/posts/${encodeURIComponent(postId)}/comments`,
      {
        method: "POST",
        body: JSON.stringify({ body }),
      },
    ).then((r) => r.comment),

  deleteSocialComment: (commentId: string) =>
    req<{ ok: boolean }>(`/api/v1/social/comments/${encodeURIComponent(commentId)}`, {
      method: "DELETE",
    }),

  knockSocialMember: (input: SocialKnockRequest) =>
    req<FriendAddResponse>("/api/v1/social/knock", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  reportSocialTarget: (input: CommunityReportInput) =>
    req<{ ok: boolean }>("/api/v1/social/report", {
      method: "POST",
      body: JSON.stringify(input),
    }),
};
