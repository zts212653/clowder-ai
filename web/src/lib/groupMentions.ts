import { groupCatToAgent, type Agent, type CatGroupMember, type CatGroupView } from "./api.ts";
import { ALL_GROUP_MENTION_TOKENS } from "./composerHighlight.ts";
import { groupMembersOnlineFirst } from "./socialPresence.ts";

export const GROUP_REMOTE_CAT_ID_PREFIX = "group-cat:";
export const GROUP_HUMAN_ID_PREFIX = "group-human:";
export const GROUP_HUMAN_SELF_ID_PREFIX = "group-human-self:";

export function isGroupRemoteCatAgent(agent: Pick<Agent, "id">): boolean {
  return agent.id.startsWith(GROUP_REMOTE_CAT_ID_PREFIX);
}

export function isGroupHumanAgent(agent: Pick<Agent, "id">): boolean {
  return (
    agent.id.startsWith(GROUP_HUMAN_ID_PREFIX) ||
    agent.id.startsWith(GROUP_HUMAN_SELF_ID_PREFIX)
  );
}

export function isGroupSelfHumanAgent(agent: Pick<Agent, "id">): boolean {
  return agent.id.startsWith(GROUP_HUMAN_SELF_ID_PREFIX);
}

/**
 * Formats a collision-free `@ownerTag` mention handle for a human group member
 * (replacing internal spaces with `-` for clean token entry while keeping the spaced
 * display name as an alias).
 */
export function formatGroupHumanMentionHandle(ownerTag: string): string {
  const trimmed = ownerTag.trim();
  if (!trimmed) return "";
  return trimmed.includes(" ") ? trimmed.replace(/\s+/g, "-") : trimmed;
}

/**
 * Returns a collision-free @-mention owner tag for each member deviceId, mirroring backend
 * `store.ResolveCatGroupMemberOwnerTags`:
 * - Unambiguous display names stay clean (e.g. "小明").
 * - Duplicate display names across distinct devices (e.g. two hosts still named "我的猫咖")
 *   receive a deterministic 4-char device suffix ("我的猫咖-121d").
 */
export function resolveGroupMemberOwnerTags(members: readonly CatGroupMember[]): Map<string, string> {
  const baseByDevice = new Map<string, string>();
  const freq = new Map<string, number>();
  for (const m of members) {
    const dev = m.deviceId.trim();
    if (!dev || baseByDevice.has(dev)) continue;
    const base = (m.displayName || "").trim() || dev.slice(0, 8);
    baseByDevice.set(dev, base);
    const key = base.toLowerCase();
    freq.set(key, (freq.get(key) ?? 0) + 1);
  }
  const out = new Map<string, string>();
  for (const [dev, base] of baseByDevice) {
    if ((freq.get(base.toLowerCase()) ?? 0) > 1) {
      out.set(dev, `${base}-${dev.slice(0, 4)}`);
    } else {
      out.set(dev, base);
    }
  }
  return out;
}

function buildGroupHumanAgent(
  member: CatGroupMember,
  ownerTag: string,
  isSelf: boolean,
): Agent {
  const handle = formatGroupHumanMentionHandle(ownerTag);
  const aliases = handle !== ownerTag ? [ownerTag] : [];
  return {
    id: `${isSelf ? GROUP_HUMAN_SELF_ID_PREFIX : GROUP_HUMAN_ID_PREFIX}${member.deviceId}`,
    name: handle,
    displayName: ownerTag,
    customName: true,
    avatar: member.avatar || "",
    color: "",
    adapter: "claude",
    accountId: "",
    model: member.online || isSelf ? "online" : "offline",
    reasoningEffort: "",
    aliases,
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
    createdAt: member.joinedAt || "",
    updatedAt: "",
  };
}

function collectGroupHumanReservedNames(
  members: readonly CatGroupMember[],
  ownerTags: ReadonlyMap<string, string>,
): Set<string> {
  const names = new Set<string>();
  for (const m of members) {
    const owner = (ownerTags.get(m.deviceId.trim()) ?? m.displayName ?? "").trim();
    if (!owner) continue;
    names.add(owner.toLowerCase());
    if (owner.includes(" ")) {
      names.add(owner.replace(/\s+/g, "-").toLowerCase());
    }
  }
  // Always reserve broadcast keywords across all room types (including 1:1 chats) so cats
  // named "所有人"/"all"/"全体"/"everyone" drop bare @ aliases and require @Owner/Cat.
  for (const tok of ALL_GROUP_MENTION_TOKENS) names.add(tok);
  return names;
}

