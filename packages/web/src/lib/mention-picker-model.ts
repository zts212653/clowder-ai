/**
 * Pure, shell-agnostic matching, ranking, grouping and 2D navigation model
 * for the Clowder AI multi-cat @mention picker (A family matrix + D ranked search).
 *
 * Intentionally free of React / DOM / store dependencies so both the current
 * shell (`ChatInputMenus`) and the incoming PDL v2 `chat.pop.list` slot can
 * consume the exact same projection and ranking rules without duplicating logic.
 */

import type { PluginIconSpec } from '@cat-cafe/shared';

export type MentionMatchReason = 'exact' | 'prefix' | 'pinyin' | 'handle' | 'model' | 'breed' | 'fuzzy' | null;

export type MentionItemSection = 'in-thread' | 'family' | 'plugin' | 'group';

export interface MentionCatSource {
  readonly id: string;
  readonly displayName: string;
  readonly nickname?: string;
  readonly variantLabel?: string;
  readonly breedId?: string;
  readonly breedDisplayName?: string;
  readonly mentionPatterns: readonly string[];
  readonly searchAliases?: readonly string[];
  readonly defaultModel: string;
  readonly avatar: string;
  readonly color: { readonly primary: string; readonly secondary: string };
  readonly roleDescription: string;
  readonly isLead?: boolean;
  readonly isCloud?: boolean;
  readonly providerLabel?: string;
  readonly available?: boolean;
  /** Optional formatted `@` label override for backwards-compatible consumers. */
  readonly formattedLabel?: string;
  /** Optional CSS color token override (e.g. `var(--cat-...)`). */
  readonly cssColor?: string;
}

export interface MentionPluginSource {
  readonly id: string;
  readonly alias: string;
  readonly displayName: string;
  readonly icon?: PluginIconSpec;
}

export interface MentionPickerItem {
  readonly selectionKey: string;
  readonly id: string;
  readonly kind: 'member' | 'plugin' | 'group';
  readonly section: MentionItemSection;
  readonly flatIndex: number;
  readonly label: string;
  readonly shortName: string;
  readonly fullName: string;
  readonly subtitle: string;
  readonly desc: string;
  readonly insert: string;
  readonly color: string;
  readonly avatar: string;
  readonly isGroup?: boolean;
  readonly isPlugin?: boolean;
  readonly pluginIcon?: PluginIconSpec;
  readonly isCloud?: boolean;
  readonly providerLabel?: string;
  readonly inThreadRank: number | null;
  readonly routePreferred: boolean;
  readonly isLead: boolean;
  readonly familyKey: string;
  readonly breedShortLabel: string;
  readonly matchReason: MentionMatchReason;
  readonly matchBadge?: string;
}

export interface MentionFamilyGroup {
  readonly familyKey: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly accentColor: string;
  readonly members: readonly MentionPickerItem[];
}

export interface MentionPickerView {
  readonly mode: 'browse' | 'search';
  readonly layout: 'matrix' | 'compact';
  readonly query: string;
  readonly inThreadBar: readonly MentionPickerItem[];
  readonly groups: readonly MentionFamilyGroup[];
  readonly pluginItems: readonly MentionPickerItem[];
  readonly groupItems: readonly MentionPickerItem[];
  readonly flatItems: readonly MentionPickerItem[];
}

export interface MentionPickerInput {
  readonly cats: readonly MentionCatSource[];
  readonly plugins?: readonly MentionPluginSource[];
  readonly query: string;
  readonly inThreadCatIds?: readonly string[];
  readonly preferredCatIds?: readonly string[];
  readonly includePlugins?: boolean;
}

const GROUP_MENTION_COLOR = 'var(--cafe-text-secondary)';
const MAX_IN_THREAD_BAR = 6;
const MATRIX_MIN_CATS = 5;

/**
 * Compact zero-dependency pinyin map covering Clowder AI member nicknames,
 * breeds, and common Chinese naming characters.
 */
