import { describe, expect, it } from 'vitest';
import {
  formatCatDisplayName,
  resolveCatDisplayName,
  resolveCatShortName,
  resolveCatTechnicalLabel,
} from '../cat-display-name';

describe('cat display-name projection', () => {
  it('uses displayName with the configured variant suffix', () => {
    expect(formatCatDisplayName({ displayName: '缅因猫', variantLabel: 'sol' })).toBe('缅因猫（sol）');
  });

  it('uses displayName without adding an empty suffix', () => {
    expect(formatCatDisplayName({ displayName: ' 缅因猫 ', variantLabel: ' ' })).toBe('缅因猫');
  });

  it('does not repeat a variant already present in displayName', () => {
    expect(formatCatDisplayName({ displayName: '布偶猫 Fable', variantLabel: 'fable' })).toBe('布偶猫 Fable');
  });

  it('falls back to the stable catId for unknown or unloaded members', () => {
    expect(resolveCatDisplayName('cat-retired', () => undefined)).toBe('cat-retired');
  });

  it('keeps catId as secondary provenance on technical surfaces', () => {
    expect(resolveCatTechnicalLabel('cat-sol', () => ({ displayName: '缅因猫', variantLabel: 'sol' }))).toBe(
      '缅因猫（sol） · cat-sol',
    );
    expect(resolveCatTechnicalLabel('cat-retired', () => undefined)).toBe('cat-retired');
  });

  it('resolves short familiar names from nickname first, then displayName without variantLabel, or undefined when missing', () => {
    expect(
      resolveCatShortName('codex62-sol', () => ({
        displayName: '缅因猫 Sol',
        variantLabel: 'GPT-6.2 Sol',
        nickname: '小太阳·砚砚',
      })),
    ).toBe('小太阳·砚砚');
    expect(
      resolveCatShortName('codex6-luna', () => ({
        displayName: '缅因猫 Luna',
        variantLabel: 'GPT-6 Luna',
      })),
    ).toBe('缅因猫 Luna');
    expect(
      resolveCatShortName('studio-cat', () => ({
        displayName: 'studio-cat',
        variantLabel: 'GPT-6.2 Sol',
      })),
    ).toBe('studio-cat');
    expect(resolveCatShortName('cat-retired', () => undefined)).toBeUndefined();
  });
});