/**
 * Builds the scoped Agent list for a Cat Group composer:
 * - In multi-person groups (`!group.isDirect`), includes remote human members first so users
 *   can `@` humans (notify-only, never waking cats).
 * - Includes ONLY local agents explicitly brought into this group (`group.myCatIds`).
 * - Includes remote group members' exposed cats using `@ownerTag/cat` handles.
 * - Mirrors backend `ParseGroupMentionsForRoom` collision rules: if a cat name collides with
 *   another cat OR with any human ownerTag / `@all`, bare `@cat` is dropped in favor of `@owner/cat`.
 */
export function buildGroupComposerAgents(
  group: CatGroupView,
  myDeviceId: string,
  localAgents: readonly Agent[],
): Agent[] {
  const myId = myDeviceId.trim();
  return buildScopedAgents(group, myId, localAgents, groupMembersOnlineFirst(group.members, myId));
}

function buildScopedAgents(
  group: CatGroupView,
  myId: string,
  localAgents: readonly Agent[],
  displayMembers: readonly CatGroupMember[],
): Agent[] {
  const isDirect = Boolean(group.isDirect);
  const myCatSet = new Set(group.myCatIds.map((id) => id.trim()).filter(Boolean));
  const localById = new Map(localAgents.map((a) => [a.id, a]));
  const ownerTags = resolveGroupMemberOwnerTags(group.members);
  const reservedBareNames = collectGroupHumanReservedNames(group.members, ownerTags);

  // Count cat names across all group members to detect cross-member ambiguity.
  const catFreq = new Map<string, number>();
  const countName = (raw: string) => {
    const key = raw.trim().toLowerCase();
    if (!key) return;
    catFreq.set(key, (catFreq.get(key) ?? 0) + 1);
  };

  const myOwner = ownerTags.get(myId) ?? "";

  const localIncluded: Agent[] = [];
  for (const ag of localAgents) {
    if (!myCatSet.has(ag.id)) continue;
    localIncluded.push(ag);
    countName(ag.displayName || ag.name);
  }

  for (const m of group.members) {
    if (m.deviceId === myId) continue;
    for (const c of m.cats) {
      countName(c.name);
    }
  }

  const out: Agent[] = [];

  if (!isDirect) {
    for (const m of displayMembers) {
      const dev = m.deviceId.trim();
      if (!dev || dev === myId) continue;
      const owner = ownerTags.get(dev) ?? ((m.displayName || "").trim() || dev.slice(0, 8));
      if (!owner) continue;
      out.push(buildGroupHumanAgent(m, owner, false));
    }
  }

  for (const ag of localIncluded) {
    const catName = (ag.displayName || ag.name).trim();
    if (!catName) continue;
    const variants = catName.includes(" ") ? [catName, catName.replace(/\s+/g, "-")] : [catName];
    const bareCollides =
      (catFreq.get(catName.toLowerCase()) ?? 0) > 1 ||
      variants.some((v) => reservedBareNames.has(v.toLowerCase()));
    const aliases = new Set<string>();
    for (const v of variants) {
      if (myOwner) {
        aliases.add(`${myOwner}/${v}`);
        aliases.add(`${myOwner}·${v}`);
      }
      if (!bareCollides) {
        aliases.add(v);
      }
    }
    const handle =
      bareCollides && myOwner
        ? `${myOwner}/${variants[variants.length - 1]}`
        : variants[variants.length - 1];
    aliases.delete(handle);
    out.push({
      ...ag,
      name: handle,
      displayName: bareCollides && myOwner ? `${myOwner} · ${catName}` : catName,
      customName: true,
      aliases: Array.from(aliases),
    });
  }

  for (const m of displayMembers) {
    if (m.deviceId === myId) continue;
    const owner = ownerTags.get(m.deviceId.trim()) ?? ((m.displayName || "").trim() || m.deviceId.slice(0, 8));
    for (const c of m.cats) {
      const catName = c.name.trim();
      if (!catName) continue;
      const base = groupCatToAgent(c);
      const variants = catName.includes(" ") ? [catName, catName.replace(/\s+/g, "-")] : [catName];
      const bareCollides =
        (catFreq.get(catName.toLowerCase()) ?? 0) > 1 ||
        variants.some((v) => reservedBareNames.has(v.toLowerCase()));
      const handle = owner ? `${owner}/${variants[variants.length - 1]}` : variants[variants.length - 1];
      const aliases = new Set<string>();
      for (const v of variants) {
        if (owner) {
          aliases.add(`${owner}/${v}`);
          aliases.add(`${owner}·${v}`);
        }
        if (!bareCollides) {
          aliases.add(v);
        }
      }
      aliases.delete(handle);
      const remoteId = `${GROUP_REMOTE_CAT_ID_PREFIX}${m.deviceId}:${c.id || catName}`;
      if (localById.has(remoteId)) continue;
      out.push({
        ...base,
        id: remoteId,
        name: handle,
        displayName: owner ? `${owner} · ${catName}` : catName,
        customName: true,
        aliases: Array.from(aliases),
      });
    }
  }

  return out;
}

