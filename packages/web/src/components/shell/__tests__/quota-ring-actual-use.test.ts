import { describe, expect, it } from 'vitest';
import type { AccountSelection, ProfileItem } from '../../hub-accounts.types';
import { buildQuotaRingModel } from '../quota-pin/quota-pin-model';

// F051 (docs/features/F051 "首页左侧栏四家额度竖条"): a bar answers how much the account members actually
// run on has left; other accounts stay in the expanded card as standby. F320 #7473: a confirmed choice can
// have no active member on it (members re-bound one by one, or all kept as overrides).
const now = Date.now();
const account = (id: string, remaining: number): ProfileItem => ({
  id,
  name: id,
  displayName: id,
  authType: 'oauth',
  kind: 'oauth',
  builtin: id === 'gemini',
  clientId: 'google',
  mode: 'subscription',
  hasApiKey: false,
  createdAt: '',
  updatedAt: '',
  agyQuotaReady: true,
  agyQuota: {
    owner: { accountRef: id, credentialVersion: `version-${id}` },
    observedAt: now,
    items: [
      {
        label: 'Gemini',
        usedPercent: remaining,
        percentKind: 'remaining',
        poolId: 'agy-gemini',
        resetsAt: new Date(now + 3_600_000).toISOString(),
      },
    ],
  },
});
const model = (memberAccount: string) =>
  buildQuotaRingModel({
    profiles: [account('gemini', 80), account('side', 50)],
    cats: [],
    agySelection: {
      state: 'selected',
      accountRef: 'side',
      members: [{ id: '烁烁', name: '烁烁', available: true, accountRef: memberAccount, bindingMode: 'override' }],
    } as AccountSelection,
    selectedAccountRefs: ['gemini', 'side'],
    now,
    language: 'zh',
  });
const entry = (m: ReturnType<typeof model>, id: string) => m.selectedEntries.find((e) => e.id === id);

describe('AGY bar follows the account members actually run on', () => {
  it('a confirmed choice nobody runs on: the bar reads the account in use, the choice stays standby with its reading', () => {
    const m = model('gemini');
    expect(m.summary.bars.find((bar) => bar.family === 'agy')?.remainingPercent).toBe(80);
    expect(entry(m, 'gemini')?.isActiveForFamily).toBe(true);
    expect(entry(m, 'side')?.isActiveForFamily).toBe(false);
    expect(entry(m, 'side')?.windows[0]?.remainingPercent).toBe(50);
  });

  it('a confirmed choice members run on stays the only active account', () => {
    const m = model('side');
    expect(m.summary.bars.find((bar) => bar.family === 'agy')?.remainingPercent).toBe(50);
    expect(entry(m, 'side')?.isActiveForFamily).toBe(true);
    expect(entry(m, 'gemini')?.isActiveForFamily).toBe(false);
  });
});
