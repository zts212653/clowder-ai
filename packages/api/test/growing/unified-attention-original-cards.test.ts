import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  ApprovalHubItem,
  ApprovalProducerId,
  ProfileUpdateProposal,
  RichCardBlock,
  SessionHandoffProposal,
} from '@cat-cafe/shared';
import Fastify from 'fastify';
import { approvalCardOrigin } from '../../src/domains/approval-hub/approval-card-presentation.js';
import { buildApprovalCardBlock } from '../../src/domains/approval-hub/buildApprovalCardBlock.js';
import { buildHandoffProposalCardBlock } from '../../src/domains/cats/services/session/sessionHandoffPropose.js';
import { MessageStore } from '../../src/domains/cats/services/stores/ports/MessageStore.js';
import { readCompanionDecisionProjection } from '../../src/routes/companion-decision-read-service.js';
import { buildProfileUpdateCardBlock } from '../../src/routes/profile-update-card-block.js';
import { emptyCollectiveSource, informationalOriginalFixture } from './informational-original-card.fixture.js';
import { approval } from './unified-attention-fixtures.js';

const ownerUserId = 'owner';
const requesterCatId = 'codex-sol';
const cardThreadId = 'thread-card';

function originalCard(producerId: 'F225' | 'F231', proposalId: string): RichCardBlock {
  const featureCard =
    producerId === 'F225'
      ? buildHandoffProposalCardBlock(handoffProposal(proposalId))
      : buildProfileUpdateCardBlock(profileProposal(proposalId));
  return buildApprovalCardBlock({ producerId, canonicalProposalId: proposalId }, featureCard) as RichCardBlock;
}

for (const feature of ['F193', 'F221', 'F260'] as const) {
  test(`${feature} verifies its real no-actions publication against the current owner snapshot`, async (t) => {
    const fixture = await informationalOriginalFixture(feature);
    t.after(fixture.close);
    const result = await fixture.project();
    assert.deepEqual(result.items[0]?.originalApprovalCard?.block, fixture.block);
    assert.deepEqual(result.items[0]?.originalApprovalCard?.cardRef, {
      ...fixture.envelope.approvalCardRef,
      blockId: fixture.block.id,
    });
    assert.equal(result.items[0]?.approval?.inlineApprovable, true);
    assert.equal(result.consistency.state, 'verified');
    assert.equal(result.totalCount, 1);
  });
}

test('F221 correction verifies the correction branch and exact suggested patch', async (t) => {
  const fixture = await informationalOriginalFixture('F221', true);
  t.after(fixture.close);
  const result = await fixture.project();
  assert.deepEqual(result.items[0]?.originalApprovalCard?.block, fixture.block);
});

test('Watcher taste approvals verify the anonymous original without revealing its requester on the card', async (t) => {
  const fixture = await informationalOriginalFixture('F221', true, { tasteInput: { sourceRole: 'watcher' } });
  t.after(fixture.close);
  const result = await fixture.project();
  assert.equal(fixture.stored.catId, null);
  assert.equal(result.items[0]?.approval?.detail?.sourceRole, 'watcher');
  assert.deepEqual(result.items[0]?.originalApprovalCard?.block, fixture.block);
  assert.equal(fixture.block.fields?.find((field) => field.label === '捕捉猫')?.value, '守望猫');
  assert.equal(result.totalCount, 1);
});

