import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { FileProfileRepository } from '../../../dist/domains/cats/services/profile/ProfileRepository.js';
import { hashContent, provenancePathFor } from '../../../dist/domains/cats/services/profile/writeProfileUpdate.js';
import { InMemoryProfileUpdateProposalStore } from '../../../dist/domains/cats/services/stores/ports/ProfileUpdateProposalStore.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import {
  createMemoryProfileProposalPort,
  resolveProfileProposalApprovalTarget,
} from '../../../dist/domains/plugin/host-surface/memory/approvals/memory-profile-proposals.js';

const owner = 'actual-profile-owner';
const pluginInstanceId = 'f231-profile-proposal-fixture';
const proposalId = 'profile-proposal-231';
const caseScope = { userId: owner, catId: 'user', threadId: 'default', invocationId: 'verified-browser-request' };

function fixture(overrides = {}, publication = 'anchored') {
  const repository = new FileProfileRepository({
    dataDir: mkdtempSync(join(tmpdir(), 'clowder-f231-proposals-')),
    relationshipKeyForCat: (catId) => (catId === 'codex-sol' ? 'new-persona' : undefined),
  });
  const store = new InMemoryProfileUpdateProposalStore();
  const proposal = store.create({
    proposalId,
    createdBy: owner,
    sourceThreadId: 'source-thread',
    sourceInvocationId: 'source-invocation',
    sourceCatId: 'codex-sol',
    targetLayer: 'primer',
    targetPath: 'relationship/pinned-persona-primer.md',
    beforeContent: 'before',
    baseContentHash: hashContent('before'),
    afterContent: 'after',
    rationale: 'Correct source',
    signalProvenance: {
      kind: 'message-coordinate',
      sourceThreadId: 'source-thread',
      sourceMessageId: 'source-message',
    },
    ...overrides,
  });
  if (publication === 'anchored') {
    store.commitEnvelope(proposalId, {
      canonicalProposalId: proposalId,
      sourceFeatureId: 'F231',
      ownerUserId: owner,
      requesterCatId: proposal.sourceCatId,
      originRef: { kind: 'message', threadId: proposal.sourceThreadId, messageId: 'source-message' },
      approvalCardRef: { threadId: proposal.sourceThreadId, messageId: 'approval-card' },
      createdAt: proposal.createdAt,
    });
  }
  if (publication === 'pre-metadata') {
    const get = store.get.bind(store);
    store.get = (id) => {
      const found = get(id);
      if (!found) return found;
      delete found.publication;
      return found;
    };
  }
  const port = createMemoryProfileProposalPort({ pluginInstanceId, assertActivation() {}, repository, store });
  return { repository, store, port, proposal };
}

function withScope(grant, work, overrides = {}) {
  return withPluginCallContext(
    pluginInstanceId,
    {
      ...caseScope,
      memoryProfileProposal: { proposalId, ...grant },
      assertCurrent: async () => {},
      ...overrides,
    },
    work,
  );
}

test('F231 Native binds Owner, exact proposal, publication, and rejection reason', async () => {
  const staged = fixture({}, 'staged');
  await assert.rejects(staged.port.readProfileProposal({ proposalId }), /access_denied/);
  await assert.rejects(
    withScope({}, () => staged.port.readProfileProposal({ proposalId: 'different-proposal' })),
    /access_denied/,
  );
  await withScope({}, async () => {
    const result = await staged.port.readProfileProposal({ proposalId });
    assert.equal(result.proposal.publicationState, 'staged');
  });
  await withScope(
    {},
    async () => {
      assert.deepEqual(await staged.port.readProfileProposal({ proposalId }), { status: 'foreign' });
    },
    { userId: 'foreign-owner' },
  );
  await withScope({ action: 'reject' }, async () => {
    assert.deepEqual(await staged.port.admitProfileProposalDecision({ proposalId, action: 'reject' }), {
      status: 'unavailable',
    });
    assert.equal(await staged.port.changeProfileProposal({ proposalId, action: 'reject' }), null);
  });

  const { port, store } = fixture();
  await withScope({ action: 'reject', rejectionReason: 'Browser reason' }, async () => {
    assert.deepEqual(await port.admitProfileProposalDecision({ proposalId, action: 'reject' }), { status: 'ready' });
    assert.equal(
      await port.changeProfileProposal({ proposalId, action: 'reject', rejectionReason: 'Other reason' }),
      null,
    );
    const rejected = await port.changeProfileProposal({
      proposalId,
      action: 'reject',
      rejectionReason: 'Browser reason',
    });
    assert.equal(rejected.status, 'rejected');
    assert.equal(store.get(proposalId).rejectedBy, owner);
    assert.equal(store.get(proposalId).rejectionReason, 'Browser reason');
  });
});