const PINYIN_CHAR_MAP: Readonly<Record<string, string>> = {
  奶: 'nai',
  盖: 'gai',
  糕: 'gao',
  烁: 'shuo',
  小: 'xiao',
  太: 'tai',
  阳: 'yang',
  砚: 'yan',
  宪: 'xian',
  碳: 'tan',
  闪: 'shan',
  泡: 'pao',
  印: 'yin',
  星: 'xing',
  团: 'tuan',
  墨: 'mo',
  鲸: 'jing',
  狐: 'hu',
  狸: 'li',
  导: 'dao',
  演: 'yan',
  霓: 'ni',
  布: 'bu',
  偶: 'ou',
  缅: 'mian',
  因: 'yin',
  暹: 'xian',
  罗: 'luo',
  梵: 'fan',
  花: 'hua',
  俄: 'e',
  斯: 'si',
  蓝: 'lan',
  猫: 'mao',
  美: 'mei',
  短: 'duan',
  三: 'san',
  橘: 'ju',
  孟: 'meng',
  加: 'jia',
  拉: 'la',
  金: 'jin',
  银: 'yin',
  渐: 'jian',
  层: 'ceng',
  斑: 'ban',
  宝: 'bao',
  咪: 'mi',
  喵: 'miao',
  豆: 'dou',
  球: 'qiu',
  糖: 'tang',
  饼: 'bing',
  云: 'yun',
  雾: 'wu',
  影: 'ying',
  风: 'feng',
  光: 'guang',
  月: 'yue',
  日: 'ri',
  水: 'shui',
  火: 'huo',
  木: 'mu',
  土: 'tu',
  白: 'bai',
  黑: 'hei',
  灰: 'hui',
  红: 'hong',
  绿: 'lv',
  紫: 'zi',
  粉: 'fen',
  橙: 'cheng',
  雪: 'xue',
  霜: 'shuang',
  晴: 'qing',
  雨: 'yu',
  茶: 'cha',
  咖: 'ka',
  啡: 'fei',
  卷: 'juan',
  酥: 'su',
  甜: 'tian',
  脆: 'cui',
  萌: 'meng',
  呆: 'dai',
  酷: 'ku',
  灵: 'ling',
  巧: 'qiao',
  智: 'zhi',
  慧: 'hui',
  老: 'lao',
  大: 'da',
  二: 'er',
  哥: 'ge',
  姐: 'jie',
  弟: 'di',
  妹: 'mei',
  仔: 'zai',
  全: 'quan',
  体: 'ti',
  醋: 'cu',
  亮: 'liang',
  端: 'duan',
};

const HAN_CHAR_RE = /^[\u4e00-\u9fff]$/;
const ZH_PINYIN_COLLATOR =
  typeof Intl !== 'undefined' ? new Intl.Collator('zh-Hans-CN', { sensitivity: 'base' }) : null;
const PINYIN_INITIAL_BOUNDARIES: ReadonlyArray<readonly [letter: string, boundary: string]> = [
  ['a', '阿'],
  ['b', '芭'],
  ['c', '擦'],
  ['d', '搭'],
  ['e', '妸'],
  ['f', '发'],
  ['g', '噶'],
  ['h', '哈'],
  ['j', '击'],
  ['k', '喀'],
  ['l', '垃'],
  ['m', '妈'],
  ['n', '拿'],
  ['o', '哦'],
  ['p', '啪'],
  ['q', '期'],
  ['r', '然'],
  ['s', '撒'],
  ['t', '塌'],
  ['w', '挖'],
  ['x', '昔'],
  ['y', '压'],
  ['z', '匝'],
];

function resolveHanInitial(ch: string): string | null {
  const mapped = PINYIN_CHAR_MAP[ch];
  if (mapped) return mapped[0];
  if (!ZH_PINYIN_COLLATOR || !HAN_CHAR_RE.test(ch)) return null;
  let initial: string | null = null;
  for (const [letter, boundary] of PINYIN_INITIAL_BOUNDARIES) {
    if (ZH_PINYIN_COLLATOR.compare(ch, boundary) >= 0) initial = letter;
    else break;
  }
  return initial;
}

const SEGMENT_SPLIT_RE = /[\s·•・/_\-()（）]+/;

export function extractPinyinTokens(text: string): {
  readonly initials: readonly string[];
  readonly fulls: readonly string[];
} {
  const cleaned = text.trim();
  if (!cleaned) return { initials: [], fulls: [] };

  const segments = cleaned.split(SEGMENT_SPLIT_RE).filter(Boolean);
  const initials = new Set<string>();
  const fulls = new Set<string>();

  const collect = (chunk: string) => {
    let init = '';
    let full = '';
    let hasHan = false;
    let initComplete = true;
    let fullComplete = true;
    for (const ch of chunk) {
      if (HAN_CHAR_RE.test(ch)) {
        hasHan = true;
        const mapped = PINYIN_CHAR_MAP[ch];
        if (mapped) {
          init += mapped[0];
          full += mapped;
        } else {
          const fallbackInit = resolveHanInitial(ch);
          if (fallbackInit) init += fallbackInit;
          else initComplete = false;
          fullComplete = false;
        }
      } else if (/[a-z0-9]/i.test(ch)) {
        const lower = ch.toLowerCase();
        init += lower;
        full += lower;
      }
    }
    if (hasHan && initComplete && init) initials.add(init);
    if (hasHan && fullComplete && full) fulls.add(full);
  };

  for (const seg of segments) collect(seg);
  if (segments.length > 1) collect(segments.join(''));

  return { initials: [...initials], fulls: [...fulls] };
}

