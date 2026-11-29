import type { MatterPage, MatterWriteSnapshot } from '@cat-cafe/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryGroupMatterWrite } from '@/components/memory-groups/MemoryGroupMatterWrite';
import { MatterReadContent } from '@/components/reply-layers/MatterReadContent';
import { MemoryCorrectionCard } from '../MemoryCorrectionCard';
import { MemoryMatterDetail } from '../MemoryMatterDetail';
import { MemoryMatters } from '../MemoryMatters';
import { MemoryOwnerSource } from '../MemoryOwnerControls';
import { MemoryProfileProposals } from '../MemoryProfileProposals';
import { TasteMetadata } from '../MemoryTasteCard';
import type { TasteMemory } from '../taste-types';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('@/utils/api-client', () => ({ apiFetch }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props}>{children}</a>,
}));
vi.mock('@/hooks/useTeleport', () => ({ handleTeleportEvent: vi.fn() }));
vi.mock('@/hooks/useCatData', () => ({
  useCatData: () => ({
    isLoading: false,
    getCatById: (id: string) =>
      id === 'codex62-sol'
        ? {
            id: 'codex62-sol',
            nickname: '小太阳',
            displayName: '缅因猫 Sol',
            avatar: '/avatars/sol.png',
            color: { primary: '#d97706' },
          }
        : id === 'opus55'
          ? {
              id: 'opus55',
              nickname: '宪宪',
              displayName: '布偶猫',
              avatar: '/avatars/opus.png',
              color: { primary: '#7c3aed' },
            }
          : undefined,
  }),
}));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

it('shows underlying cat avatar with watcher eye badge and 「守望猫（某某）」 on TasteMetadata', async () => {
  const entry: TasteMemory = {
    id: 'taste-watcher-1',
    revision: `sha256:${'a'.repeat(64)}`,
    visibility: 'public',
    title: '功劳要记对',
    when: '2026-11-20',
    quotes: ['得知道是谁披着皮记的'],
    scene: '讨论守望猫署名',
    takeaway: '守望猫落库的记忆要带守望标志',
    tags: ['守望猫'],
    dimension: 'system-philosophy',
    catId: 'codex62-sol',
    sourceRole: 'watcher',
    recall: null,
  };
  await act(async () => root.render(<TasteMetadata entry={entry} />));
  expect(host.textContent).toContain('守望猫（小太阳）');
  const badge = host.querySelector('[data-testid="watcher-avatar-badge"]');
  expect(badge).not.toBeNull();
  expect(badge?.querySelector('svg')).not.toBeNull();
  expect(host.querySelector('[title="守望猫（小太阳）"]')).not.toBeNull();
});