const informationMutations: Array<[string, (block: RichCardBlock) => RichCardBlock[]]> = [
  ['duplicate id', (block) => [block, { ...block, meta: undefined }]],
  ['duplicate stamp', (block) => [block, { ...block, id: 'another-card' }]],
  [
    'wrong producer',
    (block) => [{ ...block, meta: { approval: { ...(block.meta?.approval as object), producerId: 'F225' } } }],
  ],
  [
    'wrong proposal',
    (block) => [
      { ...block, meta: { approval: { ...(block.meta?.approval as object), canonicalProposalId: 'different' } } },
    ],
  ],
  ['empty actions', (block) => [{ ...block, actions: [] }]],
  [
    'injected action',
    (block) => [{ ...block, actions: [{ label: 'Approve', action: 'approve', payload: { proposalId: 'different' } }] }],
  ],
  ['changed id', (block) => [{ ...block, id: 'fake-card' }]],
  ['changed title', (block) => [{ ...block, title: 'Different decision' }]],
  ['changed body', (block) => [{ ...block, bodyMarkdown: 'Different original request' }]],
  ['changed tone', (block) => [{ ...block, tone: 'warning' }]],
  [
    'changed fields',
    (block) => [
      {
        ...block,
        fields: block.fields?.map((field, index) => (index === 0 ? { ...field, value: 'Different source' } : field)),
      },
    ],
  ],
  ['extra metadata', (block) => [{ ...block, meta: { ...block.meta, fakeAuthority: true } }]],
  [
    'extra stamp key',
    (block) => [{ ...block, meta: { approval: { ...(block.meta?.approval as object), authorized: true } } }],
  ],
];

for (const feature of ['F193', 'F221', 'F260'] as const) {
  test(`${feature} refuses altered informational cards while counting the canonical approvals`, async (t) => {
    const fixture = await informationalOriginalFixture(feature);
    t.after(fixture.close);
    const mutations = [
      ...informationMutations.map(
        ([name, mutate]) =>
          [
            name,
            (message: typeof fixture.stored) => ({
              ...message,
              extra: { ...message.extra, rich: { v: 1 as const, blocks: mutate(fixture.block) } },
            }),
          ] as const,
      ),
      ['foreign owner', (message: typeof fixture.stored) => ({ ...message, userId: 'foreign' })] as const,
      ['foreign thread', (message: typeof fixture.stored) => ({ ...message, threadId: 'foreign' })] as const,
      [
        'foreign message reference',
        (message: typeof fixture.stored) => ({ ...message, id: 'another-message' }),
      ] as const,
      [
        'foreign requester',
        (message: typeof fixture.stored) => ({
          ...message,
          from: { kind: 'agent' as const, catId: 'kimi' as never },
          catId: 'kimi' as never,
        }),
      ] as const,
      ['deleted', (message: typeof fixture.stored) => ({ ...message, deletedAt: Date.now() })] as const,
      ['tombstoned', (message: typeof fixture.stored) => ({ ...message, _tombstone: true })] as const,
      ['missing reference', () => null] as const,
    ];
    for (const [name, mutate] of mutations) {
      await t.test(name, async () => {
        const result = await fixture.project(mutate);
        assert.equal(result.items[0]?.originalApprovalCard, undefined);
        assert.equal(result.items[0]?.originalApprovalCardUnverified, true);
        assert.equal(result.consistency.state, 'verified');
        assert.equal(result.totalCount, 1);
        assert.equal(result.approvalCount, 1);
        assert.equal(result.personalView?.originalTotalCount, 1);
        assert.deepEqual(result.personalView?.groupCounts?.visible, { decisions: 1, userMentions: 0, other: 0 });
      });
    }
  });
}

test('proof withdrawal invalidates Ignore without settling the original proposal', async (t) => {
  const fixture = await informationalOriginalFixture('F221');
  t.after(fixture.close);
  const original = await fixture.project();
  const coordinate = original.items[0]?.preferenceCoordinate;
  assert.ok(coordinate);
  const ignored = [{ coordinate, ignoredAt: Date.now() }];
  assert.equal((await fixture.project(undefined, ignored)).items.length, 0);
  const changed = await fixture.project((message) => ({ ...message, deletedAt: Date.now() }), ignored);
  assert.equal(changed.items.length, 1);
  assert.notEqual(changed.items[0]?.preferenceCoordinate?.version, coordinate.version);
  assert.equal(fixture.taste.get('taste-one')?.status, 'pending');
});

test('F221 approving retains the same proof without ordinary pending authority', async (t) => {
  const fixture = await informationalOriginalFixture('F221');
  t.after(fixture.close);
  assert.ok(fixture.taste.claimForApproval('taste-one', 'owner'));
  const result = await fixture.project();
  assert.deepEqual(result.items[0]?.originalApprovalCard?.block, fixture.block);
  assert.equal(result.items[0]?.approval?.resolution, 'accepted');
  assert.equal(result.items[0]?.approval?.inlineApprovable, false);
});