export function extractInThreadCatIds(messages: ReadonlyArray<{ readonly catId?: string | null }>): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const catId = messages[i]?.catId?.trim();
    if (!catId || seen.has(catId)) continue;
    seen.add(catId);
    ordered.push(catId);
  }
  return ordered;
}

export function formatMentionCardNames(
  cat: Pick<MentionCatSource, 'displayName' | 'nickname' | 'variantLabel' | 'breedDisplayName' | 'defaultModel'>,
): {
  readonly shortName: string;
  readonly fullName: string;
  readonly subtitle: string;
} {
  const nickname = cat.nickname?.trim() ?? '';
  const displayName = cat.displayName.trim();
  const fullName = nickname || displayName;

  let shortName = fullName;
  if (nickname) {
    const firstSegment = nickname.split(/[·•・(（]/)[0]?.trim();
    if (firstSegment) shortName = firstSegment;
  } else if (cat.breedDisplayName && displayName.startsWith(cat.breedDisplayName)) {
    const rest = displayName.slice(cat.breedDisplayName.length).trim();
    if (rest) shortName = rest;
  }

  const subtitle = cat.variantLabel?.trim() || cat.defaultModel?.trim() || '';
  return { shortName, fullName, subtitle };
}

const LEADING_CAT_BREED_RE = /^([^\s猫A-Za-z·•・(（]+猫)/;

export function resolveMentionFamily(cat: Pick<MentionCatSource, 'breedId' | 'breedDisplayName' | 'displayName'>): {
  readonly familyKey: string;
  readonly label: string;
  readonly shortLabel: string;
} {
  for (const candidate of [cat.breedDisplayName, cat.displayName]) {
    const stem = candidate?.trim().match(LEADING_CAT_BREED_RE)?.[1];
    if (stem) {
      return {
        familyKey: stem,
        label: stem,
        shortLabel: formatShortBreedLabel(stem),
      };
    }
  }
  const fallbackLabel = cat.breedDisplayName?.trim() || cat.displayName.trim() || '其他';
  const familyKey = cat.breedId?.trim() || fallbackLabel.toLowerCase() || 'other';
  return {
    familyKey,
    label: fallbackLabel,
    shortLabel: formatShortBreedLabel(cat.breedDisplayName ?? ''),
  };
}

export function formatShortBreedLabel(breed: string): string {
  const trimmed = breed.trim();
  if (!trimmed) return '其他';
  if (trimmed === '俄罗斯蓝猫') return '俄蓝';
  if (trimmed.endsWith('猫') && trimmed.length >= 3) {
    return trimmed.slice(0, -1);
  }
  return trimmed;
}

function isSubsequence(needle: string, haystack: string): boolean {
  if (!needle || needle.length > haystack.length) return false;
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) ni += 1;
  }
  return ni === needle.length;
}

/** Matches compact acronyms against token boundaries (e.g. `g4n` -> `gemini-4-neon`). */
function isBoundaryAcronymMatch(needle: string, haystack: string): boolean {
  if (!needle || needle.length < 2) return false;
  const tokens = haystack.split(/[\s._\-/@]+/).filter(Boolean);
  if (tokens.length < 2) return false;
  const initials = tokens.map((t) => t[0]).join('');
  return initials.startsWith(needle) || isSubsequence(needle, initials);
}

interface CandidateFields {
  readonly nicknames: readonly string[];
  readonly displayNames: readonly string[];
  readonly handles: readonly string[];
  readonly aliases: readonly string[];
  readonly pinyinInitials: readonly string[];
  readonly pinyinFulls: readonly string[];
  readonly model: string;
  readonly variant: string;
  readonly breed: string;
}

interface MatchResult {
  readonly tier: number;
  readonly reason: Exclude<MentionMatchReason, null>;
  readonly badge: string;
}

