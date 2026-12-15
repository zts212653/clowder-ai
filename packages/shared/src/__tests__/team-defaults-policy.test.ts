import { describe, expect, it } from 'vitest';
import { allocateTeamModels, parseTeamDefaultsPolicy } from '../team-defaults-policy.js';

const models = [
  '  Alpha-V4-Flash-CodeAgent  ',
  'Beta-5.3-Auto(CloudA)',
  'Alpha-V4-Flash(CloudB)',
  'Legacy-Max(CloudA)',
];

describe('default team model policy', () => {
  it('walks tiers in order, stops at the first unused match and never repeats a model', () => {
    const policy = parseTeamDefaultsPolicy({
      preferredClient: '  CodeAgent ',
      uniqueModels: true,
      modelTiers: [
        { endsWith: 'codeagent' },
        { startsWith: ' alpha-', notEndsWith: 'CodeAgent' },
        { startsWith: 'BETA-' },
      ],
      fallbackExcludeContains: [' legacy '],
    });
    expect(policy?.preferredClient).toBe('CodeAgent');
    expect(allocateTeamModels(policy, models)).toEqual([
      'Alpha-V4-Flash-CodeAgent',
      'Alpha-V4-Flash(CloudB)',
      'Beta-5.3-Auto(CloudA)',
    ]);
  });

  it('skips a tier with no remaining match and falls back to the first non-excluded unused model', () => {
    const policy = parseTeamDefaultsPolicy({
      modelTiers: [{ startsWith: 'missing-' }],
      fallbackExcludeContains: ['legacy'],
    });
    expect(allocateTeamModels(policy, ['Legacy-Max', 'Gamma-One', 'Delta-Two'])).toEqual([
      'Gamma-One',
      'Delta-Two',
      'Legacy-Max',
    ]);
  });

  it('prefers explicit preferContains matches, then the longer identifier, then list order', () => {
    const preferred = parseTeamDefaultsPolicy({
      modelTiers: [{ startsWith: 'alpha-', preferContains: ['cloudb'] }],
    });
    expect(allocateTeamModels(preferred, ['Alpha-Longer-Identifier', 'Alpha-CloudB', 'Alpha-Other'], 2)).toEqual([
      'Alpha-CloudB',
      'Alpha-Longer-Identifier',
    ]);
    const longest = parseTeamDefaultsPolicy({ modelTiers: [{ startsWith: 'alpha-' }] });
    expect(allocateTeamModels(longest, ['Alpha-A', 'Alpha-Long', 'Alpha-B'], 2)).toEqual(['Alpha-Long', 'Alpha-A']);
    const tied = parseTeamDefaultsPolicy({ modelTiers: [{ startsWith: 'alpha-' }] });
    expect(allocateTeamModels(tied, ['Alpha-A', 'Alpha-B'], 2)).toEqual(['Alpha-A', 'Alpha-B']);
  });

  it('matches keys and values without regard to case or surrounding whitespace', () => {
    const policy = parseTeamDefaultsPolicy({
      modelTiers: [{ startsWith: ' ALPHA-', contains: 'flash', notContains: 'legacy' }],
      fallbackExcludeContains: ['  BETA  '],
    });
    expect(allocateTeamModels(policy, [' Alpha-V4-Flash(CloudB) ', 'beta-five', 'gamma'])).toEqual([
      'Alpha-V4-Flash(CloudB)',
      'gamma',
      'beta-five',
    ]);
  });

  it('degrades gracefully when the runtime catalog has fewer models than cats', () => {
    const policy = parseTeamDefaultsPolicy({ modelTiers: [{ endsWith: 'CodeAgent' }] });
    expect(allocateTeamModels(policy, ['Alpha-CodeAgent', 'Beta'])).toEqual(['Alpha-CodeAgent', 'Beta', undefined]);
    expect(allocateTeamModels(policy, [])).toEqual([undefined, undefined, undefined]);
  });

  it('only reuses models when uniqueModels is explicitly false', () => {
    const unique = parseTeamDefaultsPolicy({ modelTiers: [{ endsWith: 'CodeAgent' }] });
    expect(allocateTeamModels(unique, ['Alpha-CodeAgent', 'Beta'], 2)).toEqual(['Alpha-CodeAgent', 'Beta']);
    const reusable = parseTeamDefaultsPolicy({
      uniqueModels: false,
      modelTiers: [{ endsWith: 'CodeAgent' }],
    });
    expect(allocateTeamModels(reusable, ['Alpha-CodeAgent', 'Beta'], 2)).toEqual([
      'Alpha-CodeAgent',
      'Alpha-CodeAgent',
    ]);
  });

  it('advances the tier cursor so a three-variant second tier cannot starve the third tier', () => {
    const tieredModels = [
      'Alpha-CodeAgent',
      'Beta-5.3(CloudA)',
      'Beta-5.3(CloudB)',
      'Beta-5.3(CloudC)',
      'Gamma-4.1(CloudA)',
      'Gamma-4.1(CloudB)',
      'Gamma-4.1(CloudC)',
      'Legacy-Max',
    ];
    const policy = parseTeamDefaultsPolicy({
      modelTiers: [{ endsWith: 'CodeAgent' }, { startsWith: 'Beta-' }, { startsWith: 'Gamma-' }],
    });
    expect(allocateTeamModels(policy, tieredModels)).toEqual([
      'Alpha-CodeAgent',
      'Beta-5.3(CloudA)',
      'Gamma-4.1(CloudA)',
    ]);
  });

  it('wraps the cursor only after the last tier when the first tier has no match', () => {
    const tieredModels = [
      'Beta-5.3(CloudA)',
      'Beta-5.3(CloudB)',
      'Beta-5.3(CloudC)',
      'Gamma-4.1(CloudA)',
      'Gamma-4.1(CloudB)',
      'Gamma-4.1(CloudC)',
      'Legacy-Max',
    ];
    const policy = parseTeamDefaultsPolicy({
      modelTiers: [{ endsWith: 'CodeAgent' }, { startsWith: 'Beta-' }, { startsWith: 'Gamma-' }],
      fallbackExcludeContains: ['Legacy'],
    });
    const assigned = allocateTeamModels(policy, tieredModels);
    expect(assigned.slice(0, 2)).toEqual(['Beta-5.3(CloudA)', 'Gamma-4.1(CloudA)']);
    expect(assigned[2]).toBeDefined();
    expect(new Set(assigned).size).toBe(3);
    expect(assigned[2]).not.toBe('Legacy-Max');
  });

  it('rejects malformed policies and treats an empty policy as disabled', () => {
    expect(parseTeamDefaultsPolicy(null)).toBeUndefined();
    expect(parseTeamDefaultsPolicy([])).toBeUndefined();
    expect(parseTeamDefaultsPolicy({})).toBeUndefined();
    expect(parseTeamDefaultsPolicy({ preferredClient: 1 })).toBeUndefined();
    expect(parseTeamDefaultsPolicy({ uniqueModels: 'true' })).toBeUndefined();
    expect(parseTeamDefaultsPolicy({ modelTiers: {} })).toBeUndefined();
    expect(parseTeamDefaultsPolicy({ modelTiers: [{}] })).toBeUndefined();
    expect(parseTeamDefaultsPolicy({ modelTiers: [{ startsWith: 3 }] })).toBeUndefined();
    expect(parseTeamDefaultsPolicy({ fallbackExcludeContains: 'not-an-array' })).toBeUndefined();
    expect(parseTeamDefaultsPolicy({ modelTiers: [{ startsWith: '  ' }] })).toBeUndefined();
  });
});
