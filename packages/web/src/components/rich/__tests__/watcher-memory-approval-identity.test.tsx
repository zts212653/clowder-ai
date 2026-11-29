import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GenericApprovalItemCard } from '@/components/GenericApprovalItemCard';
import { SettledHistoryCard } from '@/components/SettledHistoryCard';
import { approvalRow, storeItem } from '@/components/shell/mailbox/__tests__/mailbox-fixtures';
import { useApprovalHeading } from '@/components/shell/mailbox/approval-heading';
import { HandledApprovalRow } from '@/components/shell/mailbox/HandledApprovalRow';
import { MailboxApprovalExplanation } from '@/components/shell/mailbox/MailboxApprovalExplanation';
import { useMailboxRowText } from '@/components/shell/mailbox/mailbox-row-text';
import type { SettledResultItem } from '@/components/shell/mailbox/settled-results-source';
import { DomainApprovalCard } from '../DomainApprovalCard';

vi.mock('@/utils/api-client', () => ({
  apiFetch: vi.fn(async () => Response.json({ status: 'pending', items: [] })),
  API_URL: 'http://localhost:3102',
}));
const mockCats: Record<
  string,
  {
    id: string;
    displayName: string;
    variantLabel?: string;
    nickname?: string;
    defaultModel: string;
    avatar: string;
    color: { primary: string };
  }
> = {
  'codex62-sol': {
    id: 'codex62-sol',
    displayName: '缅因猫 Sol',
    variantLabel: 'GPT-6.2 Sol',
    nickname: '小太阳·砚砚',
    defaultModel: 'gpt-6.2-sol',
    avatar: '/avatars/sol.png',
    color: { primary: '#d97706' },
  },
  'codex6-luna': {
    id: 'codex6-luna',
    displayName: '缅因猫 Luna',
    variantLabel: 'GPT-6 Luna',
    defaultModel: 'gpt-6-luna',
    avatar: '/avatars/luna.png',
    color: { primary: '#6366f1' },
  },
  'studio-cat': {
    id: 'studio-cat',
    displayName: 'studio-cat',
    variantLabel: 'GPT-6.2 Sol',
    defaultModel: 'gpt-6.2-sol',
    avatar: '/avatars/studio.png',
    color: { primary: '#0ea5e9' },
  },
  'nick-id-cat': {
    id: 'nick-id-cat',
    displayName: '缅因猫 Nick',
    nickname: 'nick-id-cat',
    variantLabel: 'GPT-6.2 Sol',
    defaultModel: 'gpt-6.2-sol',
    avatar: '/avatars/nick.png',
    color: { primary: '#10b981' },
  },
};

