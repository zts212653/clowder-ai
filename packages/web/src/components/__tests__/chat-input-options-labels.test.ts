import { describe, expect, it } from 'vitest';
import { buildCatOptions, buildWhisperOptions } from '@/components/chat-input-options';
import type { CatData } from '@/hooks/useCatData';

const FAKE_CATS: CatData[] = [
  {
    id: 'gemini',
    displayName: '暹罗猫',
    color: { primary: '#5B9BD5', secondary: '#D6E9F8' },
    mentionPatterns: ['暹罗', '暹罗猫', 'gemini'],
    clientId: 'google',
    carrier: 'cli',
    defaultModel: 'gemini-3-pro',
    avatar: '/avatars/gemini.png',
    roleDescription: '视觉设计师',
    personality: '活泼有创意',
  },
];

const MIXED_CATS: CatData[] = [
  ...FAKE_CATS,
  {
    id: 'opus-fast',
    displayName: '布偶猫',
    variantLabel: '快',
    color: { primary: '#9B7EBD', secondary: '#E8D5F5' },
    mentionPatterns: [],
    clientId: 'anthropic',
    carrier: 'cli',
    defaultModel: 'opus-fast',
    avatar: '/avatars/opus.png',
    roleDescription: '快速变体',
    personality: 'kind',
  },
  {
    id: 'spark',
    displayName: '火花猫',
    color: { primary: '#F59E0B', secondary: '#FDE68A' },
    mentionPatterns: ['spark'],
    clientId: 'openai',
    carrier: 'cli',
    defaultModel: 'gpt-5.4-mini',
    avatar: '/avatars/spark.png',
    roleDescription: '精确点改',
    personality: 'fast',
    roster: {
      family: 'maine-coon',
      roles: ['coder'],
      lead: false,
      available: false,
      evaluation: 'disabled for test',
    },
  },
];

describe('chat input mention option labels', () => {
  it('uses official 暹罗猫 label/insert for gemini option', () => {
    const options = buildCatOptions(FAKE_CATS);
    const geminiOption = options.find((opt) => opt.id === 'gemini');
    expect(geminiOption).toBeDefined();
    expect(geminiOption?.label).toBe('@暹罗猫');
    expect(geminiOption?.insert).toBe('@暹罗 ');
  });

  it('offers one group mention for available cats sharing a displayed breed across IDs', () => {
    const breedDisplayName = '俄罗斯蓝猫';
    const options = buildCatOptions([
      { ...FAKE_CATS[0], id: 'qoder-max', breedId: 'qoder', breedDisplayName },
      { ...FAKE_CATS[0], id: 'qoder-flash', breedId: 'qoder-flash', breedDisplayName },
      { ...MIXED_CATS[2], id: 'qoder-disabled', breedId: 'qoder-disabled', breedDisplayName },
    ]);
    const groups = options.filter((option) => option.label === '@全体俄罗斯蓝猫');

    expect(groups).toMatchObject([{ insert: '@全体俄罗斯蓝猫 ', desc: '俄罗斯蓝猫全体（2 只已启用）' }]);
  });
});

describe('buildCatOptions vs buildWhisperOptions split', () => {
  it('buildCatOptions filters out cats with empty mentionPatterns', () => {
    const options = buildCatOptions(MIXED_CATS);
    const individuals = options.filter((opt) => !opt.isGroup);
    expect(individuals).toHaveLength(1);
    expect(individuals[0].id).toBe('gemini');
  });

  it('buildCatOptions filters out unavailable cats even when they have mention patterns', () => {
    const options = buildCatOptions(MIXED_CATS);
    expect(options.map((option) => option.id)).not.toContain('spark');
  });

  it('buildCatOptions places group mentions (@thread, @all) after individual cats', () => {
    const options = buildCatOptions(FAKE_CATS);
    const groups = options.filter((opt) => opt.isGroup);
    expect(groups.length).toBeGreaterThanOrEqual(2);
    expect(groups.find((g) => g.insert === '@thread ')).toBeDefined();
    expect(groups.find((g) => g.insert === '@all ')).toBeDefined();
    // Individual cats come before group mentions (groups are low-frequency)
    const lastIndividualIdx = options.reduce((max, opt, i) => (!opt.isGroup ? i : max), -1);
    const firstGroupIdx = options.findIndex((opt) => opt.isGroup);
    expect(lastIndividualIdx).toBeLessThan(firstGroupIdx);
  });

  it('buildWhisperOptions includes cats with empty mentionPatterns', () => {
    const options = buildWhisperOptions(MIXED_CATS);
    expect(options).toHaveLength(2);
    const fast = options.find((o) => o.id === 'opus-fast');
    expect(fast).toBeDefined();
    expect(fast?.label).toBe('@布偶猫（快）');
    expect(fast?.insert).toBe(''); // no mentionPatterns → empty insert
    expect(options.map((option) => option.id)).not.toContain('spark');
  });
});