function scoreCandidate(rawQuery: string, fields: CandidateFields): MatchResult | null {
  const q = rawQuery.toLowerCase();
  const bareQ = q.startsWith('@') ? q.slice(1) : q;
  if (!bareQ) return null;

  const exact = (list: readonly string[], target: string) => list.some((v) => v === target);
  const prefix = (list: readonly string[], target: string) => list.some((v) => v.startsWith(target));
  const includes = (list: readonly string[], target: string) => list.some((v) => v.includes(target));

  // Tier 0: exact nickname, display name, alias, handle, or pinyin initial/full
  if (exact(fields.nicknames, bareQ) || exact(fields.aliases, bareQ)) {
    return { tier: 0, reason: 'exact', badge: '小名' };
  }
  if (exact(fields.displayNames, bareQ)) {
    return { tier: 0, reason: 'exact', badge: '名称' };
  }
  if (exact(fields.handles, q) || exact(fields.handles, bareQ)) {
    return { tier: 0, reason: 'handle', badge: `@${bareQ}` };
  }
  if (exact(fields.pinyinInitials, bareQ) || exact(fields.pinyinFulls, bareQ)) {
    return { tier: 0, reason: 'pinyin', badge: `拼音 ${bareQ}` };
  }

  // Tier 1: prefix on nickname/displayName/alias, handle, or pinyin
  if (prefix(fields.nicknames, bareQ) || prefix(fields.aliases, bareQ)) {
    return { tier: 1, reason: 'prefix', badge: '小名' };
  }
  if (prefix(fields.displayNames, bareQ)) {
    return { tier: 1, reason: 'prefix', badge: '名称' };
  }
  if (prefix(fields.handles, q) || prefix(fields.handles, bareQ)) {
    return { tier: 1, reason: 'handle', badge: '句柄' };
  }
  if (prefix(fields.pinyinInitials, bareQ) || prefix(fields.pinyinFulls, bareQ)) {
    return { tier: 1, reason: 'pinyin', badge: `拼音 ${bareQ}` };
  }

  // Tier 2: model substring, or substring on nickname/displayName/alias/handle/pinyin-initials
  if (fields.model?.includes(bareQ)) {
    return { tier: 2, reason: 'model', badge: '型号' };
  }
  if (includes(fields.nicknames, bareQ) || includes(fields.aliases, bareQ) || includes(fields.displayNames, bareQ)) {
    return { tier: 2, reason: 'prefix', badge: '名称' };
  }
  if (includes(fields.handles, q) || includes(fields.handles, bareQ)) {
    return { tier: 2, reason: 'handle', badge: '句柄' };
  }
  if (includes(fields.pinyinInitials, bareQ)) {
    return { tier: 2, reason: 'pinyin', badge: `拼音 ${bareQ}` };
  }

  // Tier 3: breed match
  if (fields.breed?.includes(bareQ)) {
    return { tier: 3, reason: 'breed', badge: '家族' };
  }

  // Tier 4: token-boundary acronym match (e.g. `g4n` -> `gemini-4-neon`)
  // Tier 5: scattered subsequence requires >= 3 chars against handles/variant (avoids vendor prefix noise)
  if (bareQ.length >= 2) {
    if (
      fields.handles.some((h) => isBoundaryAcronymMatch(bareQ, h)) ||
      (fields.model && isBoundaryAcronymMatch(bareQ, fields.model))
    ) {
      return { tier: 4, reason: 'fuzzy', badge: '简写' };
    }
  }
  if (bareQ.length >= 3) {
    if (
      fields.handles.some((h) => isSubsequence(bareQ, h)) ||
      (fields.variant && isSubsequence(bareQ, fields.variant))
    ) {
      return { tier: 5, reason: 'fuzzy', badge: '简写' };
    }
  }

  return null;
}

type UnindexedItem = Omit<MentionPickerItem, 'flatIndex'>;

interface PreparedCat {
  readonly source: MentionCatSource;
  readonly baseItem: UnindexedItem;
  readonly family: ReturnType<typeof resolveMentionFamily>;
  readonly fields: CandidateFields;
  readonly catalogOrder: number;
}

