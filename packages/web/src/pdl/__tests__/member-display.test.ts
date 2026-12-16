import { expect, it } from 'vitest';
import { memberDisplayLine, memberFullName } from '../member-display';

const follow = { followDefault: '跟随本机默认', followSuffix: '跟随本机' };

it('shows the resolved local default instead of an empty model', () => {
  expect(
    memberFullName({
      breed: '布偶猫',
      name: '宪宪',
      modelLabel: 'claude-opus-5-5[1m]',
      effort: 'xhigh',
      followsLocal: true,
      ...follow,
    }),
  ).toBe('布偶猫 · 宪宪 · claude-opus-5-5[1m] xhigh · 跟随本机');
});

it('falls back to the follow-default wording before the catalog arrives', () => {
  expect(memberDisplayLine({ name: '宪宪', followsLocal: true, ...follow })).toBe('跟随本机默认');
  expect(memberFullName({ breed: '布偶猫', name: '宪宪', followsLocal: true, ...follow })).toBe(
    '布偶猫 · 宪宪 · 跟随本机默认',
  );
});

it('keeps an explicit member model free of the follow suffix', () => {
  expect(memberFullName({ breed: '布偶猫', name: '宪宪', model: 'gpt-5', effort: 'high' })).toBe(
    '布偶猫 · 宪宪 · gpt-5 high',
  );
  expect(memberFullName({ name: '宪宪' })).toBe('宪宪');
});
