import type { CatGroupView, FriendView } from "./api";

export interface WorkShareContextProps {
  friends?: readonly FriendView[];
  catGroups?: readonly CatGroupView[];
  myDeviceId?: string;
  catGroupsHubAvailable?: boolean;
  onJumpToTopic?: (topicId: string, messageId?: string) => void;
}

export interface WorkShareTarget {
  key: string;
  kind: "friend" | "group";
  id: string;
  name: string;
  avatar?: string;
  seed: string;
  subtitle: string;
  online: boolean;
  /** True when sending to a friend routes via a 2-person cat group (offline-tolerant). */
  offlineTolerant: boolean;
}

/**
 * Builds deduplicated friend & cat-group share targets.
 * Pure 2-person direct cat groups that mirror an existing confirmed friend are folded
 * into that friend entry (matching ADR 020/021) so the same person is never listed twice.
 */
export function buildWorkShareTargets(
  friends: readonly FriendView[],
  groups: readonly CatGroupView[],
  myDeviceId: string,
  hubAvailable: boolean,
): { friends: WorkShareTarget[]; groups: WorkShareTarget[] } {
  const friendById = new Map(friends.map((f) => [f.deviceId, f]));
  const directPairGroupIds = new Set<string>();
  const friendHasDirectGroup = new Set<string>();

  if (myDeviceId) {
    for (const g of groups) {
      const uniqueIds = Array.from(new Set(g.members.map((m) => m.deviceId).filter(Boolean)));
      if (uniqueIds.length === 2 && uniqueIds.includes(myDeviceId)) {
        const peerId = uniqueIds.find((id) => id !== myDeviceId);
        if (peerId && friendById.has(peerId)) {
          directPairGroupIds.add(g.id);
          friendHasDirectGroup.add(peerId);
        }
      }
    }
  }

  const friendTargets: WorkShareTarget[] = friends.map((f) => {
    const offlineTolerant = hubAvailable || friendHasDirectGroup.has(f.deviceId);
    const online = f.status !== "offline";
    const subtitle =
      f.status === "lan"
        ? "lan"
        : f.status === "relay"
          ? "relay"
          : offlineTolerant
            ? "offline_queued"
            : "offline";
    return {
      key: `friend:${f.deviceId}`,
      kind: "friend",
      id: f.deviceId,
      name: f.name,
      avatar: f.avatar,
      seed: f.deviceId,
      subtitle,
      online,
      offlineTolerant,
    };
  });

  const groupTargets: WorkShareTarget[] = groups
    .filter((g) => !directPairGroupIds.has(g.id))
    .map((g) => ({
      key: `group:${g.id}`,
      kind: "group",
      id: g.id,
      name: g.name,
      seed: g.id,
      subtitle: String(g.members.length),
      online: g.members.some((m) => m.deviceId !== myDeviceId && m.online),
      offlineTolerant: true,
    }));

  return { friends: friendTargets, groups: groupTargets };
}

export function filterWorkShareTargets(
  targets: readonly WorkShareTarget[],
  rawQuery: string,
): WorkShareTarget[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return Array.from(targets);
  return targets.filter(
    (t) => t.name.toLowerCase().includes(q) || t.id.toLowerCase().includes(q),
  );
}
