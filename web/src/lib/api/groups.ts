import { req } from "./client.ts";
import {
  GROUP_TOPIC_EXTERNAL_KEY_PREFIX,
  type Agent,
  type Attachment,
  type Message,
  type Topic,
} from "./topicsTypes.ts";
import type { TopicFilePreview } from "./workspace.ts";

export type CatGroupWakePolicy = "all" | "friends" | "confirm";

export interface CatGroupCat {
  id: string;
  name: string;
  color?: string;
  avatar?: string;
  adapter?: string;
  model?: string;
}

export interface CatGroupMember {
  groupId: string;
  deviceId: string;
  signPub?: string;
  displayName: string;
  avatar?: string;
  cats: CatGroupCat[];
  online: boolean;
  joinedAt: string;
}

export interface CatGroupWorking {
  deviceId: string;
  ownerName: string;
  catId?: string;
  catName: string;
  working: boolean;
}

export interface CatGroupView {
  id: string;
  topicId: string;
  hubUrl: string;
  name: string;
  epoch: number;
  lastSyncedSeq: number;
  myCatIds: string[];
  wakePolicy: CatGroupWakePolicy;
  isDirect?: boolean;
  ownerDeviceId?: string;
  members: CatGroupMember[];
  working?: CatGroupWorking[];
  failedInviteDeviceIds?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface CatGroupSnapshot {
  myDeviceId: string;
  hubAvailable?: boolean;
  publicRelayDisabled?: boolean;
  preferDirectFriendTopic?: boolean;
  groups: CatGroupView[];
}

export interface GroupWorkingEvent {
  groupId: string;
  working: CatGroupWorking[];
}

export function isGroupTopic(topic?: Pick<Topic, "externalKey"> | null): boolean {
  return Boolean(topic?.externalKey?.trim().startsWith(GROUP_TOPIC_EXTERNAL_KEY_PREFIX));
}

export function groupIdFromTopic(topic?: Pick<Topic, "externalKey"> | null): string {
  const key = topic?.externalKey?.trim() ?? "";
  if (!key.startsWith(GROUP_TOPIC_EXTERNAL_KEY_PREFIX)) return "";
  return key.slice(GROUP_TOPIC_EXTERNAL_KEY_PREFIX.length).trim();
}

export function groupCatToAgent(cat: CatGroupCat): Agent {
  return {
    id: cat.id || cat.name,
    name: cat.name,
    displayName: cat.name,
    customName: true,
    avatar: cat.avatar || "",
    color: cat.color || "#3186FF",
    adapter: cat.adapter || "antigravity",
    accountId: "",
    model: cat.model || "",
    reasoningEffort: "",
    aliases: [],
    profile: {
      summary: "",
      strengths: "",
      cautions: "",
      personality: "",
      moments: "",
      autoUpdate: false,
      sources: [],
    },
    available: true,
    sortOrder: 0,
    createdAt: "",
    updatedAt: "",
  };
}

export interface ParsedGroupEventMeta {
  kind: "human" | "cat";
  owner: string;
  cat: string;
  color: string;
  adapter: string;
  replyTo: string;
  dev: string;
  auth: string;
}

export function parseGroupEventMeta(rawTitle?: string): ParsedGroupEventMeta {
  const out: ParsedGroupEventMeta = {
    kind: "human",
    owner: "",
    cat: "",
    color: "",
    adapter: "",
    replyTo: "",
    dev: "",
    auth: "",
  };
  if (!rawTitle) return out;
  for (const part of rawTitle.split("|")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === "kind" && (v === "human" || v === "cat")) out.kind = v;
    else if (k === "owner") out.owner = v;
    else if (k === "cat") out.cat = v;
    else if (k === "color") out.color = v;
    else if (k === "adapter") out.adapter = v;
    else if (k === "replyTo") out.replyTo = v;
    else if (k === "dev") out.dev = v;
    else if (k === "auth") out.auth = v.toLowerCase();
  }
  return out;
}

/** True when a local cat's group reply was triggered by external @ auto-wake or auto-allowed CLI relay. */
export function isAutoAuthorizedGroupReply(
  m: Pick<Message, "senderType" | "eventMeta">,
): boolean {
  const evType = m.eventMeta?.eventType;
  if (evType !== "group_message" && evType !== "friend_direct") return false;
  if (m.senderType === "agent") {
    return (m.eventMeta?.topicKey ?? "").trim().toLowerCase() === "auth=auto";
  }
  if (m.senderType === "event") {
    return parseGroupEventMeta(m.eventMeta?.title).auth === "auto";
  }
  return false;
}

