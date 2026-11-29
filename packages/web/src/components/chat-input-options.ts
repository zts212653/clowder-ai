import type { PluginIconSpec, PluginMentionTarget } from '@cat-cafe/shared';
import type { CatData } from '@/hooks/useCatData';
import { formatCatDisplayName } from '@/lib/cat-display-name';
import { catColorVar } from '@/lib/cat-slug';
import { GROUP_MENTION_COLOR } from '@/lib/color-defaults';
import {
  buildMentionPickerView,
  extractPinyinTokens,
  type MentionCatSource,
  type MentionPickerView,
} from '@/lib/mention-picker-model';

export interface CatOption {
  id: string;
  label: string;
  desc: string;
  insert: string;
  color: string; // CSS color (var or hex) for inline style
  avatar: string;
  /** Group mention (e.g. @thread, @all) — renders group icon instead of cat avatar */
  isGroup?: boolean;
  /** F247 AC-C-4: Cloud cat (Remote MCP, no local CLI) — renders cloud tag badge */
  isCloud?: boolean;
  /** F247 AC-C-4: Human-readable provider label for cloud tag (e.g. "via ChatGPT Pro") */
  providerLabel?: string;
  isPlugin?: boolean;
  pluginIcon?: PluginIconSpec;
  /**
   * Other names the member answers to: its nickname and every mention alias. The label shows
   * the breed and model and the insert uses only the first alias, so without these "@小太阳"
   * found nobody even though every Sol variant is called 小太阳·砚砚.
   */
  searchTerms?: readonly string[];
}

/** Menu entries whose label, insert, id, pinyin or other names contain the typed fragment. */
export function filterMentionOptions(options: readonly CatOption[], filter: string): CatOption[] {
  if (!filter) return [...options];
  const lower = filter.toLowerCase();
  return options.filter((opt) => {
    if (
      opt.label.toLowerCase().includes(lower) ||
      opt.insert.toLowerCase().includes(lower) ||
      (opt.isPlugin ? opt.desc.toLowerCase().includes(lower) : opt.id.toLowerCase().includes(lower)) ||
      (opt.searchTerms ?? []).some((term) => term.toLowerCase().includes(lower))
    ) {
      return true;
    }
    const py = extractPinyinTokens([opt.label, ...(opt.searchTerms ?? [])].join(' '));
    return py.initials.some((token) => token.includes(lower)) || py.fulls.some((token) => token.startsWith(lower));
  });
}

/** Static group mention shortcuts — shown at top of autocomplete.
 *  Aligned with backend AgentRouter.parseGroupMentions patterns. */
const STATIC_GROUP_MENTIONS: CatOption[] = [
  {
    id: 'thread',
    label: '@thread',
    desc: '本帖全体参与猫猫',
    insert: '@thread ',
    color: GROUP_MENTION_COLOR,
    avatar: '',
    isGroup: true,
  },
  {
    id: 'all',
    label: '@all',
    desc: '全体猫猫',
    insert: '@all ',
    color: GROUP_MENTION_COLOR,
    avatar: '',
    isGroup: true,
  },
];

/** Build breed-scoped group mention options (e.g. @全体布偶猫) from cat data.
 *  Only generates options for breeds with 2+ available cats. */
function buildBreedGroupOptions(cats: CatData[]): CatOption[] {
  const breedMap = new Map<string, { displayName: string; color: string; count: number }>();
  for (const cat of cats) {
    if (!cat.breedId || !isAvailable(cat)) continue;
    const existing = breedMap.get(cat.breedId);
    if (existing) {
      existing.count++;
    } else {
      breedMap.set(cat.breedId, {
        displayName: cat.breedDisplayName ?? cat.displayName,
        color: catColorVar(cat.id, 'primary'),
        count: 1,
      });
    }
  }
  return [...breedMap.entries()]
    .filter(([, info]) => info.count >= 2)
    .map(([breedId, info]) => ({
      id: `breed:${breedId}`,
      label: `@全体${info.displayName}`,
      desc: `${info.displayName}全体 (${info.count}只)`,
      insert: `@全体${info.displayName} `,
      color: info.color,
      avatar: '',
      isGroup: true,
    }));
}

/** Build @mention autocomplete options from dynamic cat data.
 *  Filters out cats with no mentionPatterns (not routable via @mention). */
/** Format display label with optional variant disambiguation */
function formatCatLabel(cat: CatData): string {
  return `@${formatCatDisplayName(cat)}`;
}

function isAvailable(cat: CatData): boolean {
  return cat.roster?.available !== false;
}

/**
 * F247 AC-C-4: Cloud provider label map.
 * Key: provider prefix matched via startsWith. Value: human-readable label.
 * Extensible — add new cloud providers here when they join.
 */
const CLOUD_PROVIDER_LABELS: ReadonlyArray<[prefix: string, label: string]> = [
  ['openai-chatgpt-pro', 'via ChatGPT Pro'],
];

