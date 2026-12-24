import { groupCatToAgent, type Agent, type CatGroupMember, type CatGroupView } from "./api.ts";

export const GROUP_REMOTE_CAT_ID_PREFIX = "group-cat:";

export function isGroupRemoteCatAgent(agent: Pick<Agent, "id">): boolean {
  return agent.id.startsWith(GROUP_REMOTE_CAT_ID_PREFIX);
}

/**
 * Returns a collision-free @-mention owner tag for each member deviceId, mirroring backend
 * `store.ResolveCatGroupMemberOwnerTags`:
 * - Unambiguous display names stay clean (e.g. "刘政东").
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

/**
 * Builds the scoped Agent list for a Cat Group composer:
 * - Includes ONLY local agents explicitly brought into this group (`group.myCatIds`).
 * - Includes remote group members' exposed cats using `@ownerTag/cat` handles.
 * - Sets `customName: true` on ALL group entries and emits ONLY tokens accepted by backend
 *   `ParseGroupMentions`, so same-name cats across members (e.g. my "斑斑" vs peer's "斑斑")
 *   never silently fall back to ambiguous bare `@斑斑` or leak host-only preset aliases.
 */
export function buildGroupComposerAgents(
  group: CatGroupView,
  myDeviceId: string,
  localAgents: readonly Agent[],
): Agent[] {
  const myCatSet = new Set(group.myCatIds.map((id) => id.trim()).filter(Boolean));
  const localById = new Map(localAgents.map((a) => [a.id, a]));
  const ownerTags = resolveGroupMemberOwnerTags(group.members);

  // Count cat names across all group members to detect cross-member ambiguity.
  const catFreq = new Map<string, number>();
  const countName = (raw: string) => {
    const key = raw.trim().toLowerCase();
    if (!key) return;
    catFreq.set(key, (catFreq.get(key) ?? 0) + 1);
  };

  const myOwner = ownerTags.get(myDeviceId.trim()) ?? "";

  const localIncluded: Agent[] = [];
  for (const ag of localAgents) {
    if (!myCatSet.has(ag.id)) continue;
    localIncluded.push(ag);
    countName(ag.displayName || ag.name);
  }

  for (const m of group.members) {
    if (m.deviceId === myDeviceId) continue;
    for (const c of m.cats) {
      countName(c.name);
    }
  }

  const out: Agent[] = [];

  for (const ag of localIncluded) {
    const catName = (ag.displayName || ag.name).trim();
    if (!catName) continue;
    const isUnique = (catFreq.get(catName.toLowerCase()) ?? 0) <= 1;
    const variants = catName.includes(" ") ? [catName, catName.replace(/\s+/g, "-")] : [catName];
    const aliases = new Set<string>();
    for (const v of variants) {
      if (myOwner) {
        aliases.add(`${myOwner}/${v}`);
        aliases.add(`${myOwner}·${v}`);
      }
      if (isUnique) {
        aliases.add(v);
      }
    }
    const handle =
      !isUnique && myOwner
        ? `${myOwner}/${variants[variants.length - 1]}`
        : variants[variants.length - 1];
    aliases.delete(handle);
    out.push({
      ...ag,
      name: handle,
      displayName: !isUnique && myOwner ? `${myOwner} · ${catName}` : catName,
      customName: true,
      aliases: Array.from(aliases),
    });
  }

  for (const m of group.members) {
    if (m.deviceId === myDeviceId) continue;
    const owner = ownerTags.get(m.deviceId.trim()) ?? ((m.displayName || "").trim() || m.deviceId.slice(0, 8));
    for (const c of m.cats) {
      const catName = c.name.trim();
      if (!catName) continue;
      const base = groupCatToAgent(c);
      const isUnique = (catFreq.get(catName.toLowerCase()) ?? 0) <= 1;
      const variants = catName.includes(" ") ? [catName, catName.replace(/\s+/g, "-")] : [catName];
      const handle = owner ? `${owner}/${variants[variants.length - 1]}` : variants[variants.length - 1];
      const aliases = new Set<string>();
      for (const v of variants) {
        if (owner) {
          aliases.add(`${owner}/${v}`);
          aliases.add(`${owner}·${v}`);
        }
        if (isUnique) {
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
 * - Includes all active group cats (local + remote) from `buildGroupComposerAgents` so
 *   `@Owner/Cat`, `@Owner·Cat`, hyphenated space variants, and unambiguous bare `@Cat`
 *   mentions render as avatar chips matching Composer pills.
 * - Also preserves non-colliding local agents (e.g. a local cat previously in the group)
 *   without ever shadowing active group cats.
 */
export function buildGroupTimelineMentionAgents(
  group: CatGroupView,
  myDeviceId: string,
  localAgents: readonly Agent[],
): Agent[] {
  const scoped = buildGroupComposerAgents(group, myDeviceId, localAgents);
  const includedIds = new Set(scoped.map((a) => a.id));
  const claimedBareNames = new Set<string>();
  for (const m of group.members) {
    for (const c of m.cats) {
      const cname = c.name.trim().toLowerCase();
      if (!cname) continue;
      claimedBareNames.add(cname);
      if (cname.includes(" ")) claimedBareNames.add(cname.replace(/\s+/g, "-"));
    }
  }
  const ownerTags = resolveGroupMemberOwnerTags(group.members);
  const myOwner = ownerTags.get(myDeviceId.trim()) ?? "";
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

  return extra.length > 0 ? [...scoped, ...extra] : scoped;
}
