import { describe, expect, it } from 'vitest';
import { dshModelLabel } from '../dsh-model-label';

describe('DSH saved model display', () => {
  it.each([
    ['["gateway","flash"]', 'flash · gateway'],
    ['  ["gateway", "flash"]', 'flash · gateway'],
    [['gateway', 'flash'], 'flash · gateway'],
    ['plain-model', 'plain-model'],
    [' {"provider":"retired","model":"old"} ', '已保存的模型'],
    ['{"model"', '已保存的模型'],
    [{ provider: 'retired', model: 'old' }, '已保存的模型'],
    [['{"provider":"private"}', 'x'], '已保存的模型'],
    ['["provider"', '已保存的模型'],
    [['provider'], '已保存的模型'],
    ['["provider",null]', '已保存的模型'],
  ])('shows the readable route for %j', (route, expected) => {
    expect(dshModelLabel(route)).toBe(expected);
  });
});
