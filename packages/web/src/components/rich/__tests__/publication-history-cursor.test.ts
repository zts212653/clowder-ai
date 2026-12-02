import type { RichCardBlock } from '@cat-cafe/shared';
import { beforeEach, expect, it, vi } from 'vitest';
import { storeItem } from '@/components/shell/mailbox/__tests__/mailbox-fixtures';
import { apiFetch } from '@/utils/api-client';
import { observeApiSessionOwner } from '@/utils/api-session-identity';
import { readPersonMemorySource } from '../person-memory-proposal-source';
import { readEvalRepairPublication } from '../read-eval-repair-publication';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));
beforeEach(() => {
  vi.mocked(apiFetch).mockReset();
  observeApiSessionOwner('owner');
});

function fixture(feature: 'F266' | 'F276', mode: 'older' | 'missing-cursor' | 'repeated-cursor') {
  const ref = { ownerFeatureId: 'F266', ownerStateRef: 'asset:fixture', version: 'v1' };
  const item = storeItem({
    sourceFeatureId: feature,
    ownerUserId: 'owner',
    decisionMode: feature === 'F276' ? 'claim-select' : 'approve-reject',
    navigation: {
      state: 'anchored',
      originRef: { kind: 'message', threadId: 'thread', messageId: 'origin' },
      approvalCardRef: { threadId: 'thread', messageId: 'message' },
    },
    detail:
      feature === 'F276'
        ? { displayName: 'Fixture person', drafts: [{}], remainingDraftIds: ['draft'] }
        : {
            targetVersionRef: { ...ref, assetKind: 'fixture', assetId: 'asset' },
            ownerRef: ref,
            ownerAuthorizationRef: ref,
            expectedChange: 'Fixture repair',
            costAndRollback: 'Fixture rollback',
            withdrawalCondition: 'Fixture withdrawal',
          },
  });
  const block: RichCardBlock =
    feature === 'F276'
      ? {
          id: 'person-memory-p-1',
          kind: 'card',
          v: 1,
          title: 'Fixture person',
          actions: [{ label: '去审批', action: 'person-memory:open-approval-hub', payload: { candidateId: 'p-1' } }],
          meta: {
            kind: 'person_memory_proposal',
            candidateId: 'p-1',
            subjectDisplayName: 'Fixture person',
            envelopeRef: 'approval:F276:p-1',
            decisionSurface: 'approval_hub',
            status: 'pending_approval',
            approval: { producerId: 'F276', canonicalProposalId: 'p-1' },
          },
        }
      : {
          id: 'eval-repair-proposal-p-1',
          kind: 'card',
          v: 1,
          title: item.summary,
          bodyMarkdown: 'Fixture repair',
          tone: 'warning',
          fields: [
            { label: '成本与回滚', value: 'Fixture rollback' },
            { label: '撤回条件', value: 'Fixture withdrawal' },
            { label: '精确目标', value: 'v1' },
          ],
          actions: [
            { label: '批准', action: 'eval-repair:approve', payload: { proposalId: 'p-1' } },
            { label: '拒绝', action: 'eval-repair:reject', payload: { proposalId: 'p-1' } },
          ],
          meta: { approval: { producerId: 'F266', canonicalProposalId: 'p-1' } },
        };
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/session') return Response.json({ userId: 'owner' });
    if (String(path).startsWith('/api/person-memory-proposals/'))
      return Response.json({
        proposalId: 'p-1',
        status: 'pending_approval',
        remainingDraftIds: ['draft'],
        publicationState: 'anchored',
        approvalCardMessageId: 'message',
      });
    if (String(path).startsWith('/api/messages?')) {
      const before = new URL(String(path), 'http://fixture').searchParams.get('before');
      if (!before || mode !== 'older')
        return Response.json({
          messages: [{ id: 'boundary', timestamp: 100 }],
          hasMore: true,
          ...(mode === 'missing-cursor' ? {} : { historyPageCursor: '200:boundary' }),
        });
      return Response.json({
        messages:
          before === '200:boundary'
            ? [
                {
                  id: 'message',
                  userId: 'owner',
                  threadId: 'thread',
                  catId: item.requesterCatId,
                  extra: { rich: { blocks: [block] } },
                },
              ]
            : [],
        hasMore: false,
      });
    }
    return Response.json({ items: [item] });
  });
  const coordinate = { threadId: 'thread', messageId: 'message' };
  return async () =>
    feature === 'F266'
      ? readEvalRepairPublication(item, coordinate)
      : Boolean(await readPersonMemorySource('p-1', coordinate, block));
}

it.each([
  'F266',
  'F276',
] as const)('finds %s on an older timeline page despite a delayed boundary timestamp', async (feature) => {
  expect(await fixture(feature, 'older')()).toBe(true);
  expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => String(path).startsWith('/api/messages?'))).toHaveLength(2);
  expect(vi.mocked(apiFetch).mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
});

it.each([
  'F266',
  'F276',
] as const)('stops %s when the authoritative history cursor is missing or repeats', async (feature) => {
  for (const mode of ['missing-cursor', 'repeated-cursor'] as const) {
    vi.mocked(apiFetch).mockClear();
    expect(await fixture(feature, mode)()).toBe(false);
    expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => String(path).startsWith('/api/messages?'))).toHaveLength(
      mode === 'missing-cursor' ? 1 : 2,
    );
  }
});