function buildPreparedCats(
  cats: readonly MentionCatSource[],
  inThreadRankById: ReadonlyMap<string, number>,
  preferredSet: ReadonlySet<string>,
): PreparedCat[] {
  const prepared: PreparedCat[] = [];
  cats.forEach((cat, catalogOrder) => {
    if (cat.available === false || cat.mentionPatterns.length === 0) return;

    const { shortName, fullName, subtitle } = formatMentionCardNames(cat);
    const family = resolveMentionFamily(cat);
    const inThreadRank = inThreadRankById.get(cat.id) ?? null;
    const routePreferred = preferredSet.has(cat.id);
    const firstHandle = cat.mentionPatterns[0].replace(/^@/, '');
    const insert = `@${firstHandle} `;
    const label = cat.formattedLabel ?? `@${cat.displayName}${cat.variantLabel ? `（${cat.variantLabel}）` : ''}`;

    const handles = [
      cat.id.toLowerCase(),
      ...cat.mentionPatterns.flatMap((pattern) => {
        const lower = pattern.toLowerCase();
        return lower.startsWith('@') ? [lower, lower.slice(1)] : [`@${lower}`, lower];
      }),
    ];
    const nicknameRaw = cat.nickname?.trim() ?? '';
    const nicknameSegments = nicknameRaw
      .split(SEGMENT_SPLIT_RE)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const nicknames = nicknameRaw
      ? [...new Set([nicknameRaw.toLowerCase(), shortName.toLowerCase(), ...nicknameSegments])]
      : [];
    const displaySegments = cat.displayName
      .split(SEGMENT_SPLIT_RE)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const displayNames = [...new Set([cat.displayName.toLowerCase(), ...displaySegments])];
    const aliases = (cat.searchAliases ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean);
    const pyName = extractPinyinTokens(`${cat.nickname ?? ''} ${cat.displayName}`);
    const pyBreed = extractPinyinTokens(cat.breedDisplayName ?? '');
    const pinyinInitials = [...new Set([...pyName.initials, ...pyBreed.initials])];
    const pinyinFulls = [...new Set([...pyName.fulls, ...pyBreed.fulls])];
    const variant = (cat.variantLabel ?? '').trim().toLowerCase();
    const model = [cat.variantLabel ?? '', cat.defaultModel].join(' ').trim().toLowerCase();
    const breed = (cat.breedDisplayName ?? '').trim().toLowerCase();

    prepared.push({
      source: cat,
      catalogOrder,
      family,
      fields: {
        nicknames,
        displayNames,
        handles: [...new Set(handles)],
        aliases,
        pinyinInitials,
        pinyinFulls,
        model,
        variant,
        breed,
      },
      baseItem: {
        selectionKey: `family:${cat.id}`,
        id: cat.id,
        kind: 'member',
        section: 'family',
        label,
        shortName,
        fullName,
        subtitle,
        desc: cat.roleDescription,
        insert,
        color: cat.cssColor ?? cat.color.primary,
        avatar: cat.avatar,
        isCloud: cat.isCloud,
        providerLabel: cat.providerLabel,
        inThreadRank,
        routePreferred,
        isLead: Boolean(cat.isLead),
        familyKey: family.familyKey,
        breedShortLabel: family.shortLabel,
        matchReason: null,
      },
    });
  });
  return prepared;
}

function buildStaticAndBreedGroups(cats: readonly MentionCatSource[]): UnindexedItem[] {
  const staticGroups: UnindexedItem[] = [
    {
      selectionKey: 'group:thread',
      id: 'thread',
      kind: 'group',
      section: 'group',
      label: '@thread',
      shortName: '@thread',
      fullName: '@thread',
      subtitle: '本帖全体',
      desc: '本帖全体参与猫猫',
      insert: '@thread ',
      color: GROUP_MENTION_COLOR,
      avatar: '',
      isGroup: true,
      inThreadRank: null,
      routePreferred: false,
      isLead: false,
      familyKey: 'group',
      breedShortLabel: '群组',
      matchReason: null,
    },
    {
      selectionKey: 'group:all',
      id: 'all',
      kind: 'group',
      section: 'group',
      label: '@all',
      shortName: '@all',
      fullName: '@all',
      subtitle: '全体猫猫',
      desc: '全体猫猫',
      insert: '@all ',
      color: GROUP_MENTION_COLOR,
      avatar: '',
      isGroup: true,
      inThreadRank: null,
      routePreferred: false,
      isLead: false,
      familyKey: 'group',
      breedShortLabel: '群组',
      matchReason: null,
    },
  ];

  const breedMap = new Map<string, { displayName: string; color: string; count: number }>();
  for (const cat of cats) {
    if (!cat.breedId || cat.available === false) continue;
    const existing = breedMap.get(cat.breedId);
    if (existing) {
      existing.count += 1;
    } else {
      breedMap.set(cat.breedId, {
        displayName: cat.breedDisplayName ?? cat.displayName,
        color: cat.cssColor ?? cat.color.primary,
        count: 1,
      });
    }
  }

  const breedGroups: UnindexedItem[] = [...breedMap.entries()]
    .filter(([, info]) => info.count >= 2)
    .map(([breedId, info]) => ({
      selectionKey: `group:breed:${breedId}`,
      id: `breed:${breedId}`,
      kind: 'group',
      section: 'group',
      label: `@全体${info.displayName}`,
      shortName: `@全体${formatShortBreedLabel(info.displayName)}`,
      fullName: `@全体${info.displayName}`,
      subtitle: `${info.count}只`,
      desc: `${info.displayName}全体 (${info.count}只)`,
      insert: `@全体${info.displayName} `,
      color: info.color,
      avatar: '',
      isGroup: true,
      inThreadRank: null,
      routePreferred: false,
      isLead: false,
      familyKey: 'group',
      breedShortLabel: '群组',
      matchReason: null,
    }));

  return [...staticGroups, ...breedGroups];
}

