import { describe, expect, it } from 'vitest';
import { getConnectorDefinition, isStaticConnectorId } from '../types/connector.js';

describe('Host connector definitions', () => {
  it('registers restart-recovery as a static Host connector with an SVG icon', () => {
    expect(isStaticConnectorId('restart-recovery')).toBe(true);
    expect(getConnectorDefinition('restart-recovery')).toEqual({
      id: 'restart-recovery',
      displayName: '重启接续',
      icon: { type: 'svg', iconId: 'refresh-cw' },
      themeColor: '#475569',
      description: '运行时重启或电脑睡眠后自动接续中断回合',
    });
  });
});
