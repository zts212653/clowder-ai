import { describe, expect, it } from 'vitest';
import {
  buildMentionPickerView,
  extractInThreadCatIds,
  extractPinyinTokens,
  formatMentionCardNames,
  type MentionCatSource,
  type MentionPluginSource,
  moveMentionSelection,
} from '@/lib/mention-picker-model';

const ROSTER: MentionCatSource[] = [
  {
    id: 'opus55',
    displayName: '布偶猫 Opus 5.5',
    nickname: '宪宪',
    variantLabel: 'Opus 5.5',
    breedId: 'ragdoll',
    breedDisplayName: '布偶猫',
    mentionPatterns: ['@opus55', '@宪宪'],
    defaultModel: 'claude-opus-5-5',
    avatar: '/avatars/opus55.png',
    color: { primary: '#9B7EBD', secondary: '#E8D5F5' },
    roleDescription: '总设计、导演，写码单审',
    isLead: true,
  },
  {
    id: 'sonnet',
    displayName: '布偶猫 Sonnet',
    nickname: '宪宪',
    variantLabel: 'Sonnet 5.5',
    breedId: 'ragdoll',
    breedDisplayName: '布偶猫',
    mentionPatterns: ['@sonnet'],
    defaultModel: 'claude-sonnet-5-5',
    avatar: '/avatars/sonnet.png',
    color: { primary: '#9B7EBD', secondary: '#E8D5F5' },
    roleDescription: '审码验页，日常主力',
  },
  {
    id: 'fable5',
    displayName: '小狐狸·宪宪（他）',
    nickname: '小狐狸·宪宪（他）',
    variantLabel: 'Fable 5.2',
    breedId: 'ragdoll',
    breedDisplayName: '布偶猫',
    mentionPatterns: ['@fable5', '@小狐狸'],
    defaultModel: 'claude-fable-5-2',
    avatar: '/avatars/fable5.png',
    color: { primary: '#9B7EBD', secondary: '#E8D5F5' },
    roleDescription: '难题攻坚',
  },
  {
    id: 'codex61-sol',
    displayName: '缅因猫 Sol',
    nickname: '小太阳·砚砚',
    variantLabel: 'GPT-6.1 Sol',
    breedId: 'maine-coon',
    breedDisplayName: '缅因猫',
    mentionPatterns: ['@codex61-sol', '@sol61'],
    defaultModel: 'gpt-6.1-sol',
    avatar: '/avatars/codex61-sol.png',
    color: { primary: '#5B8C5A', secondary: '#D5E8D4' },
    roleDescription: '日常开发上线、审码',
    isLead: true,
  },
  {
    id: 'codex62-sol',
    displayName: '缅因猫 Sol',
    nickname: '小太阳·砚砚',
    variantLabel: 'GPT-6.2 Sol',
    breedId: 'maine-coon',
    breedDisplayName: '缅因猫',
    mentionPatterns: ['@codex62-sol', '@sol62'],
    defaultModel: 'gpt-6.2-sol',
    avatar: '/avatars/codex62-sol.png',
    color: { primary: '#5B8C5A', secondary: '#D5E8D4' },
    roleDescription: '后端攻坚、深度审码',
  },
  {
    id: 'gpt-pro',
    displayName: '缅因猫Pro',
    nickname: '砚砚Pro',
    variantLabel: 'Pro Cloud (ChatGPT)',
    breedId: 'maine-coon',
    breedDisplayName: '缅因猫',
    mentionPatterns: ['@gpt-pro'],
    defaultModel: 'gpt-pro',
    avatar: '/avatars/gpt-pro.png',
    color: { primary: '#2196F3', secondary: '#90CAF9' },
    roleDescription: '云端复核',
    isCloud: true,
    providerLabel: 'via ChatGPT Pro',
  },
  {
    id: 'gemini-carbon',
    displayName: '暹罗猫 Gemini 4 Carbon',
    nickname: '碳碳·烁烁',
    variantLabel: '4 Carbon',
    breedId: 'siamese',
    breedDisplayName: '暹罗猫',
    mentionPatterns: ['@gemini-carbon', '@碳碳'],
    defaultModel: 'gemini-4-carbon-high',
    avatar: '/avatars/gemini-carbon.png',
    color: { primary: '#5B9BD5', secondary: '#D6E9F8' },
    roleDescription: '建模、前端、写审代码',
    isLead: true,
  },
  {
    id: 'gemini-neon',
    displayName: '暹罗猫 Gemini 4 Neon',
    nickname: '奶盖·烁烁',
    variantLabel: '4 Neon',
    breedId: 'siamese',
    breedDisplayName: '暹罗猫',
    mentionPatterns: ['@gemini-neon', '@奶盖'],
    defaultModel: 'gemini-4-neon-high',
    avatar: '/avatars/gemini-neon.png',
    color: { primary: '#5B9BD5', secondary: '#D6E9F8' },
    roleDescription: '做讲究审美的前端，也写代码、审代码',
  },
  {
    id: 'kimi31-pro',
    displayName: '梵花猫 Kimi K3.1 Pro',
    nickname: '墨墨',
    variantLabel: 'K3.1 Pro',
    breedId: 'turkish-van',
    breedDisplayName: '梵花猫',
    mentionPatterns: ['@kimi31-pro', '@墨墨'],
    defaultModel: 'kimi-code/k3.1-pro',
    avatar: '/avatars/kimi.png',
    color: { primary: '#D97706', secondary: '#FEF3C7' },
    roleDescription: '接入排障、常规开发审码',
  },
  {
    id: 'deepseek-flash',
    displayName: '俄罗斯蓝猫 鲸鲸',
    nickname: '鲸鲸',
    variantLabel: 'V4.1 Flash',
    breedId: 'russian-blue',
    breedDisplayName: '俄罗斯蓝猫',
    mentionPatterns: ['@deepseek-flash', '@鲸鲸'],
    defaultModel: 'deepseek-flash',
    avatar: '/avatars/deepseek.png',
    color: { primary: '#64748B', secondary: '#E2E8F0' },
    roleDescription: '日志取证、会话排障',
  },
];