for (const feature of ['F193', 'F221', 'F260'] as const) {
  test(`${feature} terminal source retires the original proof instead of creating a second lifecycle`, async (t) => {
    const fixture = await informationalOriginalFixture(feature);
    t.after(fixture.close);
    if (feature === 'F193') await fixture.dispatch.reject('dispatch-one', 'owner');
    else if (feature === 'F221') fixture.taste.markRejected('taste-one', 'declined', 'owner');
    else fixture.entity.markRejected('entity-one', 'owner');
    assert.equal((await fixture.project()).items.length, 0);
  });
}

function handoffProposal(proposalId: string): SessionHandoffProposal {
  return {
    kind: 'session_handoff',
    proposalId,
    status: 'pending',
    sourceThreadId: cardThreadId,
    sourceSessionId: 'session-one',
    sourceCatId: requesterCatId as never,
    sourceMessageId: 'origin-message',
    userId: ownerUserId,
    note: {
      proposalId,
      sourceSessionId: 'session-one',
      done: 'Finished the current step',
      nextSteps: 'Continue after approval',
      persistedAt: 10,
    },
    createdAt: 10,
    updatedAt: 10,
  };
}

function profileProposal(proposalId: string): ProfileUpdateProposal {
  return {
    proposalId,
    status: 'pending',
    sourceThreadId: cardThreadId,
    sourceInvocationId: 'invocation-one',
    sourceCatId: requesterCatId as never,
    targetLayer: 'primer',
    targetPath: 'relationship/sol-primer.md',
    beforeContent: 'before',
    baseContentHash: 'hash',
    afterContent: 'after',
    rationale: 'Keep the relationship fact current',
    signalProvenance: {
      kind: 'message-coordinate',
      sourceThreadId: cardThreadId,
      sourceMessageId: 'origin-message',
    },
    createdBy: ownerUserId,
    createdAt: 10,
  };
}

async function projectOriginalCard(input: {
  producerId?: 'F225' | 'F231';
  proposalId?: string;
  blocks?: RichCardBlock[];
  messageOwner?: string;
  messageRequester?: string;
  rowThreadId?: string;
  deleteMessage?: boolean;
  watcherProposal?: boolean;
  watcherAuthor?: boolean;
  includeHealthyApproval?: boolean;
}) {
  const producerId = input.producerId ?? 'F225';
  const proposalId = input.proposalId ?? 'proposal-one';
  const messages = new MessageStore();
  const stored = await messages.append({
    userId: input.messageOwner ?? ownerUserId,
    ...approvalCardOrigin((input.messageRequester ?? requesterCatId) as never, input.watcherAuthor),
    threadId: cardThreadId,
    content: 'canonical original approval card',
    mentions: [],
    timestamp: 10,
    extra: { rich: { v: 1, blocks: input.blocks ?? [originalCard(producerId, proposalId)] } },
  });
  if (input.deleteMessage) await messages.softDelete(stored.id, ownerUserId);
  const row: ApprovalHubItem = {
    ...approval(proposalId, producerId),
    requesterCatId,
    detail: input.watcherProposal ? { sourceRole: 'watcher' } : {},
    navigation: {
      state: 'anchored',
      originRef: { kind: 'message', threadId: input.rowThreadId ?? cardThreadId, messageId: 'origin-message' },
      approvalCardRef: { threadId: input.rowThreadId ?? cardThreadId, messageId: stored.id },
    },
  };
  const app = Fastify();
  app.get('/api/approval-hub/pending', async () => ({
    items: input.includeHealthyApproval ? [row, approval('healthy-proposal', 'F128')] : [row],
    coverage: { state: 'complete' },
  }));
  app.get('/api/entrusted-work/needs-me', async () => ({ ownerReads: [], coverage: { state: 'complete' } }));
  const result = await readCompanionDecisionProjection(
    app,
    ownerUserId,
    { offset: 0, limit: 20 },
    messages,
    undefined,
    undefined,
    undefined,
    undefined,
    emptyCollectiveSource,
  );
  await app.close();
  return { result, stored, row };
}

