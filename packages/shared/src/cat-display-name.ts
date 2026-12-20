export interface CatDisplayNameData {
  readonly displayName: string;
  readonly nickname?: string;
  readonly variantLabel?: string;
}

const compactLabel = (text: string) => text.replace(/[\s·・]/g, '').toLowerCase();

/**
 * Label for the always-on teammate roster (L0 compiler and SystemPromptBuilder).
 * You and the cats address each other by nickname, so the nickname stays next to
 * a variant label; otherwise "烁烁" cannot be resolved from the roster. It is left
 * out when the label already carries it (e.g. "俄罗斯蓝猫 鲸鲸"), or when the same
 * roster shows the family's own row with that name (`familyLabels`, e.g. "暹罗猫/烁烁").
 */
export function formatRosterLabel(cat: CatDisplayNameData, familyLabels?: ReadonlySet<string>): string {
  const variantLabel = cat.variantLabel?.trim();
  const base = variantLabel ? `${cat.displayName} ${variantLabel}` : cat.displayName;
  const nickname = cat.nickname?.trim();
  if (!nickname || compactLabel(base).includes(compactLabel(nickname))) return base;
  const familyLabel = `${cat.displayName}/${nickname}`;
  return variantLabel && familyLabels?.has(familyLabel) ? base : `${base}/${nickname}`;
}

/** Family rows ("暹罗猫/烁烁") a roster already shows, so its variants need not repeat the name. */
export function collectRosterFamilyLabels(cats: Iterable<CatDisplayNameData>): Set<string> {
  const labels = new Set<string>();
  for (const cat of cats) {
    if (!cat.variantLabel?.trim()) labels.add(formatRosterLabel(cat));
  }
  return labels;
}

/** Format one runtime member consistently across API and Web human-facing surfaces. */
export function formatCatDisplayName(cat: CatDisplayNameData): string {
  const displayName = cat.displayName.trim();
  const variantLabel = cat.variantLabel?.trim();
  if (!variantLabel || displayName.toLowerCase().includes(variantLabel.toLowerCase())) return displayName;
  return `${displayName}（${variantLabel}）`;
}

interface BreedMentionMember {
  readonly breedId?: string;
  readonly displayName: string;
  readonly breedDisplayName?: string;
}

interface BreedMentionGroup<T> {
  readonly displayName: string;
  readonly members: T[];
}

interface ModelFamilyMentionMember {
  readonly defaultModel?: string;
}

/**
 * Model family key (vendor prefix) of a member's defaultModel — the leading
 * alphabetic run of the segment after the last `/`, lowercased. Covers bare
 * names (glm-5.3), scoped carriers (custom_provider:zhipu-ai-coding-plan/glm-5.3),
 * vendor-prefixed routes (minimax/DeepSeek-Flash → deepseek) and human-readable
 * labels (Gemini 3.1 Pro (High) → gemini). Same family can span breeds and
 * tools; a family grouping must never depend on the serving carrier.
 */
export function extractModelFamily(model: string | undefined | null): string | undefined {
  if (!model) return undefined;
  const segment = model
    .slice(model.lastIndexOf('/') + 1)
    .trim()
    .toLowerCase();
  const match = /^([a-z]{2,})/.exec(segment);
  return match ? match[1] : undefined;
}

/** Group members by model family for @全体{family}猫 group mentions. */
export function collectModelFamilyMentionGroups<T extends ModelFamilyMentionMember>(
  cats: readonly T[],
): Map<string, T[]> {
  const byFamily = new Map<string, T[]>();
  for (const cat of cats) {
    const family = extractModelFamily(cat.defaultModel);
    if (!family) continue;
    const members = byFamily.get(family);
    if (members) members.push(cat);
    else byFamily.set(family, [cat]);
  }
  return byFamily;
}

/** Human-facing breed names can be shared by multiple configured breed IDs. */
export function collectBreedMentionGroups<T extends BreedMentionMember>(cats: readonly T[]) {
  const byBreedId = new Map<string, BreedMentionGroup<T>>();
  for (const cat of cats) {
    if (!cat.breedId) continue;
    const group = byBreedId.get(cat.breedId);
    if (group) {
      group.members.push(cat);
    } else {
      byBreedId.set(cat.breedId, { displayName: cat.breedDisplayName ?? cat.displayName, members: [cat] });
    }
  }

  const byDisplayName = new Map<string, BreedMentionGroup<T>>();
  for (const { displayName, members } of byBreedId.values()) {
    const key = displayName.toLowerCase();
    const group = byDisplayName.get(key);
    if (group) {
      group.members.push(...members);
    } else {
      byDisplayName.set(key, { displayName, members: [...members] });
    }
  }

  return { byBreedId, byDisplayName };
}