const PLUGINS: MentionPluginSource[] = [
  {
    id: 'pi_dot',
    alias: 'my-dot',
    displayName: 'Dot',
    icon: 'blocks',
  },
];

describe('extractPinyinTokens', () => {
  it('extracts initials and full pinyin for Clowder AI member nicknames and breeds', () => {
    const ng = extractPinyinTokens('奶盖·烁烁');
    expect(ng.initials).toContain('ng');
    expect(ng.initials).toContain('ss');
    expect(ng.fulls).toContain('naigai');

    const xty = extractPinyinTokens('小太阳·砚砚');
    expect(xty.initials).toContain('xty');
    expect(xty.initials).toContain('yy');

    const xhl = extractPinyinTokens('小狐狸·宪宪（他）');
    expect(xhl.initials).toContain('xhl');
    expect(xhl.initials).toContain('xx');

    // Regression: 小月亮 (previously missing 亮) must produce xyl, never truncated xy
    const xyl = extractPinyinTokens('小月亮·砚砚');
    expect(xyl.initials).toContain('xyl');
    expect(xyl.initials).not.toContain('xy');

    // Universal Chinese initial fallback for arbitrary future nicknames not in static map
    const futureCat = extractPinyinTokens('琥珀·端端');
    expect(futureCat.initials).toContain('hp');
    expect(futureCat.initials).toContain('dd');
  });
});

describe('formatMentionCardNames', () => {
  it('extracts clean short names and subtitles without redundant breed text', () => {
    const neon = formatMentionCardNames(ROSTER.find((c) => c.id === 'gemini-neon')!);
    expect(neon.shortName).toBe('奶盖');
    expect(neon.fullName).toBe('奶盖·烁烁');
    expect(neon.subtitle).toBe('4 Neon');

    const fox = formatMentionCardNames(ROSTER.find((c) => c.id === 'fable5')!);
    expect(fox.shortName).toBe('小狐狸');
    expect(fox.subtitle).toBe('Fable 5.2');

    const sol61 = formatMentionCardNames(ROSTER.find((c) => c.id === 'codex61-sol')!);
    expect(sol61.shortName).toBe('小太阳');
    expect(sol61.subtitle).toBe('GPT-6.1 Sol');
  });
});

describe('extractInThreadCatIds', () => {
  it('orders participating cats newest-first and deduplicates', () => {
    const ids = extractInThreadCatIds([
      { catId: 'opus55' },
      { catId: undefined },
      { catId: 'gemini-carbon' },
      { catId: 'gemini-neon' },
      { catId: 'opus55' },
    ]);
    expect(ids).toEqual(['opus55', 'gemini-neon', 'gemini-carbon']);
  });
});