function buildPluginItems(plugins: readonly MentionPluginSource[]): UnindexedItem[] {
  return plugins.map((plugin) => ({
    selectionKey: `plugin:${plugin.id}`,
    id: plugin.id,
    kind: 'plugin',
    section: 'plugin',
    label: `@${plugin.alias}`,
    shortName: plugin.displayName,
    fullName: `@${plugin.alias}`,
    subtitle: '插件',
    desc: `插件 · ${plugin.displayName}`,
    insert: `@${plugin.alias} `,
    color: GROUP_MENTION_COLOR,
    avatar: '',
    isPlugin: true,
    pluginIcon: plugin.icon ?? 'blocks',
    inThreadRank: null,
    routePreferred: false,
    isLead: false,
    familyKey: 'plugin',
    breedShortLabel: '插件',
    matchReason: null,
  }));
}

interface FamilyBucket {
  readonly label: string;
  readonly shortLabel: string;
  readonly accentColor: string;
  readonly members: PreparedCat[];
}

function groupPreparedByFamily(prepared: readonly PreparedCat[]): Map<string, FamilyBucket> {
  const familyBuckets = new Map<string, FamilyBucket>();
  for (const item of prepared) {
    const fKey = item.family.familyKey;
    const existing = familyBuckets.get(fKey);
    if (existing) {
      existing.members.push(item);
      continue;
    }
    familyBuckets.set(fKey, {
      label: item.family.label,
      shortLabel: item.family.shortLabel,
      accentColor: item.baseItem.color,
      members: [item],
    });
  }
  return familyBuckets;
}

function buildMatrixGroups(
  familyBuckets: ReadonlyMap<string, FamilyBucket>,
  pushItem: (item: UnindexedItem) => MentionPickerItem,
): MentionFamilyGroup[] {
  const groups: MentionFamilyGroup[] = [];
  const singletonMembers: PreparedCat[] = [];
  for (const [familyKey, bucket] of familyBuckets.entries()) {
    if (bucket.members.length >= 2) {
      groups.push({
        familyKey,
        label: bucket.label,
        shortLabel: bucket.shortLabel,
        accentColor: bucket.accentColor,
        members: bucket.members.map((p) => pushItem(p.baseItem)),
      });
    } else {
      singletonMembers.push(...bucket.members);
    }
  }
  if (singletonMembers.length > 0) {
    groups.push({
      familyKey: 'other',
      label: '其他猫猫',
      shortLabel: '其他',
      accentColor: singletonMembers[0].baseItem.color,
      members: singletonMembers.map((p) => pushItem({ ...p.baseItem, familyKey: 'other' })),
    });
  }
  return groups;
}

function buildCompactGroups(
  prepared: readonly PreparedCat[],
  pushItem: (item: UnindexedItem) => MentionPickerItem,
): MentionFamilyGroup[] {
  if (prepared.length === 0) return [];
  const orderedCompact = [...prepared].sort((a, b) => {
    const ra = a.baseItem.inThreadRank ?? Number.MAX_SAFE_INTEGER;
    const rb = b.baseItem.inThreadRank ?? Number.MAX_SAFE_INTEGER;
    return ra - rb || a.catalogOrder - b.catalogOrder;
  });
  return [
    {
      familyKey: 'all',
      label: '成员',
      shortLabel: '成员',
      accentColor: orderedCompact[0].baseItem.color,
      members: orderedCompact.map((p) => pushItem(p.baseItem)),
    },
  ];
}