/** F247 AC-C-4: Detect cloud cat and return provider label, or undefined for local cats. */
function detectCloudProvider(cat: CatData): string | undefined {
  if (!cat.provider) return undefined;
  for (const [prefix, label] of CLOUD_PROVIDER_LABELS) {
    if (cat.provider.startsWith(prefix)) return label;
  }
  return undefined;
}

export function buildCatOptions(cats: CatData[], plugins: readonly PluginMentionTarget[] = []): CatOption[] {
  const breedGroups = buildBreedGroupOptions(cats);
  const individuals = cats
    .filter((cat) => cat.mentionPatterns.length > 0 && isAvailable(cat))
    .map((cat) => {
      const providerLabel = detectCloudProvider(cat);
      return {
        id: cat.id,
        label: formatCatLabel(cat),
        desc: cat.roleDescription,
        insert: `@${cat.mentionPatterns[0].replace(/^@/, '')} `,
        color: catColorVar(cat.id, 'primary'),
        avatar: cat.avatar,
        searchTerms: [...(cat.nickname ? [cat.nickname] : []), ...cat.mentionPatterns],
        ...(providerLabel ? { isCloud: true as const, providerLabel } : {}),
      };
    });
  // Group mentions (@thread, @all, @全体xx猫) are low-frequency — put them
  // at the bottom so individual cats occupy the prime visible slots.
  // Users can still reach groups via arrow-up or by typing the filter text.
  const pluginOptions = plugins.map((plugin) => ({
    id: plugin.id,
    label: `@${plugin.alias}`,
    desc: `插件 · ${plugin.displayName}`,
    insert: `@${plugin.alias} `,
    color: 'var(--cafe-text-secondary)',
    avatar: '',
    isPlugin: true,
    pluginIcon: plugin.icon ?? 'blocks',
  }));
  return [...individuals, ...pluginOptions, ...STATIC_GROUP_MENTIONS, ...breedGroups];
}

/** Build whisper target options from dynamic cat data.
 *  Includes ALL cats — whisper routing accepts any catId regardless of mentionPatterns. */
export function buildWhisperOptions(cats: CatData[]): CatOption[] {
  return cats.filter(isAvailable).map((cat) => ({
    id: cat.id,
    label: formatCatLabel(cat),
    desc: cat.roleDescription,
    insert: cat.mentionPatterns.length > 0 ? `@${cat.mentionPatterns[0].replace(/^@/, '')} ` : '',
    color: cat.color.primary,
    avatar: cat.avatar,
  }));
}

export function toMentionCatSources(cats: readonly CatData[]): MentionCatSource[] {
  return cats.map((cat) => {
    const providerLabel = detectCloudProvider(cat);
    return {
      id: cat.id,
      displayName: cat.displayName,
      nickname: cat.nickname,
      variantLabel: cat.variantLabel,
      breedId: cat.breedId,
      breedDisplayName: cat.breedDisplayName,
      mentionPatterns: cat.mentionPatterns,
      searchAliases: cat.name ? [cat.name] : undefined,
      defaultModel: cat.defaultModel,
      avatar: cat.avatar,
      color: cat.color,
      cssColor: catColorVar(cat.id, 'primary'),
      formattedLabel: formatCatLabel(cat),
      roleDescription: cat.roleDescription,
      isLead: cat.roster?.lead === true,
      available: isAvailable(cat),
      ...(providerLabel ? { isCloud: true, providerLabel } : {}),
    };
  });
}

export function buildMentionPickerViewFromCats(
  cats: readonly CatData[],
  plugins: readonly PluginMentionTarget[],
  query: string,
  options?: {
    readonly inThreadCatIds?: readonly string[];
    readonly preferredCatIds?: readonly string[];
    readonly includePlugins?: boolean;
  },
): MentionPickerView {
  return buildMentionPickerView({
    cats: toMentionCatSources(cats),
    plugins: plugins.map((plugin) => ({
      id: plugin.id,
      alias: plugin.alias,
      displayName: plugin.displayName,
      icon: plugin.icon ?? 'blocks',
    })),
    query,
    inThreadCatIds: options?.inThreadCatIds,
    preferredCatIds: options?.preferredCatIds,
    includePlugins: options?.includePlugins,
  });
}

/** Pure detection — returns menu trigger type from current input, or null. */
export function detectMenuTrigger(
  val: string,
  selectionStart: number,
): { type: 'mention'; start: number; filter: string } | null {
  const textBefore = val.slice(0, selectionStart);
  const atIdx = textBefore.lastIndexOf('@');
  if (atIdx >= 0) {
    const fragment = textBefore.slice(atIdx + 1);
    const charBefore = atIdx > 0 ? val[atIdx - 1] : ' ';
    if (/\s/.test(charBefore!) && fragment.length <= 12 && !/\s/.test(fragment)) {
      return { type: 'mention', start: atIdx, filter: fragment };
    }
  }
  return null;
}