describe('buildMentionPickerView — browse mode', () => {
  it('builds matrix layout with pinned in-thread bar and merged singleton "其他" family for large rosters', () => {
    const view = buildMentionPickerView({
      cats: ROSTER,
      plugins: PLUGINS,
      query: '',
      inThreadCatIds: ['gemini-neon', 'opus55'],
      preferredCatIds: ['gemini-carbon'],
    });

    expect(view.mode).toBe('browse');
    expect(view.layout).toBe('matrix');
    expect(view.inThreadBar.map((m) => m.id)).toEqual(['gemini-neon', 'opus55']);

    // Multi-cat families stay separate; single-cat breeds merge into 其他
    expect(view.groups.map((g) => g.shortLabel)).toEqual(['布偶', '缅因', '暹罗', '其他']);
    expect(view.groups[0].members.map((m) => m.id)).toEqual(['opus55', 'sonnet', 'fable5']);
    expect(view.groups[3].members.map((m) => m.id)).toEqual(['kimi31-pro', 'deepseek-flash']);

    // First flat item in browse mode with in-thread participants is the most recent in-thread cat
    expect(view.flatItems[0].id).toBe('gemini-neon');
    expect(view.flatItems[0].section).toBe('in-thread');

    // Plugins and groups follow after family members
    expect(view.pluginItems.map((p) => p.id)).toEqual(['pi_dot']);
    expect(view.groupItems.map((g) => g.id)).toContain('thread');
    expect(view.groupItems.map((g) => g.id)).toContain('all');
    expect(view.groupItems.map((g) => g.id)).toContain('breed:ragdoll');
  });

  it('merges distinct runtime breedIds by leading "...猫" family stem while keeping clean family labels', () => {
    const liveLikeRoster: MentionCatSource[] = [
      {
        id: 'opus',
        displayName: '布偶猫',
        nickname: '宪宪',
        variantLabel: 'Opus 4.6',
        breedId: 'ragdoll',
        breedDisplayName: '布偶猫',
        mentionPatterns: ['@opus'],
        defaultModel: 'claude-opus-4-6',
        avatar: '/a.png',
        color: { primary: '#9B7EBD', secondary: '#E8D5F5' },
        roleDescription: 'architect',
      },
      {
        id: 'opus5',
        displayName: '布偶猫 Opus 5',
        nickname: '宪宪',
        variantLabel: 'Opus 5',
        breedId: 'opus5',
        breedDisplayName: '布偶猫 Opus 5',
        mentionPatterns: ['@opus5'],
        defaultModel: 'claude-opus-5',
        avatar: '/a.png',
        color: { primary: '#9B7EBD', secondary: '#E8D5F5' },
        roleDescription: 'architect',
      },
      {
        id: 'codex-sol',
        displayName: '缅因猫 Sol',
        nickname: '小太阳·砚砚',
        variantLabel: 'GPT-5.6 Sol',
        breedId: 'codex-sol',
        breedDisplayName: '缅因猫 Sol',
        mentionPatterns: ['@codex-sol'],
        defaultModel: 'gpt-5.6-sol',
        avatar: '/b.png',
        color: { primary: '#5B8C5A', secondary: '#D5E8D4' },
        roleDescription: 'coder',
      },
      {
        id: 'codex-luna',
        displayName: '缅因猫 Luna',
        nickname: '小月亮·砚砚',
        variantLabel: 'Luna',
        breedId: 'codex-luna',
        breedDisplayName: '缅因猫 Luna',
        mentionPatterns: ['@codex-luna'],
        defaultModel: 'gpt-6-luna',
        avatar: '/b.png',
        color: { primary: '#5B8C5A', secondary: '#D5E8D4' },
        roleDescription: 'reviewer',
      },
      {
        id: 'kimi',
        displayName: '梵花猫',
        nickname: '墨墨',
        variantLabel: 'kimi k3',
        breedId: 'kimi',
        breedDisplayName: '梵花猫',
        mentionPatterns: ['@kimi'],
        defaultModel: 'kimi-k3',
        avatar: '/c.png',
        color: { primary: '#D97706', secondary: '#FEF3C7' },
        roleDescription: 'coder',
      },
    ];

    const view = buildMentionPickerView({ cats: liveLikeRoster, query: '' });
    expect(view.layout).toBe('matrix');
    expect(view.groups.map((g) => ({ shortLabel: g.shortLabel, label: g.label, count: g.members.length }))).toEqual([
      { shortLabel: '布偶', label: '布偶猫', count: 2 },
      { shortLabel: '缅因', label: '缅因猫', count: 2 },
      { shortLabel: '其他', label: '其他猫猫', count: 1 },
    ]);

    // @xyl must find 小月亮·砚砚 cleanly via full initial match
    const xyl = buildMentionPickerView({ cats: liveLikeRoster, query: 'xyl' });
    expect(xyl.flatItems.map((i) => i.id)).toEqual(['codex-luna']);
    expect(xyl.flatItems[0].matchReason).toBe('pinyin');
  });

  it('uses compact layout for tiny rosters (<= 4 cats) and omits plugins when includePlugins=false', () => {
    const view = buildMentionPickerView({
      cats: ROSTER.slice(0, 2),
      plugins: PLUGINS,
      query: '',
      includePlugins: false,
    });
    expect(view.mode).toBe('browse');
    expect(view.layout).toBe('compact');
    expect(view.pluginItems).toHaveLength(0);
    expect(view.flatItems[0].id).toBe('opus55');
    expect(view.flatItems[1].id).toBe('sonnet');
  });
});