function buildBrowseView(
  prepared: readonly PreparedCat[],
  pluginUnindexed: readonly UnindexedItem[],
  groupUnindexed: readonly UnindexedItem[],
  rawQuery: string,
): MentionPickerView {
  const familyBuckets = groupPreparedByFamily(prepared);
  const hasMultiCatFamily = [...familyBuckets.values()].some((b) => b.members.length >= 2);
  const layout: 'matrix' | 'compact' = prepared.length >= MATRIX_MIN_CATS && hasMultiCatFamily ? 'matrix' : 'compact';

  const flatItems: MentionPickerItem[] = [];
  const pushItem = (item: UnindexedItem): MentionPickerItem => {
    const indexed: MentionPickerItem = { ...item, flatIndex: flatItems.length };
    flatItems.push(indexed);
    return indexed;
  };

  const inThreadBar: MentionPickerItem[] =
    layout === 'matrix'
      ? prepared
          .filter((p) => p.baseItem.inThreadRank !== null)
          .sort((a, b) => (a.baseItem.inThreadRank ?? 0) - (b.baseItem.inThreadRank ?? 0))
          .slice(0, MAX_IN_THREAD_BAR)
          .map((p) => pushItem({ ...p.baseItem, selectionKey: `in-thread:${p.baseItem.id}`, section: 'in-thread' }))
      : [];

  const groups =
    layout === 'matrix' ? buildMatrixGroups(familyBuckets, pushItem) : buildCompactGroups(prepared, pushItem);
  const pluginItems = pluginUnindexed.map((p) => pushItem(p));
  const groupItems = groupUnindexed.map((g) => pushItem(g));

  return {
    mode: 'browse',
    layout,
    query: rawQuery,
    inThreadBar,
    groups,
    pluginItems,
    groupItems,
    flatItems,
  };
}

interface RankedSearchEntry {
  readonly item: UnindexedItem;
  readonly tier: number;
  readonly inThreadRank: number;
  readonly preferredRank: number;
  readonly leadRank: number;
  readonly order: number;
}

function rankPluginSearchEntries(
  pluginUnindexed: readonly UnindexedItem[],
  query: string,
  startOrder: number,
): RankedSearchEntry[] {
  const entries: RankedSearchEntry[] = [];
  pluginUnindexed.forEach((plugin, offset) => {
    const py = extractPinyinTokens(plugin.shortName);
    const match = scoreCandidate(query, {
      nicknames: [],
      displayNames: [plugin.shortName.toLowerCase(), plugin.desc.toLowerCase()],
      handles: [plugin.label.toLowerCase(), plugin.label.toLowerCase().replace(/^@/, '')],
      aliases: [],
      pinyinInitials: py.initials,
      pinyinFulls: py.fulls,
      model: '',
      variant: '',
      breed: '',
    });
    if (!match) return;
    entries.push({
      item: { ...plugin, selectionKey: `search:plugin:${plugin.id}`, matchReason: match.reason, matchBadge: '插件' },
      tier: match.tier,
      inThreadRank: Number.MAX_SAFE_INTEGER,
      preferredRank: 1,
      leadRank: 1,
      order: startOrder + offset,
    });
  });
  return entries;
}

function rankGroupSearchEntries(
  groupUnindexed: readonly UnindexedItem[],
  query: string,
  bareQ: string,
  startOrder: number,
): RankedSearchEntry[] {
  const entries: RankedSearchEntry[] = [];
  groupUnindexed.forEach((grp, offset) => {
    const py = extractPinyinTokens(grp.fullName);
    const searchable = [grp.id, grp.label, grp.desc, ...py.initials, ...py.fulls].join(' ').toLowerCase();
    if (!searchable.includes(bareQ)) return;
    const isExact = grp.id.toLowerCase() === bareQ || grp.label.toLowerCase() === query;
    entries.push({
      item: {
        ...grp,
        selectionKey: `search:group:${grp.id}`,
        matchReason: isExact ? 'exact' : 'breed',
        matchBadge: '群组',
      },
      tier: isExact ? 0 : 3,
      inThreadRank: Number.MAX_SAFE_INTEGER,
      preferredRank: 1,
      leadRank: 1,
      order: startOrder + offset,
    });
  });
  return entries;
}