it('shows watcher badge and 「守望猫（某某）」 on pending, approved, and rejected profile proposals as well as profile sources', async () => {
  const revision = `sha256:${'b'.repeat(64)}`;
  const approvedProposal = {
    proposalId: 'prop-approved',
    status: 'approved' as const,
    expectedRevision: revision,
    suggestedContent: '印印是公猫',
    rationale: '纠正称谓',
    sourceCatId: 'codex62-sol',
    sourceRole: 'watcher' as const,
    sourceThreadId: 'thread-1',
    createdAt: 100,
    decisionEndpointBase: '/api/profile-updates' as const,
    approvalState: 'anchored' as const,
    approvalCardRef: { threadId: 'thread-1', messageId: 'msg-1' },
  };
  const pendingProposal = {
    ...approvedProposal,
    proposalId: 'prop-pending',
    status: 'pending' as const,
  };
  const rejectedProposal = {
    ...approvedProposal,
    proposalId: 'prop-rejected',
    status: 'rejected' as const,
    rejectionReason: '暂不需要',
  };

  apiFetch.mockResolvedValue({
    ok: true,
    json: async () => ({
      status: 'ready',
      sources: [
        {
          label: '称谓讨论',
          occurredAt: 1000,
          canOpen: true,
          threadId: 'thread-1',
          messageId: 'msg-1',
          recorderCatId: 'codex62-sol',
          recorderSourceRole: 'watcher',
        },
      ],
    }),
  });

  await act(async () =>
    root.render(
      <>
        <MemoryProfileProposals
          proposals={[pendingProposal, approvedProposal, rejectedProposal]}
          revision={revision}
          current="旧内容"
        />
        <MemoryOwnerSource endpoint="/api/memory/profile/corpus/source?revision=rev1" />
      </>,
    ),
  );

  // Pending proposal also shows underlying cat avatar + eye badge + 「守望猫（小太阳）」
  const pendingSection = host.querySelector('[aria-label="待决定的画像更新"]');
  expect(pendingSection?.textContent).toContain('守望猫（小太阳）起草了新版本');
  expect(pendingSection?.querySelector('[data-testid="watcher-avatar-badge"]')).not.toBeNull();

  // Approved proposal shows watcher avatar badge + 「守望猫（小太阳）」
  const articles = [...host.querySelectorAll('article')];
  const approvedArticle = articles.find((node) => node.textContent?.includes('已接受'));
  expect(approvedArticle?.textContent).toContain('守望猫（小太阳）');
  expect(approvedArticle?.querySelector('[data-testid="watcher-avatar-badge"]')).not.toBeNull();

  // Rejected proposal also shows underlying cat avatar + eye badge + 「守望猫（小太阳）」
  const rejectedArticle = articles.find((node) => node.textContent?.includes('已拒绝'));
  expect(rejectedArticle?.textContent).toContain('守望猫（小太阳）的提案 · 已拒绝');
  expect(rejectedArticle?.querySelector('[data-testid="watcher-avatar-badge"]')).not.toBeNull();

  // Profile source row shows watcher recorder badge + 「守望猫（小太阳）」
  // Total: 1 pending capsule + 1 approved proposal + 1 rejected proposal + 1 profile source = 4
  expect(host.textContent).toContain('称谓讨论');
  expect(host.querySelectorAll('[data-testid="watcher-avatar-badge"]').length).toBe(4);
});

it('shows watcher avatar badge and 「守望猫（某某）」 across matter catalog, detail, entries, and write receipts', async () => {
  const matterPage: MatterPage = {
    matter: {
      matterId: 'matter-w1',
      title: '守望记下的事情',
      description: '守望猫写的说明',
      descriptionAuthor: { kind: 'agent', catId: 'codex62-sol' },
      descriptionAuthorRole: 'watcher',
      revision: 1,
      status: 'active',
      createdAt: 100,
      updatedAt: 200,
    },
    entries: [
      {
        entryId: 'entry-w1',
        status: 'active',
        sourceStatus: 'thread_only',
        summary: '守望猫写的条目归纳',
        summaryAuthor: { kind: 'agent', catId: 'codex62-sol' },
        summaryAuthorRole: 'watcher',
        attribution: 'author',
        source: { kind: 'thread', threadId: 'thread-w1', origin: 'invocation' },
      },
    ],
  };
  const writeSnapshot: MatterWriteSnapshot = {
    operation: 'edit',
    matter: { matterId: 'matter-w1', title: '守望记下的事情', revision: 2 },
    recordedAt: 300,
    writer: { kind: 'agent', catId: 'codex62-sol' },
    writerRole: 'watcher',
    descriptionChange: {
      before: '旧说明',
      after: '新说明',
      author: { kind: 'agent', catId: 'codex62-sol' },
      authorRole: 'watcher',
    },
    entries: [],
  };

  apiFetch.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/memory/matters?')) {
      return {
        ok: true,
        json: async () => ({
          items: [{ ...matterPage.matter, entryCount: 1 }],
        }),
      };
    }
    if (url.includes('/write-receipt?')) {
      return { ok: true, json: async () => writeSnapshot };
    }
    return { ok: true, json: async () => matterPage };
  });

  await act(async () =>
    root.render(
      <>
        <MemoryMatters />
        <MemoryMatterDetail matterId="matter-w1" />
        <MemoryGroupMatterWrite
          matterId="matter-w1"
          writeRef={{ actorKey: 'cat:codex62-sol', requestId: 'req-1', operation: 'edit', revision: 2 }}
        />
      </>,
    ),
  );

  // All 4 surfaces (catalog, detail description, entry summary, write receipt descriptionChange) render 「守望猫（小太阳）」 + watcher eye badge
  expect(host.textContent?.match(/守望猫（小太阳）/g)?.length).toBeGreaterThanOrEqual(4);
  expect(host.querySelectorAll('[data-testid="watcher-avatar-badge"]').length).toBeGreaterThanOrEqual(4);
});

