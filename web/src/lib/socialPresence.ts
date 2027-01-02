import type { CatGroupMember, FriendView } from "./api.ts";

// Keep each tier in snapshot order. Never reorder the shared snapshot itself.
function onlineFirst<T>(items: readonly T[], isOnline: (item: T) => boolean): T[] {
  const online: T[] = [];
  const offline: T[] = [];
  for (const item of items) {
    (isOnline(item) ? online : offline).push(item);
  }
  return online.concat(offline);
}

export function friendsOnlineFirst(friends: readonly FriendView[]): FriendView[] {
  return onlineFirst(friends, (friend) => friend.status !== "offline");
}

export function groupMembersOnlineFirst(members: readonly CatGroupMember[], myDeviceId: string): CatGroupMember[] {
  return onlineFirst(members, (member) => member.online || member.deviceId === myDeviceId);
}