vi.mock('@/hooks/useCatNameResolver', () => ({
  useCatNameResolver: () => (id: string) => {
    const cat = mockCats[id];
    if (!cat) return id === 'default-user' ? 'co-creator' : id;
    return cat.variantLabel ? `${cat.displayName}（${cat.variantLabel}）` : cat.displayName;
  },
}));
vi.mock('@/hooks/useCatData', () => ({
  useCatData: () => ({
    getCatById: (id: string) => mockCats[id],
  }),
}));
vi.mock('@/components/shell/ShellCatAvatar', () => ({
  ShellCatAvatar: () => <span role="img" aria-label="真实猫头像" />,
}));
let root: Root, container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('React', React);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  window.localStorage.setItem('cat-cafe:shell-presentation', 'v2');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.removeItem('cat-cafe:shell-presentation');
  vi.unstubAllGlobals();
});
function Heading({ item }: { item: ReturnType<typeof storeItem> }) {
  const heading = useApprovalHeading(item);
  const row = useMailboxRowText(approvalRow(item));
  return (
    <>
      <p>
        {heading.lead}: {heading.title}
      </p>
      <output data-testid="row-identity">
        {JSON.stringify({ catId: row.catId, watcher: Boolean(row.watcher), lead: row.lead })}
      </output>
    </>
  );
}
for (const feature of ['F221', 'F231'] as const) {
  for (const watcher of [true, false]) {
    for (const mode of ['pending', 'accepted', 'rejected'] as const) {
      const settled = mode !== 'pending';
      it(`${feature} ${watcher ? 'watcher' : 'ordinary'} ${mode} keeps requester display truthful in every card surface`, async () => {
        const item = storeItem({
          sourceFeatureId: feature,
          requesterCatId: 'codex62-sol',
          summary: 'Original proposal',
          detail: { rationale: 'Keep the original notes', ...(watcher ? { sourceRole: 'watcher' } : {}) },
        });
        const settledItem = {
          ...item,
          resolution: mode === 'rejected' ? 'rejected' : 'accepted',
          decidedAt: 200,
          decidedBy: item.ownerUserId,
        } as SettledResultItem;
        await act(async () =>
          root.render(
            <>
              <Heading item={item} />
              <div data-testid="surface-explanation">
                <MailboxApprovalExplanation item={item} />
              </div>
              {settled ? (
                <div data-testid="surface-settled-card">
                  <SettledHistoryCard item={settledItem} />
                </div>
              ) : (
                <div data-testid="surface-generic-card">
                  <GenericApprovalItemCard item={item} />
                </div>
              )}
              {settled ? (
                <div data-testid="surface-handled-row">
                  <HandledApprovalRow
                    item={settledItem}
                    reread={() => {}}
                    authorizeOpen={() => true}
                    onOpenPlace={() => {}}
                  />
                </div>
              ) : feature === 'F221' ? (
                <div data-testid="surface-domain-card">
                  <DomainApprovalCard item={item} />
                </div>
              ) : null}
            </>,
          ),
        );
        if (settled) {
          const collapsedRow = container.querySelector('[data-testid="surface-handled-row"]');
          expect(collapsedRow).not.toBeNull();
          expect(collapsedRow?.querySelector('[data-testid="watcher-avatar-badge"]')).toBeNull();
          expect(collapsedRow?.querySelector('img[src="/avatars/sol.png"]')).toBeNull();
          expect(collapsedRow?.querySelector('[aria-label="真实猫头像"]')).toBeNull();
          if (watcher) {
            expect(collapsedRow?.textContent).toContain('守望猫（小太阳·砚砚）');
            expect(collapsedRow?.textContent).not.toContain('GPT-6.2 Sol');
            expect(collapsedRow?.textContent).not.toContain('缅因猫 Sol');
          } else {
            expect(collapsedRow?.textContent).toContain('缅因猫 Sol（GPT-6.2 Sol）');
            expect(collapsedRow?.textContent).not.toContain('守望猫（');
          }
          const expandBtn = container.querySelector('[data-testid="mailbox-history-row"] button');
          if (expandBtn) await act(async () => (expandBtn as HTMLButtonElement).click());
        }
        const surfaces = [
          container.querySelector('[data-testid="surface-explanation"]'),
          ...(settled
            ? [
                container.querySelector('[data-testid="surface-settled-card"]'),
                container.querySelector('[data-testid="surface-handled-row"]'),
              ]
            : [
                container.querySelector('[data-testid="surface-generic-card"]'),
                ...(feature === 'F221' ? [container.querySelector('[data-testid="surface-domain-card"]')] : []),
              ]),
        ];
        if (watcher) {
          expect(container.querySelector('[aria-label="真实猫头像"]')).toBeNull();
          expect(container.querySelector('[data-testid="row-identity"]')?.textContent).toContain(
            '"catId":"codex62-sol"',
          );
          expect(container.querySelector('[data-testid="row-identity"]')?.textContent).toContain('"watcher":true');
          expect(container.querySelector('[data-testid="row-identity"]')?.textContent).toContain(
            '"lead":"守望猫（小太阳·砚砚）"',
          );
          expect(container.querySelector('p')?.textContent).toContain('守望猫（小太阳·砚砚）:');
          expect(container.querySelector('p')?.textContent).not.toContain('GPT-6.2 Sol');
          for (const surface of surfaces) {
            expect(surface).not.toBeNull();
            expect(surface?.textContent).toContain('守望猫（小太阳·砚砚）');
            expect(surface?.textContent).not.toContain('GPT-6.2 Sol');
            expect(surface?.querySelector('[data-testid="watcher-avatar-badge"]')).not.toBeNull();
            expect(surface?.querySelector('img[src="/avatars/sol.png"]')).not.toBeNull();
          }
        } else {
          expect(container.textContent).toContain('缅因猫 Sol（GPT-6.2 Sol）');
          expect(container.textContent).not.toContain('守望猫（');
          expect(container.querySelector('[data-testid="watcher-avatar-badge"]')).toBeNull();
          expect(container.querySelector('[data-testid="row-identity"]')?.textContent).toContain(
            '"catId":"codex62-sol"',
          );
          expect(container.querySelector('[data-testid="row-identity"]')?.textContent).toContain('"watcher":false');
          expect(container.querySelector('[data-testid="row-identity"]')?.textContent).toContain(
            '"lead":"缅因猫 Sol（GPT-6.2 Sol）"',
          );
        }
      });
    }
  }
}