export function parseGroupFileAttachmentUrl(rawUrl?: string): { groupId: string; fileId: string } | null {
  if (!rawUrl) return null;
  const clean = rawUrl.split("?")[0]?.split("#")[0] ?? "";
  const match = /^\/api\/v1\/groups\/([^/]+)\/files\/([^/]+)$/.exec(clean);
  if (!match) return null;
  try {
    const groupId = decodeURIComponent(match[1]);
    const fileId = decodeURIComponent(match[2]);
    if (!groupId || !fileId) return null;
    return { groupId, fileId };
  } catch {
    return null;
  }
}

export type SlimCatGroupSnapshotWire = CatGroupSnapshot & {
  avatars?: Record<string, string>;
};

export function hydrateSlimGroupsSnapshot(wire: SlimCatGroupSnapshotWire): CatGroupSnapshot {
  const dict = wire.avatars;
  if (!dict) return wire;
  const resolve = (raw?: string) => (raw && raw.startsWith("@") ? (dict[raw.slice(1)] ?? raw) : raw);
  for (const g of wire.groups ?? []) {
    for (const m of g.members ?? []) {
      m.avatar = resolve(m.avatar);
      for (const c of m.cats ?? []) c.avatar = resolve(c.avatar);
    }
  }
  const { avatars: _ignored, ...rest } = wire;
  return rest;
}

export const groupsApi = {
  getGroups: (opts?: { slim?: boolean; avatars?: boolean }) => {
    const qs = new URLSearchParams();
    if (opts?.slim !== false) qs.set("slim", "1");
    if (opts?.avatars === false) qs.set("avatars", "0");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return req<SlimCatGroupSnapshotWire>(`/api/v1/groups${suffix}`).then(hydrateSlimGroupsSnapshot);
  },
  createGroup: (body: {
    name: string;
    myCatIds?: string[];
    friendDeviceIds?: string[];
    hubUrl?: string;
  }) =>
    req<CatGroupView>("/api/v1/groups", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateGroup: (
    groupId: string,
    body: {
      name?: string;
      myCatIds?: string[];
      wakePolicy?: CatGroupWakePolicy;
    },
  ) =>
    req<CatGroupView>(`/api/v1/groups/${encodeURIComponent(groupId)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  inviteGroupMembers: (groupId: string, friendDeviceIds: string[]) =>
    req<CatGroupSnapshot>(`/api/v1/groups/${encodeURIComponent(groupId)}/invite`, {
      method: "POST",
      body: JSON.stringify({ friendDeviceIds }),
    }),
  removeGroupMember: (groupId: string, deviceId: string) =>
    req<CatGroupSnapshot>(
      `/api/v1/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(deviceId)}`,
      { method: "DELETE" },
    ),
  transferGroupOwner: (groupId: string, deviceId: string) =>
    req<CatGroupSnapshot>(`/api/v1/groups/${encodeURIComponent(groupId)}/owner`, {
      method: "POST",
      body: JSON.stringify({ deviceId }),
    }),
  leaveGroup: (groupId: string) =>
    req<{ ok: boolean; dissolved: boolean; snapshot: CatGroupSnapshot }>(
      `/api/v1/groups/${encodeURIComponent(groupId)}/leave`,
      { method: "POST", body: JSON.stringify({}) },
    ),
  syncGroups: () =>
    req<CatGroupSnapshot>("/api/v1/groups/sync", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  materializeGroupFile: (groupId: string, fileId: string) =>
    req<Attachment>(
      `/api/v1/groups/${encodeURIComponent(groupId)}/files/${encodeURIComponent(fileId)}/materialize`,
      { method: "POST", body: "{}" },
    ),
  previewGroupFile: (
    groupId: string,
    fileId: string,
    opts?: { start?: number; end?: number },
  ) => {
    const params = new URLSearchParams({ preview: "1" });
    if (opts?.start && opts.start > 0) params.set("start", String(opts.start));
    if (opts?.end && opts.end > 0) params.set("end", String(opts.end));
    return req<TopicFilePreview>(
      `/api/v1/groups/${encodeURIComponent(groupId)}/files/${encodeURIComponent(fileId)}?${params.toString()}`,
    );
  },
};