it('renders watcher avatar badge on owner-audience MatterReadContent and anonymous fallback on masked payloads', async () => {
  const ownerRecallPage: MatterPage = {
    matter: {
      matterId: 'matter-owner-recall-1',
      title: '守望记下的事情',
      description: '守望猫写的说明',
      descriptionAuthor: { kind: 'agent', catId: 'codex62-sol' },
      descriptionAuthorRole: 'watcher',
      revision: 1,
      status: 'active',
      createdAt: 100,
      updatedAt: 200,
    },
    entries: [
      {
        entryId: 'entry-owner-recall-1',
        status: 'active',
        sourceStatus: 'thread_only',
        summary: '守望猫写的条目归纳',
        summaryAuthor: { kind: 'agent', catId: 'codex62-sol' },
        summaryAuthorRole: 'watcher',
        attribution: 'author',
        source: { kind: 'thread', threadId: 'thread-w1', origin: 'invocation' },
      },
    ],
  };

  await act(async () => root.render(<MatterReadContent page={ownerRecallPage} />));

  expect(host.textContent?.match(/守望猫（小太阳）的归纳（非原话）/g)?.length).toBe(2);
  expect(host.querySelectorAll('[data-testid="watcher-avatar-badge"]').length).toBe(2);

  const maskedPage: MatterPage = {
    matter: {
      ...ownerRecallPage.matter,
      matterId: 'matter-masked-1',
      descriptionAuthor: { kind: 'system', service: 'watcher-panel' },
    },
    entries: [
      {
        ...ownerRecallPage.entries[0],
        entryId: 'entry-masked-1',
        summaryAuthor: { kind: 'system', service: 'watcher-panel' },
      },
    ],
  };

  await act(async () => root.render(<MatterReadContent page={maskedPage} />));

  expect(host.textContent?.match(/守望猫的归纳（非原话）/g)?.length).toBe(2);
  expect(host.textContent).not.toContain('归纳作者未知');
  expect(host.textContent).not.toContain('小太阳');
  expect(host.querySelector('[data-testid="watcher-avatar-badge"]')).toBeNull();
});

it('shows watcher avatar badge and 「守望猫（某某）」 on pending MemoryCorrectionCard proposals', async () => {
  await act(async () =>
    root.render(
      <MemoryCorrectionCard
        proposal={{
          proposalId: 'corr-pending-1',
          status: 'pending',
          expectedRevision: 'rev-1',
          reason: 'outdated',
          sourceCatId: 'codex62-sol',
          sourceRole: 'watcher',
        }}
        revision="rev-1"
        noun="品味"
        endpoint="/api/taste-proposals/corr-pending-1"
        matchesReceipt={() => true}
        reread={() => {}}
      >
        <p>建议更正细节</p>
      </MemoryCorrectionCard>,
    ),
  );
  expect(host.textContent).toContain('守望猫（小太阳）');
  expect(host.querySelector('[data-testid="watcher-avatar-badge"]')).not.toBeNull();
  expect(host.querySelector('img[src="/avatars/sol.png"]')).not.toBeNull();
});