/**
 * Builds the Agent list for rendering `@mention` chips in a Cat Group timeline:
 * - Includes ALL group human members (including self, marked with `GROUP_HUMAN_SELF_ID_PREFIX`
 *   so incoming `@me` chips render with gentle highlight) and all active group cats.
 * - Preserves non-colliding local agents (e.g. a local cat previously in the group)
 *   without ever shadowing active group humans or cats.
 */
export function buildGroupTimelineMentionAgents(
  group: CatGroupView,
  myDeviceId: string,
  localAgents: readonly Agent[],
): Agent[] {
  const myId = myDeviceId.trim();
  const scoped = buildScopedAgents(group, myId, localAgents, group.members);
  const includedIds = new Set(scoped.map((a) => a.id));
  const ownerTags = resolveGroupMemberOwnerTags(group.members);
  const myOwner = ownerTags.get(myId) ?? "";

  // Ensure every human member (including self, and peers in 1:1 chats) renders cleanly in timeline chips.
  const humanExtras: Agent[] = [];
  for (const m of group.members) {
    const dev = m.deviceId.trim();
    if (!dev) continue;
    const isSelf = dev === myId;
    const expectedId = `${isSelf ? GROUP_HUMAN_SELF_ID_PREFIX : GROUP_HUMAN_ID_PREFIX}${dev}`;
    if (includedIds.has(expectedId)) continue;
    const owner = ownerTags.get(dev) ?? ((m.displayName || "").trim() || dev.slice(0, 8));
    if (!owner) continue;
    includedIds.add(expectedId);
    humanExtras.push(buildGroupHumanAgent(m, owner, isSelf));
  }

  const claimedBareNames = collectGroupHumanReservedNames(group.members, ownerTags);
  for (const m of group.members) {
    for (const c of m.cats) {
      const cname = c.name.trim().toLowerCase();
      if (!cname) continue;
      claimedBareNames.add(cname);
      if (cname.includes(" ")) claimedBareNames.add(cname.replace(/\s+/g, "-"));
    }
  }

  const extra: Agent[] = [];
  for (const ag of localAgents) {
    if (includedIds.has(ag.id)) continue;
    const catName = (ag.displayName || ag.name).trim();
    if (!catName) continue;
    const variants = catName.includes(" ") ? [catName, catName.replace(/\s+/g, "-")] : [catName];
    const collidesBare = variants.some((v) => claimedBareNames.has(v.toLowerCase()));
    const aliases = new Set<string>();
    for (const v of variants) {
      if (myOwner) {
        aliases.add(`${myOwner}/${v}`);
        aliases.add(`${myOwner}·${v}`);
      }
      if (!collidesBare) {
        aliases.add(v);
      }
    }
    const handle =
      collidesBare && myOwner
        ? `${myOwner}/${variants[variants.length - 1]}`
        : variants[variants.length - 1];
    aliases.delete(handle);
    if (!collidesBare || myOwner) {
      extra.push({
        ...ag,
        name: handle,
        displayName: collidesBare && myOwner ? `${myOwner} · ${catName}` : catName,
        customName: true,
        aliases: Array.from(aliases),
      });
    }
  }

  return [...humanExtras, ...scoped, ...extra];
}