it('falls back to short displayName without variantLabel when watcher member has no nickname', async () => {
  const item = storeItem({
    sourceFeatureId: 'F221',
    requesterCatId: 'codex6-luna',
    summary: 'Original proposal',
    detail: { rationale: 'Keep notes', sourceRole: 'watcher' },
  });
  const settledItem = {
    ...item,
    resolution: 'accepted',
    decidedAt: 200,
    decidedBy: item.ownerUserId,
  } as SettledResultItem;
  await act(async () =>
    root.render(
      <>
        <Heading item={item} />
        <div data-testid="surface-handled-row">
          <HandledApprovalRow item={settledItem} reread={() => {}} authorizeOpen={() => true} onOpenPlace={() => {}} />
        </div>
      </>,
    ),
  );
  const collapsedRow = container.querySelector('[data-testid="surface-handled-row"]');
  expect(collapsedRow?.textContent).toContain('守望猫（缅因猫 Luna）');
  expect(collapsedRow?.textContent).not.toContain('GPT-6 Luna');
  expect(collapsedRow?.querySelector('[data-testid="watcher-avatar-badge"]')).toBeNull();
  expect(container.querySelector('[data-testid="row-identity"]')?.textContent).toContain(
    '"lead":"守望猫（缅因猫 Luna）"',
  );
});

it.each([
  ['studio-cat', '守望猫（studio-cat）'],
  ['nick-id-cat', '守望猫（nick-id-cat）'],
] as const)('keeps registered short name without variantLabel when %s matches its own catId', async (catId, expectedLabel) => {
  const item = storeItem({
    sourceFeatureId: 'F221',
    requesterCatId: catId,
    summary: 'Original proposal',
    detail: { rationale: 'Keep notes', sourceRole: 'watcher' },
  });
  const settledItem = {
    ...item,
    resolution: 'accepted',
    decidedAt: 200,
    decidedBy: item.ownerUserId,
  } as SettledResultItem;
  await act(async () =>
    root.render(
      <>
        <Heading item={item} />
        <div data-testid="surface-handled-row">
          <HandledApprovalRow item={settledItem} reread={() => {}} authorizeOpen={() => true} onOpenPlace={() => {}} />
        </div>
      </>,
    ),
  );
  const collapsedRow = container.querySelector('[data-testid="surface-handled-row"]');
  expect(collapsedRow?.textContent).toContain(expectedLabel);
  expect(collapsedRow?.textContent).not.toContain('GPT-6.2 Sol');
  expect(collapsedRow?.querySelector('[data-testid="watcher-avatar-badge"]')).toBeNull();
  expect(container.querySelector('[data-testid="row-identity"]')?.textContent).toContain(`"lead":"${expectedLabel}"`);
  expect(container.querySelector('p')?.textContent).toContain(`${expectedLabel}:`);
  expect(container.querySelector('p')?.textContent).not.toContain('GPT-6.2 Sol');

  const expandBtn = container.querySelector('[data-testid="mailbox-history-row"] button');
  if (expandBtn) await act(async () => (expandBtn as HTMLButtonElement).click());
  expect(collapsedRow?.textContent).toContain(expectedLabel);
  expect(collapsedRow?.textContent).not.toContain('GPT-6.2 Sol');
  expect(collapsedRow?.querySelector('[data-testid="watcher-avatar-badge"]')).not.toBeNull();
});

it('degrades to anonymous 守望猫 across collapsed row, pending lead, and heading when member data is missing', async () => {
  const item = storeItem({
    sourceFeatureId: 'F231',
    requesterCatId: 'missing-watcher-cat',
    summary: 'Original proposal',
    detail: { rationale: 'Keep notes', sourceRole: 'watcher' },
  });
  const settledItem = {
    ...item,
    resolution: 'rejected',
    decidedAt: 200,
    decidedBy: item.ownerUserId,
  } as SettledResultItem;
  await act(async () =>
    root.render(
      <>
        <Heading item={item} />
        <div data-testid="surface-handled-row">
          <HandledApprovalRow item={settledItem} reread={() => {}} authorizeOpen={() => true} onOpenPlace={() => {}} />
        </div>
      </>,
    ),
  );
  const collapsedRow = container.querySelector('[data-testid="surface-handled-row"]');
  expect(collapsedRow?.textContent).toContain('Original proposal · 守望猫');
  expect(collapsedRow?.textContent).not.toContain('守望猫（');
  expect(collapsedRow?.textContent).not.toContain('missing-watcher-cat');
  expect(container.querySelector('[data-testid="row-identity"]')?.textContent).toContain('"lead":"守望猫"');
  expect(container.querySelector('p')?.textContent).toBe('守望猫: Original proposal');
});
