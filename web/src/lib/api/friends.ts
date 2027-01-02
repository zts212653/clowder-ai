import { assertMutePersisted, req } from "./client.ts";
import type { Topic } from "./topics.ts";

export interface RelayPairedClient {
  clientId: string;
  name: string;
  clientKind?: "mobile" | "desktop" | "";
  signPub: string;
  pairedAt: string;
  lastSeenAt?: string;
}

export type FriendTransportVia = "lan" | "relay" | "offline";

export interface FriendCat {
  id: string;
  name: string;
  role?: string;
  color?: string;
  avatar?: string;
  adapter?: string;
  isDefault?: boolean;
}

export interface FriendProfileConfig {
  displayName: string;
  avatar?: string;
  defaultCatId?: string;
  exposedCatIds?: string[];
  acceptRequests?: boolean;
  lanEnabled: boolean;
  lanPort: number;
  extraLanAddrs?: string[];
}

export interface FriendView {
  deviceId: string;
  friendId: string;
  fingerprint: string;
  name: string;
  avatar?: string;
  deviceName?: string;
  relayUrl?: string;
  lanAddrs: string[];
  manualLanAddrs: string[];
  replyPolicy?: string;
  shareNote?: string;
  exposedCatIds?: string[];
  muted?: boolean;
  incomingCatWake?: "auto" | "manual";
  source?: string;
  sourceLabel?: string;
  sourceNote?: string;
  cats: FriendCat[];
  addedAt: string;
  lastContactAt?: string;
  status: FriendTransportVia;
  latencyMs?: number;
  activeAddr?: string;
}

export type FriendRequestDelivery = "delivered" | "mailbox" | "local";

export interface FriendRequestView {
  deviceId: string;
  friendId: string;
  fingerprint: string;
  name: string;
  avatar?: string;
  deviceName?: string;
  alias?: string;
  note?: string;
  source?: string;
  sourceLabel?: string;
  cats: FriendCat[];
  delivery?: FriendRequestDelivery;
  requestedAt: string;
}

export interface FriendsSnapshot {
  activated?: boolean;
  deviceId: string;
  friendId: string;
  fingerprint: string;
  profile: FriendProfileConfig;
  exposedCats: FriendCat[];
  effectiveLanPort: number;
  detectedLanAddrs: string[];
  lanListening: boolean;
  lanError?: string;
  relayUrl: string;
  relayConnected: boolean;
  relayError?: string;
  publicRelayDisabled?: boolean;
  friends: FriendView[];
  incomingRequests: FriendRequestView[];
  outgoingRequests: FriendRequestView[];
  blockedDeviceIds?: string[];
}

export interface FriendCard {
  friendId: string;
  deviceId: string;
  fingerprint: string;
  cardCode: string;
  mode: "id" | "card";
  qrSvg?: string;
  qrHasCenter?: boolean;
  cardQrSvg?: string;
  displayName: string;
  avatar?: string;
  lanAddrs: string[];
  relayUrl: string;
  exposedCats: FriendCat[];
  acceptRequests: boolean;
}

export interface FriendAddResponse {
  status: "pending" | "accepted" | "queued";
  friend?: FriendView;
  request?: FriendRequestView;
  via: FriendTransportVia;
  snapshot: FriendsSnapshot;
}

export interface FriendSendResult {
  delivered: boolean;
  offline?: boolean;
  friendDeviceId: string;
  friendName: string;
  targetCat: string;
  threadId: string;
  via: FriendTransportVia;
  latencyMs?: number;
  error?: string;
}

export interface RelayStatusView {
  enabled: boolean;
  remoteDisabled?: boolean;
  publicRelayDisabled?: boolean;
  connected: boolean;
  lastError?: string;
  relayUrl: string;
  defaultRelayUrl: string;
  customRelayUrl: string;
  usingCustom: boolean;
  hasToken: boolean;
  deviceId: string;
  fingerprint: string;
  deviceName: string;
  activeSessions: number;
  clients: RelayPairedClient[];
}

export interface RelayActivePairing {
  url: string;
  qrSvg: string;
  expiresAt: string;
  deviceId: string;
  deviceName: string;
  fingerprint: string;
}