function buildSearchView(
  prepared: readonly PreparedCat[],
  pluginUnindexed: readonly UnindexedItem[],
  groupUnindexed: readonly UnindexedItem[],
  rawQuery: string,
  query: string,
): MentionPickerView {
  const bareQ = query.startsWith('@') ? query.slice(1) : query;
  const memberEntries: RankedSearchEntry[] = [];
  for (const p of prepared) {
    const match = scoreCandidate(query, p.fields);
    if (!match) continue;
    memberEntries.push({
      item: {
        ...p.baseItem,
        selectionKey: `search:${p.baseItem.id}`,
        matchReason: match.reason,
        matchBadge: match.badge,
      },
      tier: match.tier,
      inThreadRank: p.baseItem.inThreadRank ?? Number.MAX_SAFE_INTEGER,
      preferredRank: p.baseItem.routePreferred ? 0 : 1,
      leadRank: p.baseItem.isLead ? 0 : 1,
      order: p.catalogOrder,
    });
  }

  const entries: RankedSearchEntry[] = [
    ...memberEntries,
    ...rankPluginSearchEntries(pluginUnindexed, query, prepared.length),
    ...rankGroupSearchEntries(groupUnindexed, query, bareQ, prepared.length + pluginUnindexed.length),
  ];

  entries.sort(
    (a, b) =>
      a.tier - b.tier ||
      a.inThreadRank - b.inThreadRank ||
      a.preferredRank - b.preferredRank ||
      a.leadRank - b.leadRank ||
      a.order - b.order,
  );

  const flatItems: MentionPickerItem[] = entries.map((entry, flatIndex) => ({
    ...entry.item,
    flatIndex,
  }));

  return {
    mode: 'search',
    layout: 'compact',
    query: rawQuery,
    inThreadBar: [],
    groups: [],
    pluginItems: flatItems.filter((item) => item.kind === 'plugin'),
    groupItems: flatItems.filter((item) => item.kind === 'group'),
    flatItems,
  };
}

export function buildMentionPickerView(input: MentionPickerInput): MentionPickerView {
  const rawQuery = input.query ?? '';
  const query = rawQuery.trim().toLowerCase();

  const inThreadRankById = new Map<string, number>();
  (input.inThreadCatIds ?? []).forEach((id, idx) => {
    if (id && !inThreadRankById.has(id)) inThreadRankById.set(id, idx);
  });
  const preferredSet = new Set(input.preferredCatIds ?? []);

  const prepared = buildPreparedCats(input.cats, inThreadRankById, preferredSet);
  const pluginUnindexed = input.includePlugins === false ? [] : buildPluginItems(input.plugins ?? []);
  const groupUnindexed = buildStaticAndBreedGroups(input.cats);

  if (!query) {
    return buildBrowseView(prepared, pluginUnindexed, groupUnindexed, rawQuery);
  }
  return buildSearchView(prepared, pluginUnindexed, groupUnindexed, rawQuery, query);
}

function buildVisualRows(view: MentionPickerView, columnsPerRow: number): number[][] {
  const cols = Math.max(1, columnsPerRow);
  const rows: number[][] = [];

  if (view.inThreadBar.length > 0) {
    rows.push(view.inThreadBar.map((item) => item.flatIndex));
  }
  for (const group of view.groups) {
    for (let i = 0; i < group.members.length; i += cols) {
      rows.push(group.members.slice(i, i + cols).map((item) => item.flatIndex));
    }
  }
  const footerIndices = [
    ...view.pluginItems.map((item) => item.flatIndex),
    ...view.groupItems.map((item) => item.flatIndex),
  ];
  if (footerIndices.length > 0) {
    rows.push(footerIndices);
  }
  return rows;
}

export function moveMentionSelection(
  view: MentionPickerView,
  currentIndex: number,
  direction: 'up' | 'down' | 'left' | 'right',
  columnsPerRow = 4,
): number {
  const total = view.flatItems.length;
  if (total === 0) return 0;

  const clamped = ((currentIndex % total) + total) % total;

  // 1D list navigation in search or compact browse mode
  if (view.mode === 'search' || view.layout === 'compact') {
    if (direction === 'down' || direction === 'right') return (clamped + 1) % total;
    return (clamped - 1 + total) % total;
  }

  // Horizontal moves step linearly through matrix items
  if (direction === 'right') return (clamped + 1) % total;
  if (direction === 'left') return (clamped - 1 + total) % total;

  // Vertical moves jump cleanly across visual rows, preserving column position
  const rows = buildVisualRows(view, columnsPerRow);
  if (rows.length <= 1) {
    return direction === 'down' ? (clamped + 1) % total : (clamped - 1 + total) % total;
  }

  let rowIdx = 0;
  let colIdx = 0;
  for (let r = 0; r < rows.length; r += 1) {
    const c = rows[r].indexOf(clamped);
    if (c >= 0) {
      rowIdx = r;
      colIdx = c;
      break;
    }
  }

  const nextRowIdx = direction === 'down' ? (rowIdx + 1) % rows.length : (rowIdx - 1 + rows.length) % rows.length;
  const targetRow = rows[nextRowIdx];
  return targetRow[Math.min(colIdx, targetRow.length - 1)];
}