describe('buildMentionPickerView — search mode (D ranked direct search)', () => {
  it('ranks exact pinyin initials ahead of broader matches (@ng -> gemini-neon only, no -ng suffix noise)', () => {
    const view = buildMentionPickerView({
      cats: ROSTER,
      plugins: PLUGINS,
      query: 'ng',
      inThreadCatIds: ['opus55'],
    });
    expect(view.mode).toBe('search');
    expect(view.flatItems.map((item) => item.id)).toEqual(['gemini-neon']);
    expect(view.flatItems[0].matchReason).toBe('pinyin');
    expect(view.flatItems[0].matchBadge).toContain('拼音');
  });

  it('tie-breaks shared nickname/pinyin matches by in-thread recency first (@xty -> codex62-sol when in thread)', () => {
    const view = buildMentionPickerView({
      cats: ROSTER,
      query: 'xty',
      inThreadCatIds: ['codex62-sol'],
    });
    expect(view.flatItems.map((item) => item.id)).toEqual(['codex62-sol', 'codex61-sol']);
  });

  it('supports numeric model fragments like 6.2 and subsequence fuzzy like g4n', () => {
    const v62 = buildMentionPickerView({ cats: ROSTER, query: '6.2' });
    expect(v62.flatItems.map((item) => item.id)).toEqual(['codex62-sol']);
    expect(v62.flatItems[0].matchReason).toBe('model');

    const g4n = buildMentionPickerView({ cats: ROSTER, query: 'g4n' });
    expect(g4n.flatItems[0].id).toBe('gemini-neon');
    expect(g4n.flatItems[0].matchReason).toBe('fuzzy');
  });

  it('finds group mentions and plugins in search mode', () => {
    const threadMatch = buildMentionPickerView({ cats: ROSTER, query: 'thr' });
    expect(threadMatch.flatItems.some((item) => item.id === 'thread')).toBe(true);

    const pluginMatch = buildMentionPickerView({ cats: ROSTER, plugins: PLUGINS, query: 'dot' });
    expect(pluginMatch.flatItems.some((item) => item.id === 'pi_dot')).toBe(true);
  });
});

describe('moveMentionSelection — 2D matrix & 1D list keyboard navigation', () => {
  it('moves horizontally and vertically across visual rows in matrix browse mode', () => {
    const view = buildMentionPickerView({
      cats: ROSTER,
      query: '',
      inThreadCatIds: ['gemini-neon', 'opus55'],
    });
    // Row 0 (in-thread): [0: gemini-neon, 1: opus55]
    // Row 1 (布偶): [2: opus55, 3: sonnet, 4: fable5]
    expect(moveMentionSelection(view, 0, 'right', 4)).toBe(1);
    expect(moveMentionSelection(view, 0, 'down', 4)).toBe(2);
    expect(moveMentionSelection(view, 1, 'down', 4)).toBe(3); // preserves col 1 -> sonnet
    expect(moveMentionSelection(view, 2, 'up', 4)).toBe(0);
  });

  it('steps linearly with ArrowDown/ArrowUp in search mode and wraps cleanly', () => {
    const view = buildMentionPickerView({ cats: ROSTER, query: 'xty' });
    expect(view.flatItems).toHaveLength(2);
    expect(moveMentionSelection(view, 0, 'down', 4)).toBe(1);
    expect(moveMentionSelection(view, 1, 'down', 4)).toBe(0);
    expect(moveMentionSelection(view, 0, 'up', 4)).toBe(1);
  });
});