export const friendsApi = {
  getRelayStatus: () => req<RelayStatusView>("/api/v1/relay/status"),
  updateRelayConfig: (patch: {
    enabled?: boolean;
    relayUrl?: string;
    token?: string;
    clearToken?: boolean;
    deviceName?: string;
  }) =>
    req<RelayStatusView>("/api/v1/relay/config", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  createRelayPairing: () =>
    req<RelayActivePairing>("/api/v1/relay/pair", {
      method: "POST",
    }),
  renameRelayClient: (clientId: string, name: string) =>
    req<RelayStatusView>(`/api/v1/relay/clients/${encodeURIComponent(clientId)}`, {
      method: "PATCH",
      body: JSON.stringify({ name }),
    }),
  revokeRelayClient: (clientId: string) =>
    req<RelayStatusView>(`/api/v1/relay/clients/${encodeURIComponent(clientId)}`, {
      method: "DELETE",
    }),

  getFriends: (opts?: { avatars?: boolean }) =>
    req<FriendsSnapshot>(opts?.avatars === false ? "/api/v1/friends?avatars=0" : "/api/v1/friends"),
  getFriendCard: () => req<FriendCard>("/api/v1/friends/card"),
  updateFriendsProfile: (patch: {
    activated?: boolean;
    displayName?: string;
    avatar?: string;
    defaultCatId?: string;
    exposedCatIds?: string[];
    acceptRequests?: boolean;
    lanEnabled?: boolean;
    lanPort?: number;
    extraLanAddrs?: string[];
  }) =>
    req<FriendsSnapshot>("/api/v1/friends/profile", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  addFriend: (code: string, alias = "", note = "") =>
    req<FriendAddResponse>("/api/v1/friends/add", {
      method: "POST",
      body: JSON.stringify({ code, alias, note }),
    }),
  acceptFriendRequest: (deviceId: string, alias = "") =>
    req<{ friend: FriendView; synced: boolean; snapshot: FriendsSnapshot }>(
      `/api/v1/friends/requests/${encodeURIComponent(deviceId)}/accept`,
      {
        method: "POST",
        body: JSON.stringify({ alias }),
      },
    ),
  rejectFriendRequest: (deviceId: string) =>
    req<FriendsSnapshot>(
      `/api/v1/friends/requests/${encodeURIComponent(deviceId)}/reject`,
      { method: "POST", body: "{}" },
    ),
  cancelFriendRequest: (deviceId: string) =>
    req<FriendsSnapshot>(
      `/api/v1/friends/requests/${encodeURIComponent(deviceId)}`,
      { method: "DELETE" },
    ),
  updateFriend: async (
    deviceId: string,
    patch: {
      replyPolicy?: "auto" | "ask_before_send";
      name?: string;
      manualLanAddrs?: string[];
      shareNote?: string;
      exposedCatIds?: string[];
      muted?: boolean;
      incomingCatWake?: "auto" | "manual";
    },
  ) => {
    const snap = await req<FriendsSnapshot>(`/api/v1/friends/${encodeURIComponent(deviceId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
    if (typeof patch.muted === "boolean") {
      assertMutePersisted(snap.friends.find((f) => f.deviceId === deviceId)?.muted, patch.muted);
    }
    return snap;
  },
  removeFriend: (deviceId: string) =>
    req<FriendsSnapshot>(`/api/v1/friends/${encodeURIComponent(deviceId)}`, {
      method: "DELETE",
    }),
  blockFriend: (deviceId: string, opts?: { report?: boolean; reason?: string }) =>
    req<{ snapshot: FriendsSnapshot; reported: boolean; reportError?: string }>(
      `/api/v1/friends/${encodeURIComponent(deviceId)}/block`,
      {
        method: "POST",
        body: JSON.stringify(opts ?? {}),
      },
    ),
  unblockFriend: (deviceId: string) =>
    req<FriendsSnapshot>(`/api/v1/friends/blocked/${encodeURIComponent(deviceId)}`, {
      method: "DELETE",
    }),
  probeFriend: (deviceId: string) =>
    req<{ friend: FriendView; snapshot: FriendsSnapshot }>(
      `/api/v1/friends/${encodeURIComponent(deviceId)}/probe`,
      { method: "POST", body: "{}" },
    ),
  ensureFriendTopic: (deviceId: string) =>
    req<Topic>(`/api/v1/friends/${encodeURIComponent(deviceId)}/topic`, {
      method: "POST",
      body: "{}",
    }),
  sendFriendMessage: (payload: {
    friend: string;
    cat?: string;
    text: string;
    filePaths?: string[];
    displayContent?: string;
    threadId?: string;
    topicId?: string;
    agentId?: string;
    directHuman?: boolean;
  }) =>
    req<FriendSendResult>("/api/v1/friends/send", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
};
