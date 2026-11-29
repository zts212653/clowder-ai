import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { timelineMessageKind } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { digestRichBlocks } from '../dist/domains/cats/services/agents/routing/route-helpers.js';
import { InMemoryContextEpochStore } from '../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { TaskStore } from '../dist/domains/cats/services/stores/ports/TaskStore.js';
import { LiveContextGate } from '../dist/domains/concierge/live/host/live-controlled-context.js';
import { bindLiveRecoveryHost } from '../dist/domains/concierge/live/host/live-recovery-binding.js';
import { IndexBuilder } from '../dist/domains/memory/IndexBuilder.js';
import { SqliteEvidenceStore } from '../dist/domains/memory/SqliteEvidenceStore.js';
import { projectThreadMessageSummary } from '../dist/domains/memory/thread-summary-projection.js';
import { tasteDecisionSnapshot } from '../dist/domains/taste/services/taste-decision-snapshot.js';
import { evidenceRoutes } from '../dist/routes/evidence.js';
import { createCallbackContextFixture } from './helpers/callback-context-fixture.js';
import { watcherMemoryOriginFixture } from './helpers/watcher-memory-origin-fixture.js';

for (const target of ['profile', 'taste']) {
  test(`watcher ${target} can submit an earlier owner original through remember`, async (t) => {
    const f = await watcherMemoryOriginFixture(t);
    const response = await f.post(f.draft(target, f.human.id));
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().results[0].statusCode, 200, response.body);
    assert.equal(response.json().messageId, undefined, 'tool results must not create a public group card');
    const [proposal] = await f.pending(target);
    assert.ok(proposal);
    const sourceId = target === 'profile' ? proposal.signalProvenance.sourceMessageId : proposal.sourceMessageId;
    assert.equal(sourceId, f.human.id);
    assert.equal(proposal.publication.envelope.originRef.messageId, f.human.id);
  });

  test(`successful watcher ${target} retains an anonymous, actionable approval card across recovery`, async (t) => {
    const f = await watcherMemoryOriginFixture(t, { humanOrigin: true });
    const payload = f.draft(target, f.human.id, 'same-request');
    const first = await f.post(payload);
    assert.equal(first.json().results[0].statusCode, 200, first.body);
    assert.equal(first.json().messageId, undefined, 'no extra submission-result card');
    const [proposal] = await f.pending(target);
    const envelope = proposal.publication.envelope;
    assert.equal(envelope.requesterCatId, 'codex62-sol', 'canonical audit identity stays truthful');
    const card = await f.messages.getById(envelope.approvalCardRef.messageId);
    assert.equal(card.from.kind, 'system');
    assert.equal(card.from.service, 'watcher-panel');
    assert.equal(
      timelineMessageKind(card.from, Boolean(card.source)),
      'connector',
      'history must render the approval rich card',
    );
    assert.doesNotMatch(JSON.stringify(card), /codex62-sol/, 'persisted thread card cannot reveal the watcher');
    assert.ok(
      card.extra.rich.blocks.some((b) => b.meta?.approval?.canonicalProposalId === envelope.canonicalProposalId),
    );
    assert.equal((await f.messages.getByThread('thread', 100)).filter((m) => m.extra?.rich).length, 1);
    await f.laterOrdinary();
    const retry = await f.post(payload);
    assert.equal(retry.json().results[0].statusCode, 200, retry.body);
    assert.equal((await f.pending(target)).length, 1);
    const connectors = f.broadcasts
      .filter(([, event]) => event === 'connector_message')
      .map(([, , data]) => data.message);
    assert.ok(connectors.length >= 1);
    assert.doesNotMatch(JSON.stringify(connectors), /codex62-sol/, 'broadcast connector payload cannot reveal watcher');
    assert.ok(connectors.every((m) => m.from.kind === 'system' && !m.catId));
    assert.ok(connectors.every((m) => timelineMessageKind(m.from, Boolean(m.source)) === 'connector'));
  });

  test(`owner can approve a watcher ${target} from the existing HTTP approval lane`, async (t) => {
    const f = await watcherMemoryOriginFixture(t);
    const submitted = await f.post(f.draft(target, f.human.id));
    assert.equal(submitted.json().results[0].statusCode, 200, submitted.body);
    const [proposal] = await f.pending(target);
    const id = target === 'profile' ? proposal.proposalId : proposal.id;
    const path = `/api/${target === 'profile' ? 'profile-updates' : 'taste-proposals'}/${id}`;
    const session = await f.app.inject({ method: 'GET', url: '/api/session' });
    const headers = {
      cookie: session.headers['set-cookie'].split(';', 1)[0],
      origin: 'http://localhost:3003',
      'x-csrf-token': session.json().csrfToken,
    };
    const detail = await f.app.inject({ method: 'GET', url: path, headers });
    assert.equal(detail.statusCode, 200, detail.body);
    assert.equal(detail.json().sourceRole, 'watcher');
    assert.equal(target === 'profile' ? detail.json().sourceCatId : detail.json().catId, 'codex62-sol');

    const cliDetail = await f.app.inject({
      method: 'GET',
      url: path,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(cliDetail.statusCode, 200, cliDetail.body);
    assert.doesNotMatch(cliDetail.body, /codex62-sol/, 'header-only identity must not read watcher attribution');
    const mixedHeaderDetail = await f.app.inject({
      method: 'GET',
      url: path,
      headers: { ...headers, 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(mixedHeaderDetail.statusCode, 200, mixedHeaderDetail.body);
    assert.doesNotMatch(
      mixedHeaderDetail.body,
      /codex62-sol/,
      'mixed header identity must not read watcher attribution',
    );
    const callbackHeaderDetail = await f.app.inject({
      method: 'GET',
      url: path,
      headers: { ...headers, 'x-callback-token': 'cat-callback' },
    });
    assert.equal(callbackHeaderDetail.statusCode, 401, callbackHeaderDetail.body);
    assert.doesNotMatch(
      callbackHeaderDetail.body,
      /codex62-sol/,
      'agent callback header must not read watcher attribution',
    );
    const approved = await f.app.inject({
      method: 'POST',
      url: `${path}/approve`,
      headers,
      payload: target === 'taste' ? { decisionDigest: tasteDecisionSnapshot(proposal).digest } : {},
    });
    assert.equal(approved.statusCode, 200, approved.body);
    assert.equal(approved.json().status, 'approved');
    if (target === 'profile')
      assert.equal(
        f.repository.readPrimer(f.repository.scope('alice', 'codex62-sol')).content,
        'Keep replies understandable',
      );
    else assert.equal(f.writes.length, 1);
  });
}

test('a refused watcher submission returns its error privately without publishing an empty card', async (t) => {
  const f = await watcherMemoryOriginFixture(t);
  const response = await f.post(f.draft('profile', 'missing-source'));
  assert.equal(response.json().results[0].statusCode, 400);
  assert.equal(response.json().messageId, undefined);
  assert.equal((await f.messages.getByThread('thread', 100)).filter((m) => m.extra?.rich).length, 0);
  assert.equal(f.broadcasts.length, 0);
});

test('ordinary callbacks keep exact-origin checks and watcher domain routes cannot borrow the batch exception', async (t) => {
  const ordinary = await watcherMemoryOriginFixture(t, { ordinary: true });
  const rejected = await ordinary.post(ordinary.draft('profile', ordinary.human.id));
  assert.equal(rejected.json().results[0].statusCode, 400);
  const watcher = await watcherMemoryOriginFixture(t);
  const direct = await watcher.post(watcher.draft('profile', watcher.human.id), true);
  assert.equal(direct.statusCode, 400);
  assert.equal((await watcher.pending('profile')).length, 0);
});

const sourceVariants = {
  'foreign-user': { userId: 'bob', from: { kind: 'user', userId: 'bob' } },
  'foreign-thread': { threadId: 'other-thread' },
  agent: { from: { kind: 'agent', catId: 'opus55' } },
  future: { timestamp: 1001 },
  whisper: { visibility: 'whisper', whisperTo: [] },
};

for (const variant of [
  'foreign-user',
  'foreign-thread',
  'agent',
  'future',
  'deleted',
  'whisper',
  'missing-execution',
  'canceled-execution',
  'foreign-source-turn',
]) {
  test(`watcher remember refuses ${variant} sources without creating a proposal or public result`, async (t) => {
    const f = await watcherMemoryOriginFixture(t);
    const supplied =
      variant.endsWith('execution') || variant === 'foreign-source-turn'
        ? f.human
        : await f.source(sourceVariants[variant] ?? {});
    if (variant === 'deleted') await f.messages.softDelete(supplied.id, 'alice');
    if (variant === 'missing-execution') f.executionRows.delete(f.auth.invocationId);
    if (variant === 'canceled-execution') f.executionRows.get(f.auth.invocationId).status = 'canceled';
    if (variant === 'foreign-source-turn') f.executionRows.get('source-turn').threadId = 'other-thread';
    const response = await f.post(f.draft('profile', supplied.id));
    assert.equal(response.json().results[0].statusCode, 400, response.body);
    assert.equal((await f.pending('profile')).length, 0);
    assert.equal(response.json().messageId, undefined);
  });
}

test('approval-hub lists, mailbox decisions, and F221 decision-preview expose watcher identity only to owner browser sessions', async (t) => {
  const previousOwner = process.env.DEFAULT_OWNER_USER_ID;
  process.env.DEFAULT_OWNER_USER_ID = 'alice';
  t.after(() => {
    if (previousOwner === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
    else process.env.DEFAULT_OWNER_USER_ID = previousOwner;
  });
  const f = await watcherMemoryOriginFixture(t, { humanOrigin: true });
  const profileSub = await f.post(f.draft('profile', f.human.id, 'boundary-profile'));
  const tasteSub = await f.post(f.draft('taste', f.human.id, 'boundary-taste'));
  assert.equal(profileSub.json().results[0].statusCode, 200, profileSub.body);
  assert.equal(tasteSub.json().results[0].statusCode, 200, tasteSub.body);

  const [profileProposal] = await f.pending('profile');
  const [tasteProposal] = await f.pending('taste');
  assert.ok(profileProposal && tasteProposal);

  const session = await f.app.inject({
    method: 'GET',
    url: '/api/session',
    headers: { origin: 'http://localhost:3003' },
  });
  const ownerHeaders = {
    cookie: session.headers['set-cookie'].split(';', 1)[0],
    origin: 'http://localhost:3003',
    'x-csrf-token': session.json().csrfToken,
  };
  const cliHeaders = { 'x-cat-cafe-user': 'alice' };

  // 1. /api/approval-hub/pending: owner sees real requesterCatId; non-owner CLI sees masked watcher-panel
  const ownerPending = await f.app.inject({ method: 'GET', url: '/api/approval-hub/pending', headers: ownerHeaders });
  assert.equal(ownerPending.statusCode, 200, ownerPending.body);
  assert.equal(ownerPending.json().items.length, 2);
  assert.ok(ownerPending.json().items.every((item) => item.requesterCatId === 'codex62-sol'));

  const cliPending = await f.app.inject({ method: 'GET', url: '/api/approval-hub/pending', headers: cliHeaders });
  assert.equal(cliPending.statusCode, 200, cliPending.body);
  assert.equal(cliPending.json().items.length, 2);
  assert.doesNotMatch(cliPending.body, /codex62-sol/, 'non-owner pending list must not reveal watcher catId');
  assert.ok(cliPending.json().items.every((item) => item.requesterCatId === 'watcher-panel'));

  // 2. Owner mailbox (/api/concierge/work/decisions) keeps real requesterCatId, while cat callback masks it
  const ownerMailbox = await f.app.inject({
    method: 'GET',
    url: '/api/concierge/work/decisions?view=unified',
    headers: ownerHeaders,
  });
  assert.equal(ownerMailbox.statusCode, 200, ownerMailbox.body);
  const mailboxApprovals = ownerMailbox.json().items.filter((row) => row.approval);
  assert.equal(mailboxApprovals.length, 2);
  assert.ok(mailboxApprovals.every((row) => row.approval.requesterCatId === 'codex62-sol'));

  await f.laterOrdinary();
  const catCallbackDecisions = await f.app.inject({
    method: 'GET',
    url: '/api/callbacks/companion/decisions?view=unified',
    headers: { 'x-invocation-id': f.auth.invocationId, 'x-callback-token': f.auth.callbackToken },
  });
  assert.equal(catCallbackDecisions.statusCode, 200, catCallbackDecisions.body);
  assert.doesNotMatch(catCallbackDecisions.body, /codex62-sol/, 'cat callback decisions must not reveal watcher catId');

  // 3. F221 /decision-preview: owner browser / Host session succeeds with intact snapshot; CLI/mixed rejected without leak
  const previewUrl = `/api/taste-proposals/${tasteProposal.id}/decision-preview`;
  const ownerPreview = await f.app.inject({ method: 'GET', url: previewUrl, headers: ownerHeaders });
  assert.equal(ownerPreview.statusCode, 200, ownerPreview.body);
  assert.equal(ownerPreview.json().fields.catId, 'codex62-sol');
  assert.match(ownerPreview.json().digest, /^[a-f0-9]{64}$/);

  const cliPreview = await f.app.inject({ method: 'GET', url: previewUrl, headers: cliHeaders });
  assert.equal(cliPreview.statusCode, 401, cliPreview.body);
  assert.doesNotMatch(cliPreview.body, /codex62-sol/, 'CLI decision-preview must not reveal watcher catId');

  const mixedPreview = await f.app.inject({
    method: 'GET',
    url: previewUrl,
    headers: { ...ownerHeaders, 'x-cat-cafe-user': 'alice' },
  });
  assert.equal(mixedPreview.statusCode, 401, mixedPreview.body);
  assert.doesNotMatch(mixedPreview.body, /codex62-sol/, 'mixed-header decision-preview must not reveal watcher catId');

  // 4. Reject both watcher proposals, then verify /settled and /settled/page for owner vs non-owner
  const rejectProfile = await f.app.inject({
    method: 'POST',
    url: `/api/profile-updates/${profileProposal.proposalId}/reject`,
    headers: ownerHeaders,
    payload: { rejectionReason: 'not needed' },
  });
  assert.equal(rejectProfile.statusCode, 200, rejectProfile.body);
  const rejectTaste = await f.app.inject({
    method: 'POST',
    url: `/api/taste-proposals/${tasteProposal.id}/reject`,
    headers: ownerHeaders,
    payload: { rejectionReason: 'not needed' },
  });
  assert.equal(rejectTaste.statusCode, 200, rejectTaste.body);

  for (const settledUrl of ['/api/approval-hub/settled', '/api/approval-hub/settled/page']) {
    const ownerSettled = await f.app.inject({ method: 'GET', url: settledUrl, headers: ownerHeaders });
    assert.equal(ownerSettled.statusCode, 200, ownerSettled.body);
    assert.equal(ownerSettled.json().items.length, 2);
    assert.ok(ownerSettled.json().items.every((item) => item.requesterCatId === 'codex62-sol'));

    const cliSettled = await f.app.inject({ method: 'GET', url: settledUrl, headers: cliHeaders });
    assert.equal(cliSettled.statusCode, 200, cliSettled.body);
    assert.equal(cliSettled.json().items.length, 2);
    assert.doesNotMatch(cliSettled.body, /codex62-sol/, `non-owner ${settledUrl} must not reveal watcher catId`);
    assert.ok(cliSettled.json().items.every((item) => item.requesterCatId === 'watcher-panel'));
  }
});

test('approved watcher F231/F221 settled history keeps provenance for owner and masks catId across detail and materialization for non-owner', async (t) => {
  const f = await watcherMemoryOriginFixture(t, { humanOrigin: true });
  const profileSub = await f.post(f.draft('profile', f.human.id, 'approved-profile'));
  const tasteSub = await f.post(f.draft('taste', f.human.id, 'approved-taste'));
  assert.equal(profileSub.json().results[0].statusCode, 200, profileSub.body);
  assert.equal(tasteSub.json().results[0].statusCode, 200, tasteSub.body);

  const [profileProposal] = await f.pending('profile');
  const [tasteProposal] = await f.pending('taste');
  assert.ok(profileProposal && tasteProposal);

  const session = await f.app.inject({
    method: 'GET',
    url: '/api/session',
    headers: { origin: 'http://localhost:3003' },
  });
  const ownerHeaders = {
    cookie: session.headers['set-cookie'].split(';', 1)[0],
    origin: 'http://localhost:3003',
    'x-csrf-token': session.json().csrfToken,
  };
  const cliHeaders = { 'x-cat-cafe-user': 'alice' };

  const approveProfile = await f.app.inject({
    method: 'POST',
    url: `/api/profile-updates/${profileProposal.proposalId}/approve`,
    headers: ownerHeaders,
    payload: {},
  });
  assert.equal(approveProfile.statusCode, 200, approveProfile.body);
  assert.equal(approveProfile.json().status, 'approved');

  const approveTaste = await f.app.inject({
    method: 'POST',
    url: `/api/taste-proposals/${tasteProposal.id}/approve`,
    headers: ownerHeaders,
    payload: {},
  });
  assert.equal(approveTaste.statusCode, 200, approveTaste.body);
  assert.equal(approveTaste.json().status, 'approved');

  for (const settledUrl of ['/api/approval-hub/settled', '/api/approval-hub/settled/page']) {
    const ownerRes = await f.app.inject({ method: 'GET', url: settledUrl, headers: ownerHeaders });
    assert.equal(ownerRes.statusCode, 200, ownerRes.body);
    const ownerProfile = ownerRes.json().items.find((item) => item.proposalId === profileProposal.proposalId);
    const ownerTaste = ownerRes.json().items.find((item) => item.proposalId === tasteProposal.id);
    assert.equal(ownerProfile?.requesterCatId, 'codex62-sol');
    assert.match(ownerProfile.detail.canonicalEffectProofRef, /codex62-sol/);
    assert.deepEqual(ownerProfile.materialization, {
      state: 'succeeded',
      effectProofRef: ownerProfile.detail.canonicalEffectProofRef,
    });
    assert.equal(ownerTaste?.requesterCatId, 'codex62-sol');
    assert.equal(ownerTaste?.materialization?.state, 'succeeded');

    const cliRes = await f.app.inject({ method: 'GET', url: settledUrl, headers: cliHeaders });
    assert.equal(cliRes.statusCode, 200, cliRes.body);
    assert.doesNotMatch(cliRes.body, /codex62-sol/, `non-owner ${settledUrl} must not reveal watcher catId`);
    const cliProfile = cliRes.json().items.find((item) => item.proposalId === profileProposal.proposalId);
    const cliTaste = cliRes.json().items.find((item) => item.proposalId === tasteProposal.id);
    assert.equal(cliProfile?.requesterCatId, 'watcher-panel');
    assert.equal(cliProfile?.resolution, 'accepted');
    assert.equal(cliProfile?.materialization?.state, 'succeeded');
    assert.ok(cliProfile?.detail?.canonicalEffectProofRef?.length > 0);
    assert.equal(cliProfile?.materialization?.effectProofRef, cliProfile?.detail?.canonicalEffectProofRef);
    assert.equal(cliTaste?.requesterCatId, 'watcher-panel');
    assert.equal(cliTaste?.resolution, 'accepted');
    assert.equal(cliTaste?.materialization?.state, 'succeeded');
  }
});

test('watcher primer proposal with member-keyed relationshipKey hides catId in public card, thread reads, and cat mailbox while keeping owner target', async (t) => {
  const previousOwner = process.env.DEFAULT_OWNER_USER_ID;
  process.env.DEFAULT_OWNER_USER_ID = 'alice';
  t.after(() => {
    if (previousOwner === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
    else process.env.DEFAULT_OWNER_USER_ID = previousOwner;
  });
  const actorId = 'codex62-sol';
  const f = await watcherMemoryOriginFixture(t, { humanOrigin: true });
  f.repository.relationshipKeyForCat = (catId) => catId;
  const draft = f.draft('profile', f.human.id, 'member-keyed-primer');
  draft.items[0].payload.targetLayer = 'primer';
  const submitted = await f.post(draft);
  assert.equal(submitted.statusCode, 200, submitted.body);
  assert.equal(submitted.json().results[0].statusCode, 200, submitted.body);

  const [proposal] = await f.pending('profile');
  assert.equal(proposal.targetPath, `relationship/${actorId}-primer.md`);
  const { canonicalProposalId, approvalCardRef } = proposal.publication.envelope;
  const stored = await f.messages.getById(approvalCardRef.messageId);
  assert.ok(stored);
  assert.doesNotMatch(stored.content, /codex62-sol/, 'stored card content must not expose relationshipKey catId');
  assert.doesNotMatch(
    JSON.stringify(stored.extra.rich.blocks),
    /codex62-sol/,
    'stored card rich block must not expose relationshipKey catId',
  );
  assert.doesNotMatch(
    JSON.stringify(f.broadcasts),
    /codex62-sol/,
    'room broadcast must not expose relationshipKey catId',
  );
  assert.doesNotMatch(digestRichBlocks(stored), /codex62-sol/, 'prompt digest must not expose relationshipKey catId');

  const catContext = await createCallbackContextFixture(t);
  const cloned = await catContext.publish(stored.content, {
    from: stored.from,
    source: stored.source,
    extra: stored.extra,
    mentions: stored.mentions,
  });
  const fullThread = await catContext.read({ messageId: cloned.id, before: '0', after: '0' });
  assert.equal(fullThread.statusCode, 200, fullThread.body);
  assert.doesNotMatch(fullThread.body, /codex62-sol/);
  const anchorThread = await catContext.read({
    responseMode: 'anchor',
    messageId: cloned.id,
    before: '0',
    after: '0',
  });
  assert.equal(anchorThread.statusCode, 200, anchorThread.body);
  assert.doesNotMatch(anchorThread.body, /codex62-sol/);

  const session = await f.app.inject({
    method: 'GET',
    url: '/api/session',
    headers: { origin: 'http://localhost:3003' },
  });
  const ownerHeaders = {
    cookie: session.headers['set-cookie'].split(';', 1)[0],
    origin: 'http://localhost:3003',
    'x-csrf-token': session.json().csrfToken,
  };
  const ownerPending = await f.app.inject({ method: 'GET', url: '/api/approval-hub/pending', headers: ownerHeaders });
  const ownerItem = ownerPending.json().items.find((item) => item.proposalId === canonicalProposalId);
  assert.equal(ownerItem?.requesterCatId, actorId);
  assert.equal(ownerItem?.detail?.targetPath, `relationship/${actorId}-primer.md`);

  await f.laterOrdinary();
  const catMailbox = await f.app.inject({
    method: 'GET',
    url: '/api/callbacks/companion/decisions?view=unified',
    headers: { 'x-invocation-id': f.auth.invocationId, 'x-callback-token': f.auth.callbackToken },
  });
  assert.equal(catMailbox.statusCode, 200, catMailbox.body);
  assert.ok(catMailbox.body.includes(canonicalProposalId));
  assert.doesNotMatch(catMailbox.body, /codex62-sol/);

  // Simulate an already-persisted legacy watcher primer card with raw relationshipKey in content & block fields.
  const legacyBlock = structuredClone(stored.extra.rich.blocks[0]);
  legacyBlock.fields[0] = { label: '目标', value: `relationship/${actorId}-primer.md` };
  stored.content = `提议更新 ${actorId} persona 的关系档案（primer）`;
  stored.extra.rich.blocks[0] = legacyBlock;

  assert.doesNotMatch(digestRichBlocks(stored), /codex62-sol/, 'prompt digest must redact legacy watcher primer card');

  const legacyCloned = await catContext.publish(stored.content, {
    from: stored.from,
    source: stored.source,
    extra: stored.extra,
    mentions: stored.mentions,
  });
  const legacyFullThread = await catContext.read({ messageId: legacyCloned.id, before: '0', after: '0' });
  assert.equal(legacyFullThread.statusCode, 200, legacyFullThread.body);
  assert.doesNotMatch(
    legacyFullThread.body,
    /codex62-sol/,
    'cat full thread-context must redact legacy watcher primer',
  );
  const legacyAnchorThread = await catContext.read({
    responseMode: 'anchor',
    messageId: legacyCloned.id,
    before: '0',
    after: '0',
  });
  assert.equal(legacyAnchorThread.statusCode, 200, legacyAnchorThread.body);
  assert.doesNotMatch(
    legacyAnchorThread.body,
    /codex62-sol/,
    'cat anchor thread-context must redact legacy watcher primer',
  );

  const legacyCatMailbox = await f.app.inject({
    method: 'GET',
    url: '/api/callbacks/companion/decisions?view=unified',
    headers: { 'x-invocation-id': f.auth.invocationId, 'x-callback-token': f.auth.callbackToken },
  });
  assert.equal(legacyCatMailbox.statusCode, 200, legacyCatMailbox.body);
  const legacyCatRow = legacyCatMailbox.json().items.find((row) => row.approval?.proposalId === canonicalProposalId);
  assert.ok(legacyCatRow?.originalApprovalCard?.block, 'cat mailbox must keep verified original card while redacting');
  assert.equal(legacyCatRow.originalApprovalCard.block.fields[0].value, '关系档案（primer）');
  assert.doesNotMatch(legacyCatMailbox.body, /codex62-sol/, 'cat mailbox must redact legacy watcher primer card');

  const ownerMailbox = await f.app.inject({
    method: 'GET',
    url: '/api/concierge/work/decisions?view=unified',
    headers: ownerHeaders,
  });
  assert.equal(ownerMailbox.statusCode, 200, ownerMailbox.body);
  const ownerMailboxRow = ownerMailbox.json().items.find((row) => row.approval?.proposalId === canonicalProposalId);
  assert.equal(ownerMailboxRow?.approval?.requesterCatId, actorId);
  assert.equal(ownerMailboxRow?.approval?.detail?.targetPath, `relationship/${actorId}-primer.md`);
  assert.ok(ownerMailboxRow?.originalApprovalCard?.block);
});

test('live companion recovery masks watcher requesterCatId and effectProofRef while keeping settled decisions and refs', async (t) => {
  const actorId = 'codex62-sol';
  const f = await watcherMemoryOriginFixture(t, { humanOrigin: true });
  const profileDraft = f.draft('profile', f.human.id, 'recovery-profile');
  profileDraft.items[0].payload.targetLayer = 'corpus';
  const profileSub = await f.post(profileDraft);
  const tasteSub = await f.post(f.draft('taste', f.human.id, 'recovery-taste'));
  assert.equal(profileSub.json().results[0].statusCode, 200, profileSub.body);
  assert.equal(tasteSub.json().results[0].statusCode, 200, tasteSub.body);
  const [profileProposal] = await f.pending('profile');
  const [tasteProposal] = await f.pending('taste');

  const browser = await f.app.inject({ url: '/api/session', headers: { origin: 'http://localhost:3003' } });
  const ownerHeaders = {
    origin: 'http://localhost:3003',
    cookie: browser.headers['set-cookie'].split(';', 1)[0],
    'x-csrf-token': browser.json().csrfToken,
  };
  const approveProfile = await f.app.inject({
    method: 'POST',
    url: `/api/profile-updates/${profileProposal.proposalId}/approve`,
    headers: ownerHeaders,
    payload: {},
  });
  const rejectTaste = await f.app.inject({
    method: 'POST',
    url: `/api/taste-proposals/${tasteProposal.id}/reject`,
    headers: ownerHeaders,
    payload: {},
  });
  assert.equal(approveProfile.statusCode, 200, approveProfile.body);
  assert.equal(rejectTaste.statusCode, 200, rejectTaste.body);

  const binding = { userId: 'alice', threadId: 'thread', catId: 'codex-astra', callId: 'local-test' };
  let nativeText = '';
  const gate = new LiveContextGate({
    binding,
    acceptsInput: () => true,
    matchesInvocation: (query) => query.invocationId === 'child',
    householdToolsEnabled: () => true,
    verifyCompanion: async () => true,
    run: (operation) => operation(),
    client: () => ({
      request: async () => ({}),
      submitText: async () => 'unused',
      submitContextAtBoundary: async (text, _refs, kind, _signal, authorize) => {
        assert.equal(kind, 'recovery_context');
        assert.equal(await authorize(), true);
        nativeText = text;
        return 'accepted-turn';
      },
    }),
  });
  const host = bindLiveRecoveryHost({
    options: {
      binding,
      messageStore: f.messages,
      mcpDistDir: '/unused',
      allowedDirectories: [],
      verifyNativeBinding: async () => true,
      publish() {},
      inbox: { source: () => ({ page: async () => ({ items: [], hasMore: false }), read: async () => null }) },
      recovery: {
        tasks: new TaskStore(),
        approvals: { listSettled: (...args) => f.approvalRegistry.listSettled(...args) },
        messages: f.messages,
        epochs: new InMemoryContextEpochStore(),
        authorize: async () => true,
      },
    },
    context: gate,
    callbackEnv: { CAT_CAFE_INVOCATION_ID: 'child' },
    wakeNative() {},
    isSameCallExposure: () => false,
  });
  assert.ok(host);
  t.after(() => host.close());
  assert.equal(await host.atBoundary(), 'accepted');

  const envelope = JSON.parse(nativeText.split('\n').at(-1));
  const items = JSON.parse(envelope.text).decisions.items;
  const recoveredProfile = items.find((item) => item.proposalId === profileProposal.proposalId);
  const recoveredTaste = items.find((item) => item.proposalId === tasteProposal.id);
  assert.equal(recoveredProfile?.requesterCatId, 'watcher-panel');
  assert.equal(recoveredProfile?.resolution, 'accepted');
  assert.equal(recoveredProfile?.materialization?.state, 'succeeded');
  assert.ok(recoveredProfile?.approvalCardRef?.messageId);
  assert.ok(recoveredProfile?.originRef?.messageId);
  assert.equal(recoveredTaste?.requesterCatId, 'watcher-panel');
  assert.equal(recoveredTaste?.resolution, 'rejected');
  assert.ok(recoveredTaste?.approvalCardRef?.messageId);
  assert.ok(recoveredTaste?.originRef?.messageId);
  assert.doesNotMatch(nativeText, new RegExp(actorId), 'recovery_context must not reveal underlying watcher catId');
});

test('evidence indexing and pre-existing SQLite search outputs redact legacy watcher primer identity while keeping locatability and owner attribution', async (t) => {
  const actorId = 'codex62-sol';
  const f = await watcherMemoryOriginFixture(t, { humanOrigin: true });
  f.repository.relationshipKeyForCat = (catId) => catId;
  const draft = f.draft('profile', f.human.id, 'indexed-primer-legacy');
  draft.items[0].payload.targetLayer = 'primer';
  const submitted = await f.post(draft);
  assert.equal(submitted.statusCode, 200, submitted.body);
  assert.equal(submitted.json().results[0].statusCode, 200, submitted.body);
  const [proposal] = await f.pending('profile');
  const stored = await f.messages.getById(proposal.publication.envelope.approvalCardRef.messageId);
  assert.ok(stored);

  const directory = mkdtempSync(join(tmpdir(), 'watcher-primer-evidence-'));
  const index = new SqliteEvidenceStore(':memory:');
  t.after(() => {
    index.close();
    rmSync(directory, { force: true, recursive: true });
  });
  await index.initialize();

  const cat = await createCallbackContextFixture(t, { callbackOptions: { evidenceStore: index } });
  const legacyExtra = structuredClone(stored.extra);
  legacyExtra.rich.blocks[0].title = `提议更新 ${actorId} 的关系档案（primer）`;
  legacyExtra.rich.blocks[0].fields[0].value = proposal.targetPath;
  const persisted = await cat.publish(`提议更新 ${actorId} persona 的关系档案（primer）`, {
    from: stored.from,
    source: stored.source,
    mentions: stored.mentions,
    extra: legacyExtra,
  });

  // 1) Indexing path: getThreadEvidenceProjection -> IndexBuilder summary + passages
  const projected = await cat.messages.getThreadEvidenceProjection(cat.threadId, 100, cat.userId);
  const projectedMsg = projected.find((m) => m.id === persisted.id);
  assert.ok(projectedMsg);
  assert.doesNotMatch(JSON.stringify(projectedMsg), new RegExp(actorId));

  const thread = {
    id: cat.threadId,
    title: 'Legacy watcher primer evidence thread',
    participants: [cat.auth.catId],
    lastActiveAt: Date.now(),
  };
  const builder = new IndexBuilder(
    index,
    directory,
    undefined,
    undefined,
    () => [thread],
    (id, limit) => cat.messages.getThreadEvidenceProjection(id, limit, cat.userId),
  );
  builder.markThreadDirty(thread.id);
  await builder.flushDirtyThreads();
  await builder.rebuild();

  const evidenceApp = Fastify();
  t.after(() => evidenceApp.close());
  await evidenceApp.register(evidenceRoutes, { evidenceStore: index, repoRoot: directory });

  const checkBothSearchEndpoints = async (threadId, label) => {
    const callbackSearch = await cat.app.inject({
      url: '/api/callbacks/search-evidence?q=primer',
      headers: { 'x-invocation-id': cat.auth.invocationId, 'x-callback-token': cat.auth.callbackToken },
    });
    assert.equal(callbackSearch.statusCode, 200, callbackSearch.body);
    const callbackRow = callbackSearch.json().results.find((item) => item.anchor === `thread-${threadId}`);
    assert.ok(callbackRow, `${label}: callback search should locate thread-${threadId}`);
    assert.doesNotMatch(callbackSearch.body, new RegExp(actorId), `${label}: callback search must hide watcher catId`);

    const standardSearch = await evidenceApp.inject({
      url: `/api/evidence/search?q=primer&scope=threads&dimension=project&mode=lexical&include_expansion=false&threadId=${threadId}`,
      headers: { 'x-cat-cafe-user': cat.userId, 'x-cat-cafe-thread-id': threadId },
    });
    assert.equal(standardSearch.statusCode, 200, standardSearch.body);
    const standardRow = standardSearch.json().results.find((item) => item.anchor === `thread-${threadId}`);
    assert.ok(standardRow, `${label}: standard search should locate thread-${threadId}`);
    assert.doesNotMatch(standardSearch.body, new RegExp(actorId), `${label}: standard search must hide watcher catId`);
    return { callbackRow, standardRow };
  };

  await checkBothSearchEndpoints(thread.id, 'freshly indexed legacy card');

  // 2) Pre-existing SQLite index loaded before rebuild: legacy summary + passage rows stay safe
  const staleThreadId = 'thread-stale-preexisting-primer';
  await index.upsert([
    {
      anchor: `thread-${staleThreadId}`,
      kind: 'thread',
      status: 'active',
      title: 'Pre-existing SQLite primer index thread',
      summary: `[user] 提议更新 ${actorId} persona 的关系档案（primer）\n守望猫提议更新关系档案（primer）`,
      sourcePath: `threads/${staleThreadId}`,
      updatedAt: new Date().toISOString(),
    },
  ]);
  index
    .getDb()
    .prepare(
      `INSERT INTO evidence_passages (doc_anchor, passage_id, content, speaker, position, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `thread-${staleThreadId}`,
      'msg-stale-watcher-primer',
      `提议更新 ${actorId} persona 的关系档案（primer）\n守望猫提议更新关系档案（primer）`,
      'user',
      0,
      new Date().toISOString(),
    );

  const staleResult = await checkBothSearchEndpoints(staleThreadId, 'pre-existing stale SQLite index');
  assert.ok(staleResult.standardRow.snippet.includes('提议更新关系档案（primer）'));
  const stalePassagesSearch = await evidenceApp.inject({
    url: `/api/evidence/search?q=primer&scope=threads&dimension=project&mode=lexical&depth=raw&include_expansion=false&threadId=${staleThreadId}`,
    headers: { 'x-cat-cafe-user': cat.userId, 'x-cat-cafe-thread-id': staleThreadId },
  });
  assert.equal(stalePassagesSearch.statusCode, 200, stalePassagesSearch.body);
  const stalePassagesRow = stalePassagesSearch.json().results.find((item) => item.anchor === `thread-${staleThreadId}`);
  assert.ok(
    stalePassagesRow?.passages?.some((p) => p.content.includes('提议更新关系档案（primer）')),
    'pre-existing SQLite passage row should still be returned and redacted',
  );
  assert.doesNotMatch(
    stalePassagesSearch.body,
    new RegExp(actorId),
    'depth=passages response on pre-existing SQLite index must hide watcher catId',
  );

  // 3) Ordinary non-watcher cat primer proposal stays intact in pre-existing index
  const regularThreadId = 'thread-regular-cat-primer';
  await index.upsert([
    {
      anchor: `thread-${regularThreadId}`,
      kind: 'thread',
      status: 'active',
      title: 'Regular cat primer thread',
      summary: `[${actorId}] 提议更新 ${actorId} persona 的关系档案（primer）`,
      sourcePath: `threads/${regularThreadId}`,
      updatedAt: new Date().toISOString(),
    },
  ]);
  const regularSearch = await evidenceApp.inject({
    url: `/api/evidence/search?q=primer&scope=threads&dimension=project&mode=lexical&include_expansion=false&threadId=${regularThreadId}`,
    headers: { 'x-cat-cafe-user': cat.userId, 'x-cat-cafe-thread-id': regularThreadId },
  });
  assert.equal(regularSearch.statusCode, 200, regularSearch.body);
  const regularRow = regularSearch.json().results.find((item) => item.anchor === `thread-${regularThreadId}`);
  assert.ok(regularRow?.snippet?.includes(actorId), 'ordinary working-cat primer summary must stay intact');

  // 4) Owner still reads full watcher attribution and exact targetPath
  const browser = await f.app.inject({ url: '/api/session', headers: { origin: 'http://localhost:3003' } });
  const ownerHeaders = {
    origin: 'http://localhost:3003',
    cookie: browser.headers['set-cookie'].split(';', 1)[0],
  };
  const ownerPending = await f.app.inject({ url: '/api/approval-hub/pending', headers: ownerHeaders });
  assert.equal(ownerPending.statusCode, 200, ownerPending.body);
  const ownerItem = ownerPending.json().items.find((item) => item.proposalId === proposal.proposalId);
  assert.equal(ownerItem?.requesterCatId, actorId);
  assert.equal(ownerItem?.detail?.targetPath, `relationship/${actorId}-primer.md`);
});

test('truncated legacy summaries hide watcher identity while ordinary human primer-path messages remain verbatim', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'watcher-summary-truncation-'));
  const index = new SqliteEvidenceStore(':memory:');
  const evidenceApp = Fastify();
  t.after(async () => {
    await evidenceApp.close();
    index.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await index.initialize();
  const cat = await createCallbackContextFixture(t, { callbackOptions: { evidenceStore: index } });
  await evidenceApp.register(evidenceRoutes, { evidenceStore: index, repoRoot: directory });

  // 1) Truncated 3,000-char legacy summary cutting off the watcher card sentence
  const member = 'review-fixture-member';
  const clippedTail = `提议更新 ${member} persona 的关`;
  const complete = `提议更新 ${member} persona 的关系档案（primer）`;
  const leading = 'primer ';
  const paddingLength = 2997 - `[user] ${leading}\n[user] ${clippedTail}`.length;
  const truncatedSummary = projectThreadMessageSummary(
    [
      { id: 'previous', content: leading + 'x'.repeat(paddingLength) },
      { id: 'watcher', content: complete },
    ],
    new Set(),
  );
  assert.ok(truncatedSummary.endsWith(`${clippedTail}...`));
  assert.equal(truncatedSummary.length, 3000);
  const clippedThreadId = 'thread-clipped-legacy-summary';
  await index.upsert([
    {
      anchor: `thread-${clippedThreadId}`,
      kind: 'thread',
      status: 'active',
      title: 'Clipped legacy summary thread',
      summary: truncatedSummary,
      sourcePath: `threads/${clippedThreadId}`,
      updatedAt: new Date().toISOString(),
    },
  ]);

  const [clippedStandard, clippedCallback] = await Promise.all([
    evidenceApp.inject({
      url: `/api/evidence/search?q=primer&scope=threads&mode=lexical&dimension=project&include_expansion=false&depth=raw&threadId=${clippedThreadId}`,
      headers: { 'x-cat-cafe-user': cat.userId, 'x-cat-cafe-thread-id': clippedThreadId },
    }),
    cat.app.inject({
      url: '/api/callbacks/search-evidence?q=primer',
      headers: { 'x-invocation-id': cat.auth.invocationId, 'x-callback-token': cat.auth.callbackToken },
    }),
  ]);
  assert.equal(clippedStandard.statusCode, 200, clippedStandard.body);
  assert.equal(clippedCallback.statusCode, 200, clippedCallback.body);
  assert.ok(clippedStandard.json().results.some((item) => item.anchor === `thread-${clippedThreadId}`));
  assert.ok(clippedCallback.json().results.some((item) => item.anchor === `thread-${clippedThreadId}`));
  assert.doesNotMatch(clippedStandard.body, new RegExp(member));
  assert.doesNotMatch(clippedCallback.body, new RegExp(member));

  // 2) Ordinary human message referencing a relationship/...-primer.md file stays verbatim
  const primerPath = 'relationship/review-fixture-primer.md';
  const humanText = `Please keep ${primerPath} as the source for the primer maintenance note.`;
  await cat.publish(humanText);
  const thread = {
    id: cat.threadId,
    title: 'Primer maintenance',
    participants: [cat.auth.catId],
    lastActiveAt: Date.now(),
  };
  const builder = new IndexBuilder(
    index,
    directory,
    undefined,
    undefined,
    () => [thread],
    (id, limit) => cat.messages.getThreadEvidenceProjection(id, limit, cat.userId),
  );
  builder.markThreadDirty(thread.id);
  await builder.flushDirtyThreads();

  const [humanStandard, humanCallback] = await Promise.all([
    evidenceApp.inject({
      url: `/api/evidence/search?q=primer&scope=threads&mode=lexical&dimension=project&include_expansion=false&depth=raw&threadId=${thread.id}`,
      headers: { 'x-cat-cafe-user': cat.userId, 'x-cat-cafe-thread-id': thread.id },
    }),
    cat.app.inject({
      url: '/api/callbacks/search-evidence?q=primer',
      headers: { 'x-invocation-id': cat.auth.invocationId, 'x-callback-token': cat.auth.callbackToken },
    }),
  ]);
  assert.equal(humanStandard.statusCode, 200, humanStandard.body);
  assert.equal(humanCallback.statusCode, 200, humanCallback.body);
  const stdRow = humanStandard.json().results.find((item) => item.anchor === `thread-${thread.id}`);
  const cbRow = humanCallback.json().results.find((item) => item.anchor === `thread-${thread.id}`);
  const passage = stdRow?.passages?.find((item) => item.content.includes('Please keep'));
  assert.ok(stdRow?.snippet?.includes(primerPath), 'standard snippet must preserve ordinary primer path');
  assert.ok(cbRow?.snippet?.includes(primerPath), 'callback snippet must preserve ordinary primer path');
  assert.equal(passage?.content, humanText, 'raw passage must preserve ordinary human prose verbatim');
});

test('evidence summary rebuild and passage verification respect unrevealed whispers and recall suppressions', async (t) => {
  const actorId = 'codex62-sol';
  const whisperSecret = 'whisper-only-secret-token-9941';
  const recalledSecret = 'recalled-suppressed-secret-token-8827';
  const publicNote = 'ordinary public primer coordination note';

  const f = await watcherMemoryOriginFixture(t, { humanOrigin: true });
  f.repository.relationshipKeyForCat = (catId) => catId;
  const draft = f.draft('profile', f.human.id, 'reconcile-whisper-recall');
  draft.items[0].payload.targetLayer = 'primer';
  const submitted = await f.post(draft);
  assert.equal(submitted.statusCode, 200, submitted.body);
  const [proposal] = await f.pending('profile');
  const stored = await f.messages.getById(proposal.publication.envelope.approvalCardRef.messageId);
  assert.ok(stored);

  const directory = mkdtempSync(join(tmpdir(), 'watcher-reconcile-privacy-'));
  const index = new SqliteEvidenceStore(':memory:');
  const evidenceApp = Fastify();
  t.after(async () => {
    await evidenceApp.close();
    index.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await index.initialize();

  const cat = await createCallbackContextFixture(t, { callbackOptions: { evidenceStore: index } });
  await evidenceApp.register(evidenceRoutes, {
    evidenceStore: index,
    messageStore: cat.messages,
    publishedOwnerUserId: cat.userId,
    repoRoot: directory,
  });

  // Publish public message, legacy watcher primer card, an unrevealed whisper, and a soon-to-be-suppressed message
  const publicMsg = await cat.publish(publicNote);
  const legacyExtra = structuredClone(stored.extra);
  legacyExtra.rich.blocks[0].fields[0].value = proposal.targetPath;
  const watcherMsg = await cat.publish(`提议更新 ${actorId} persona 的关系档案（primer）`, {
    from: stored.from,
    source: stored.source,
    mentions: stored.mentions,
    extra: legacyExtra,
  });
  const whisperMsg = await cat.publish(`${whisperSecret} 提议更新 ${actorId} persona 的关系档案（primer）`, {
    visibility: 'whisper',
    whisperTo: ['opus55'],
  });
  const suppressedMsg = await cat.publish(`${recalledSecret} 提议更新 ${actorId} persona 的关系档案（primer）`);

  // Simulate pre-existing SQLite index containing the legacy watcher summary, passages + recall suppression lease
  await index.upsert([
    {
      anchor: `thread-${cat.threadId}`,
      kind: 'thread',
      status: 'active',
      title: 'Whisper and recall privacy thread',
      summary: `[user] ${publicNote}\n[user] 提议更新 ${actorId} persona 的关系档案（primer）`,
      sourcePath: `threads/${cat.threadId}`,
      updatedAt: new Date().toISOString(),
    },
  ]);
  const insertPassage = index.getDb().prepare(
    `INSERT INTO evidence_passages (doc_anchor, passage_id, content, speaker, position, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  insertPassage.run(`thread-${cat.threadId}`, `msg-${publicMsg.id}`, publicNote, 'user', 0, new Date().toISOString());
  insertPassage.run(
    `thread-${cat.threadId}`,
    `msg-${watcherMsg.id}`,
    `提议更新 ${actorId} persona 的关系档案（primer）`,
    'user',
    1,
    new Date().toISOString(),
  );
  insertPassage.run(
    `thread-${cat.threadId}`,
    `msg-${whisperMsg.id}`,
    `${whisperSecret} 提议更新 ${actorId} persona 的关系档案（primer）`,
    'user',
    2,
    new Date().toISOString(),
  );
  insertPassage.run(
    `thread-${cat.threadId}`,
    `msg-${suppressedMsg.id}`,
    `${recalledSecret} 提议更新 ${actorId} persona 的关系档案（primer）`,
    'user',
    3,
    new Date().toISOString(),
  );
  index
    .getDb()
    .prepare(
      `INSERT INTO message_recall_index_suppressions (doc_anchor, passage_id, lease_id, state, prepared_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(`thread-${cat.threadId}`, `msg-${suppressedMsg.id}`, 'lease-test-1', 'prepared', new Date().toISOString());

  const [standard, callback] = await Promise.all([
    evidenceApp.inject({
      url: `/api/evidence/search?q=primer&scope=threads&mode=lexical&dimension=project&include_expansion=false&depth=raw&contextWindow=1&threadId=${cat.threadId}`,
      headers: { 'x-cat-cafe-user': cat.userId, 'x-cat-cafe-thread-id': cat.threadId },
    }),
    cat.app.inject({
      url: '/api/callbacks/search-evidence?q=primer',
      headers: { 'x-invocation-id': cat.auth.invocationId, 'x-callback-token': cat.auth.callbackToken },
    }),
  ]);

  assert.equal(standard.statusCode, 200, standard.body);
  assert.equal(callback.statusCode, 200, callback.body);
  const stdRow = standard.json().results.find((item) => item.anchor === `thread-${cat.threadId}`);
  assert.ok(
    stdRow?.passages?.some((p) => p.messageId === watcherMsg.id),
    'sanitized watcher passage stays present',
  );
  assert.equal(
    stdRow?.passages?.some((p) => p.messageId === whisperMsg.id || p.messageId === suppressedMsg.id),
    false,
    'unrevealed whisper and recall-suppressed passages must be excluded from raw passages',
  );
  for (const [label, res] of [
    ['standard', standard],
    ['callback', callback],
  ]) {
    const row = res.json().results.find((item) => item.anchor === `thread-${cat.threadId}`);
    assert.ok(row, `${label}: thread remains discoverable`);
    assert.ok(row.snippet.includes(publicNote), `${label}: public note stays visible`);
    assert.doesNotMatch(res.body, new RegExp(actorId), `${label}: must hide watcher catId`);
    assert.doesNotMatch(res.body, new RegExp(whisperSecret), `${label}: must not leak unrevealed whisper`);
    assert.doesNotMatch(res.body, new RegExp(recalledSecret), `${label}: must not resurrect recall-suppressed message`);
  }
});

test('evidence reconciliation never queries messageStore without verified caller identity or readable recall suppressions', async (t) => {
  const actorId = 'codex62-sol';
  const threadId = 'thread-negative-gate';
  const directory = mkdtempSync(join(tmpdir(), 'watcher-reconcile-negative-'));
  const index = new SqliteEvidenceStore(':memory:');
  t.after(() => {
    index.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await index.initialize();

  await index.upsert([
    {
      anchor: `thread-${threadId}`,
      kind: 'thread',
      status: 'active',
      title: 'Negative authorization and suppression gate thread',
      summary: `[user] 提议更新 ${actorId} persona 的关系档案（primer）`,
      sourcePath: `threads/${threadId}`,
      updatedAt: new Date().toISOString(),
    },
  ]);
  const insertPassage = index.getDb().prepare(
    `INSERT INTO evidence_passages (doc_anchor, passage_id, content, speaker, position, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  insertPassage.run(
    `thread-${threadId}`,
    'msg-neighbor-0',
    `提议更新 ${actorId} 的关系档案（primer）`,
    'user',
    0,
    new Date().toISOString(),
  );
  insertPassage.run(
    `thread-${threadId}`,
    'msg-primary-1',
    `提议更新 ${actorId} persona 的关系档案（primer）`,
    'user',
    1,
    new Date().toISOString(),
  );

  let projectionCalls = 0;
  let getByIdCalls = 0;
  const spyMessageStore = {
    getById: async () => {
      getByIdCalls += 1;
      return null;
    },
    getThreadEvidenceProjection: async () => {
      projectionCalls += 1;
      return [];
    },
  };

  // 1) Unauthenticated /api/evidence/search must NOT substitute publishedOwnerUserId or touch messageStore
  const unauthApp = Fastify();
  t.after(() => unauthApp.close());
  await unauthApp.register(evidenceRoutes, {
    evidenceStore: index,
    messageStore: spyMessageStore,
    publishedOwnerUserId: 'configured-owner-id',
    repoRoot: directory,
  });
  const unauthRes = await unauthApp.inject({
    url: `/api/evidence/search?q=primer&scope=threads&mode=lexical&dimension=project&include_expansion=false&depth=raw&contextWindow=1&threadId=${threadId}`,
    headers: { 'x-cat-cafe-thread-id': threadId },
  });
  assert.equal(unauthRes.statusCode, 200, unauthRes.body);
  assert.ok(unauthRes.json().results.some((item) => item.anchor === `thread-${threadId}`));
  assert.doesNotMatch(unauthRes.body, new RegExp(actorId));
  assert.equal(projectionCalls, 0, 'unauthenticated search must not call getThreadEvidenceProjection');
  assert.equal(getByIdCalls, 0, 'unauthenticated search must not call messageStore.getById');

  // 2) When recall suppression state is unreadable (getDb unavailable), neither summary nor passages/context touch messageStore
  const opaqueStore = {
    search: (q, opts) => index.search(q, opts),
    searchWithMeta: (q, opts) => index.searchWithMeta(q, opts),
  };
  const opaqueApp = Fastify();
  t.after(() => opaqueApp.close());
  await opaqueApp.register(evidenceRoutes, {
    evidenceStore: opaqueStore,
    messageStore: spyMessageStore,
    publishedOwnerUserId: 'configured-owner-id',
    repoRoot: directory,
  });
  const opaqueRes = await opaqueApp.inject({
    url: `/api/evidence/search?q=primer&scope=threads&mode=lexical&dimension=project&include_expansion=false&depth=raw&contextWindow=1&threadId=${threadId}`,
    headers: { 'x-cat-cafe-user': 'alice', 'x-cat-cafe-thread-id': threadId },
  });
  assert.equal(opaqueRes.statusCode, 200, opaqueRes.body);
  const opaqueRow = opaqueRes.json().results.find((item) => item.anchor === `thread-${threadId}`);
  assert.ok(opaqueRow, 'thread remains discoverable when suppression table is unreadable');
  assert.ok((opaqueRow.passages?.length ?? 0) > 0, 'redacted passages stay returned with coordinates');
  assert.doesNotMatch(opaqueRes.body, new RegExp(actorId));
  assert.equal(projectionCalls, 0, 'unreadable suppression state must not call getThreadEvidenceProjection');
  assert.equal(
    getByIdCalls,
    0,
    'unreadable suppression state must not call messageStore.getById for passages or context',
  );
});