test('F231 Native shares the exact pinned primer lock and requires both crash checkpoints', async () => {
  const { port, store, repository, proposal } = fixture();
  const { lockKey, writtenPath, provenancePath } = resolveProfileProposalApprovalTarget(repository, proposal);
  assert.equal(lockKey, repository.primerPathForRelationship(owner, 'pinned-persona'));
  assert.equal(lockKey, writtenPath);
  assert.equal(provenancePath, provenancePathFor(repository.profileDir(owner), proposal));

  await withScope(
    { action: 'approve', lockKey: repository.primerPathForRelationship(owner, 'new-persona') },
    async () => {
      assert.deepEqual(await port.admitProfileProposalDecision({ proposalId, action: 'approve' }), {
        status: 'unavailable',
      });
      assert.equal(await port.changeProfileProposal({ proposalId, action: 'claim' }), null);
    },
  );
  await withScope({ action: 'approve', lockKey }, async () => {
    assert.deepEqual(await port.admitProfileProposalDecision({ proposalId, action: 'approve' }), {
      status: 'ready',
      relationshipKey: 'pinned-persona',
      writtenPath,
      provenancePath,
    });
    const change = (action) => port.changeProfileProposal({ proposalId, ...action });
    await assert.rejects(change({ action: 'checkpoint', step: 'content', writtenPath: 'arbitrary' }));
    assert.equal((await change({ action: 'claim' })).status, 'approving');
    assert.equal((await change({ action: 'rollback' })).status, 'pending');
    assert.equal((await change({ action: 'claim' })).status, 'approving');
    assert.equal(await change({ action: 'checkpoint', step: 'provenance' }), null);
    assert.equal((await change({ action: 'checkpoint', step: 'content' })).writtenPath, writtenPath);
    assert.equal(await change({ action: 'finalize' }), null);
    assert.equal(await change({ action: 'rollback' }), null);
  });
  assert.equal(store.get(proposalId).status, 'approving');
  assert.equal(store.get(proposalId).writtenPath, writtenPath);

  await withScope({ action: 'approve', lockKey }, async () => {
    const checkpoint = await port.changeProfileProposal({ proposalId, action: 'checkpoint', step: 'provenance' });
    assert.equal(checkpoint.writtenPath, writtenPath);
    assert.equal(checkpoint.provenancePath, provenancePath);
    assert.equal((await port.changeProfileProposal({ proposalId, action: 'finalize' })).status, 'approved');
  });
});

test('F231 Native retains legacy Capsule writes and refuses migrated cat-keyed primer targets', async () => {
  const capsule = fixture({ targetLayer: 'capsule', targetPath: 'capsule.md' }, 'pre-metadata');
  const { repository, proposal, port } = capsule;
  const legacyPath = repository.legacyCapsulePath(owner);
  mkdirSync(dirname(legacyPath), { recursive: true });
  writeFileSync(legacyPath, 'legacy profile file');
  const { lockKey, writtenPath } = resolveProfileProposalApprovalTarget(repository, proposal);
  assert.equal(lockKey, repository.capsulePath(owner));
  assert.equal(writtenPath, legacyPath);
  await withScope({ action: 'approve', lockKey }, async () => {
    assert.equal((await port.admitProfileProposalDecision({ proposalId, action: 'approve' })).writtenPath, legacyPath);
    assert.equal((await port.changeProfileProposal({ proposalId, action: 'claim' })).status, 'approving');
    assert.equal(
      (await port.changeProfileProposal({ proposalId, action: 'checkpoint', step: 'content' })).writtenPath,
      legacyPath,
    );
  });
  const oldPrimer = fixture({ targetPath: 'relationship/codex-sol-primer.md' });
  await withScope({ action: 'approve' }, async () => {
    const result = await oldPrimer.port.admitProfileProposalDecision({ proposalId, action: 'approve' });
    assert.equal(result.status, 'invalid_target');
    assert.match(result.error, /Legacy catId-keyed primer target/);
  });
});