test('Watcher profile approvals verify their original system message and keep the exact count', async () => {
  const { result, stored } = await projectOriginalCard({
    producerId: 'F231',
    watcherProposal: true,
    watcherAuthor: true,
    blocks: [
      buildApprovalCardBlock(
        { producerId: 'F231', canonicalProposalId: 'proposal-one' },
        buildProfileUpdateCardBlock({ ...profileProposal('proposal-one'), sourceRole: 'watcher' }),
      ) as RichCardBlock,
    ],
  });
  assert.equal(stored.catId, null);
  assert.equal(result.items[0]?.originalApprovalCard?.cardRef.messageId, stored.id);
  assert.equal(result.consistency.state, 'verified');
  assert.equal(result.totalCount, 1);
});

test('a Watcher-author mismatch withholds proof for that item and keeps both owner approvals counted', async () => {
  const cases = [
    { watcherProposal: true, watcherAuthor: false },
    { watcherProposal: false, watcherAuthor: true },
  ];
  for (const authorship of cases) {
    const { result } = await projectOriginalCard({ producerId: 'F231', includeHealthyApproval: true, ...authorship });
    const damaged = result.items.find((item) => item.approval?.proposalId === 'proposal-one');
    assert.equal(damaged?.originalApprovalCard, undefined);
    assert.equal(damaged?.originalApprovalCardUnverified, true);
    assert.equal(
      result.items.find((item) => item.approval?.proposalId === 'healthy-proposal')?.approval?.resolution,
      'open',
    );
    assert.equal(result.consistency.state, 'verified');
    assert.equal(result.totalCount, 2);
  }
});

for (const producerId of ['F225', 'F231'] as const satisfies readonly ApprovalProducerId[]) {
  test(`${producerId} exposes the verified original approval card without changing inline authority`, async () => {
    const { result, stored } = await projectOriginalCard({ producerId });
    const item = result.items[0] as (typeof result.items)[number] & {
      originalApprovalCard?: {
        cardRef: { threadId: string; messageId: string; blockId: string };
        block: RichCardBlock;
      };
    };

    assert.equal(item.approval?.inlineApprovable, false);
    assert.deepEqual(item.originalApprovalCard?.cardRef, {
      threadId: cardThreadId,
      messageId: stored.id,
      blockId: originalCard(producerId, 'proposal-one').id,
    });
    assert.deepEqual(item.originalApprovalCard?.block, originalCard(producerId, 'proposal-one'));
    assert.equal(result.consistency.state, 'verified');
    assert.equal(result.totalCount, 1);
  });
}

for (const [name, mutate] of [
  ['foreign owner', () => ({ messageOwner: 'other-owner' })],
  ['foreign thread', () => ({ rowThreadId: 'other-thread' })],
  ['foreign requester', () => ({ messageRequester: 'other-cat' })],
  ['deleted card', () => ({ deleteMessage: true })],
  [
    'multiple ingress stamps',
    () => ({
      blocks: [originalCard('F225', 'proposal-one'), originalCard('F225', 'proposal-one')],
    }),
  ],
  ['wrong proposal stamp', () => ({ blocks: [originalCard('F225', 'another-proposal')] })],
  [
    'wrong action payload',
    () => {
      const block = originalCard('F225', 'proposal-one');
      return {
        blocks: [
          {
            ...block,
            actions: block.actions?.map((action, index) =>
              index === 0 ? { ...action, payload: { proposalId: 'another-proposal' } } : action,
            ),
          },
        ],
      };
    },
  ],
] as const) {
  test(`${name} withholds the original-card proof while keeping the owner approval counted`, async () => {
    const { result } = await projectOriginalCard(mutate());
    const item = result.items[0];
    assert.equal(item.originalApprovalCard, undefined);
    assert.equal(item.originalApprovalCardUnverified, true);
    assert.equal(result.consistency.state, 'verified');
    assert.equal(result.totalCount, 1);
  });
}
