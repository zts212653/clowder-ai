import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { buildHumanDispositionLedgerReceipt } from '@cat-cafe/shared';
import { createRedisClient } from '@cat-cafe/shared/utils';

import { HumanDispositionKeys } from '../../../dist/domains/human-disposition/human-disposition-keys.js';
import { DeferredPersonMemoryReceiptKeys as Deferred } from '../../../dist/domains/memory/deferred-person-memory-redis-contract.js';
import { personMemoryProposalLineageMarker } from '../../../dist/domains/memory/people/person-memory-delta-lineage.js';
import { FINISH_HARD_FORGET_LUA } from '../../../dist/domains/memory/people/person-memory-forget-lua.js';
import { PersonMemoryKeys as Keys } from '../../../dist/domains/memory/people/person-memory-keys.js';
import { createMemoryPeopleProposalForgetStore } from '../../../dist/domains/plugin/host-surface/memory/people/memory-people-proposal-forget.js';
import {
  assertRedisIsolationOrThrow,
  cleanupClientKeyspace,
  redisIsolationSkipReason,
} from '../../helpers/redis-test-helpers.js';

const owner = 'private:owner';
const root = 'person_candidate_forget_root';
const leaf = 'person_candidate_forget_leaf';
const unrelated = 'person_candidate_forget_unrelated';
const subject = 'fixture registry subject';
const requestId = 'person_forget_owner_fenced_scope_01234567890123456789';
const request = { proposalId: leaf, requestId };
const begin = { ...request, rootProposalId: root };
const timestamp = 640;
const skip = redisIsolationSkipReason(process.env.REDIS_URL);
const handle = (name, byte) => `f281_${name}_${Buffer.alloc(32, byte).toString('base64url')}`;
const revisionOf = (lineage) =>
  `sha256:${createHash('sha256')
    .update(JSON.stringify(lineage.map(({ proposalId, raw }) => [proposalId, raw])))
    .digest('hex')}`;

async function fixture(t, details = false) {
  assertRedisIsolationOrThrow(process.env.REDIS_URL, 'F276 native exact proposal purge');
  const redis = createRedisClient({
    url: process.env.REDIS_URL,
    keyPrefix: `f276-native-proposal-forget-${randomUUID()}:`,
  });
  await redis.ping();
  t.after(async () => {
    await cleanupClientKeyspace(redis);
    await redis.quit();
  });
  const rootCandidate = { candidateId: root, ownerUserId: owner, state: 'withdrawn', replacedByProposalId: leaf };
  const leafCandidate = { candidateId: leaf, ownerUserId: owner, state: 'rejected', replacesProposalId: root };
  const unrelatedKey = Keys.candidate(owner, unrelated);
  const purgeKeys = [
    Keys.candidate(owner, root),
    Keys.candidate(owner, leaf),
    Keys.candidateOwner(root),
    Keys.candidateOwner(leaf),
  ];
  const dispositionKeys = [];
  const deferred = [];
  let disposition;
  let suppression;
  if (details) {
    const token = {
      tokenId: 'person_suppression_purge',
      ownerUserId: owner,
      candidateId: leaf,
      subjectRefs: [subject],
      createdAt: 20,
    };
    suppression = { raw: JSON.stringify(token), subjectRefs: token.subjectRefs };
    const bindingKey = Keys.dispositionLineageBinding(owner, root);
    const lineageRef = handle('lineage', 1);
    const decisionRef = handle('receipt', 4);
    const entry = {
      episode: {
        interactionKind: 'person_memory_capture',
        decision: 'rejected',
        subjectRef: subject,
        ownerUserId: owner,
        producerCatId: 'fixture-cat',
        decidedAt: 150,
        sourceRef: decisionRef,
      },
    };
    Object.assign(leafCandidate, { dispositionLineageBindingKey: bindingKey, humanDispositionLedgerEntry: entry });
    const receiptRaw = JSON.stringify(buildHumanDispositionLedgerReceipt(entry));
    const bindingRaw = JSON.stringify({
      version: 1,
      ownerUserId: owner,
      purgeScope: 'exact_proposal',
      rootCandidateId: root,
      currentCandidateId: leaf,
      opaqueLineageHandle: lineageRef,
      latestDecisionReceiptHandle: decisionRef,
      currentOpaqueProposalHandle: handle('proposal', 2),
      currentOpaqueSupersessionHandle: handle('supersession', 3),
    });
    const lineageRaw = JSON.stringify({ bindingKey, purgeScope: 'exact_proposal', rootCandidateId: root });
    const decisionRaw = JSON.stringify({
      bindingKey,
      purgeScope: 'exact_proposal',
      rootCandidateId: root,
      candidateKey: Keys.candidate(owner, leaf),
    });
    disposition = {
      bindingRaw,
      lineageRef,
      lineageRaw,
      decisionRef,
      decisionRaw,
      subjectRef: subject,
      receiptRaw,
      score: '150',
    };
    dispositionKeys.push(
      bindingKey,
      Keys.dispositionLineageHandleLocator(owner, lineageRef),
      Keys.dispositionDecisionReceiptLocator(owner, decisionRef),
      Keys.suppression(owner, leaf),
    );
    await Promise.all([
      redis.mset(
        ...dispositionKeys.flatMap((key, index) => [
          key,
          [bindingRaw, lineageRaw, decisionRaw, suppression.raw][index],
        ]),
      ),
      redis.hset(HumanDispositionKeys.receipts(owner), decisionRef, receiptRaw),
      redis.zadd(HumanDispositionKeys.episodes(owner), 150, decisionRef),
      redis.zadd(HumanDispositionKeys.subject(owner, subject), 150, decisionRef),
      redis.sadd(Keys.suppressionSubject(owner, subject), leaf, unrelated),
    ]);

    const receiptId = `deferred_person_${'9'.repeat(32)}`;
    const dedupeHash = 'c'.repeat(64);
    const deferredReceipt = {
      receiptId,
      ownerUserId: owner,
      requesterCatId: 'fixture-cat',
      state: 'proposed',
      retention: 'owner_controlled_no_ttl',
      dedupeHash,
      updatedAt: 20,
      createdAt: 10,
      proposalId: leaf,
    };
    Object.assign(leafCandidate, { deferredReceiptId: receiptId });
    const raw = JSON.stringify(deferredReceipt);
    deferred.push({ receiptId, raw, dedupeHash, proposalId: leaf });
    const deferredKeys = [
      Deferred.receipt(owner, receiptId),
      Deferred.owner(receiptId),
      Deferred.dedupe(owner, dedupeHash),
      Deferred.proposal(owner, leaf),
    ];
    purgeKeys.push(...deferredKeys);
    await redis.mset(
      ...deferredKeys.flatMap((key, index) => [
        key,
        [raw, owner, personMemoryProposalLineageMarker(leaf), receiptId][index],
      ]),
    );
  }

  const lineage = [
    { proposalId: root, raw: JSON.stringify(rootCandidate, null, 2) },
    { proposalId: leaf, raw: JSON.stringify(leafCandidate), ...(suppression ? { suppression } : {}) },
  ];
  await Promise.all([
    redis.mset(
      purgeKeys[0],
      lineage[0].raw,
      purgeKeys[1],
      lineage[1].raw,
      purgeKeys[2],
      owner,
      purgeKeys[3],
      owner,
      unrelatedKey,
      'untouched',
    ),
    redis.zadd(Keys.settled(owner), 10, root, 20, leaf, 30, unrelated),
  ]);
  const input = { kind: 'browser_proposal', ...request, expectedRevision: revisionOf(lineage), confirmed: true };
  function access(scope = input, overrides = {}, requestedAt = timestamp, storage = redis) {
    const caller = {
      userId: owner,
      catId: 'user',
      threadId: 'thread',
      invocationId: 'request',
      async assertCurrent() {},
      ...overrides,
    };
    return createMemoryPeopleProposalForgetStore({
      redis: storage,
      assertActivation() {},
      async authorize() {
        return { input: scope, caller, requestedAt };
      },
    });
  }
  const counts = { candidates: 2, deferredReceipts: deferred.length, dispositionEntries: disposition ? 1 : 0 };
  const receipt = (verdict = 'purged') => ({
    requestId,
    ownerUserId: owner,
    completedAt: timestamp,
    purgedSurfaceCounts: verdict === 'purged' ? counts : {},
    verdict,
  });
  return {
    redis,
    input,
    purgeKeys,
    dispositionKeys,
    unrelatedKey,
    access,
    receipt,
    lineage,
    plan: { ...begin, lineage, deferred, disposition, receipt: receipt() },
  };
}

test(
  'exact proposal purge removes only the verified closure and paired F281/deferred coordinates',
  { skip },
  async (t) => {
    const f = await fixture(t, true);
    const inspect = f.access({ kind: 'inspect', proposalId: leaf });
    assert.equal(await inspect.admitProposalForgetInspect({ proposalId: unrelated }), false);
    assert.equal(await inspect.admitProposalForgetInspect({ proposalId: leaf }), true);
    assert.equal(await inspect.readProposalForgetValue({ family: 'candidateOwner', id: root }), null);
    assert.equal(await inspect.readProposalForgetValue({ family: 'candidate', id: unrelated }), null);
    assert.equal(await inspect.readProposalForgetValue({ family: 'candidate', id: leaf }), f.lineage[1].raw);
    assert.equal(await inspect.readProposalForgetValue({ family: 'candidate', id: root }), f.lineage[0].raw);
    assert.equal(await inspect.readProposalForgetValue({ family: 'candidateOwner', id: root }), owner);
    const { decisionRef: receiptRef, subjectRef, bindingRaw, lineageRef, lineageRaw } = f.plan.disposition;
    await assert.rejects(inspect.readProposalForgetDisposition({ receiptRef, subjectRef }), /access_denied/);
    assert.equal(await inspect.readProposalForgetValue({ family: 'dispositionBinding', id: root }), bindingRaw);
    assert.equal(
      await inspect.readProposalForgetValue({ family: 'dispositionLineageLocator', id: lineageRef }),
      lineageRaw,
    );
    assert.equal((await inspect.readProposalForgetDisposition({ receiptRef, subjectRef })).ownerScore, '150');

    const store = f.access();
    assert.deepEqual(await store.admitProposalForget(f.input), { requestedAt: timestamp });
    assert.deepEqual(await store.reserveProposalForget(begin), { status: 'fenced' });
    assert.deepEqual(await store.finishProposalForget(f.plan), { outcome: 'purged', receipt: f.receipt() });
    assert.equal(await f.redis.exists(...f.purgeKeys, ...f.dispositionKeys), 0);
    assert.equal(await f.redis.hget(HumanDispositionKeys.receipts(owner), receiptRef), null);
    assert.equal(await f.redis.zscore(HumanDispositionKeys.episodes(owner), receiptRef), null);
    assert.equal(await f.redis.zscore(HumanDispositionKeys.subject(owner, subject), receiptRef), null);
    assert.deepEqual(await f.redis.smembers(Keys.suppressionSubject(owner, subject)), [unrelated]);
    assert.deepEqual(await f.redis.zrange(Keys.settled(owner), 0, -1), [unrelated]);
    assert.equal(await f.redis.get(f.unrelatedKey), 'untouched');
    const retry = f.access({ ...f.input, expectedRevision: `sha256:${'0'.repeat(64)}` }, {}, timestamp + 100);
    assert.deepEqual(await retry.readProposalForgetReceipt(request), f.receipt());
    assert.deepEqual(await retry.reserveProposalForget(begin), { status: 'replayed', receipt: f.receipt() });
  },
);

test(
  'exact proposal purge refuses foreign scope, other roots and a stale browser revision before reserving',
  { skip },
  async (t) => {
    const f = await fixture(t);
    const stale = f.access({ ...f.input, expectedRevision: `sha256:${'0'.repeat(64)}` });
    assert.deepEqual(await stale.reserveProposalForget(begin), { status: 'conflict' });
    assert.equal(await f.redis.exists(Keys.proposalForgetFence(owner, root)), 0);
    const store = f.access();
    await assert.rejects(store.readProposalForgetReceipt({ ...request, proposalId: unrelated }), /access_denied/);
    await assert.rejects(store.finishProposalForget(f.plan), /access_denied/);
    assert.deepEqual(await store.reserveProposalForget({ ...begin, rootProposalId: unrelated }), {
      status: 'conflict',
    });
    await assert.rejects(
      f
        .access(f.input, {
          assertWriteCurrent() {
            throw new Error('activation revoked');
          },
        })
        .reserveProposalForget(begin),
      /activation revoked/,
    );
    assert.equal(
      await f.redis.exists(Keys.proposalForgetFence(owner, root), Keys.proposalForgetFence(owner, unrelated)),
      0,
    );
    assert.equal(await f.redis.exists(...f.purgeKeys), f.purgeKeys.length);
  },
);

test(
  'exact proposal purge script refuses a last-moment byte change without applying deletions',
  { skip },
  async (t) => {
    const f = await fixture(t);
    let evalCalled = false;
    const returned = new Proxy(f.redis, {
      get(target, key) {
        if (key === 'eval')
          return async (script, ...args) => {
            if (script === FINISH_HARD_FORGET_LUA) {
              evalCalled = true;
              await target.set(Keys.candidate(owner, leaf), f.lineage[1].raw + '\n');
            }
            return target.eval(script, ...args);
          };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const store = f.access(f.input, {}, timestamp, returned);
    assert.deepEqual(await store.reserveProposalForget(begin), { status: 'fenced' });
    assert.deepEqual(await store.finishProposalForget(f.plan), { outcome: 'conflict' });
    assert.equal(evalCalled, true);
    assert.equal(await f.redis.exists(Keys.proposalForgetFence(owner, root)), 0);
    assert.equal(await f.redis.get(Keys.candidate(owner, leaf)), f.lineage[1].raw + '\n');
    assert.equal(await f.redis.exists(...f.purgeKeys), f.purgeKeys.length);
    assert.equal(await store.readProposalForgetReceipt(request), null);
  },
);

test(
  'absence receipt is atomic with current exact existence and replays only on the authorized request',
  { skip },
  async (t) => {
    const f = await fixture(t);
    const store = f.access();
    assert.deepEqual(await store.recordProposalForgetAbsence({ ...request, receipt: f.receipt('already_absent') }), {
      outcome: 'conflict',
    });
    const missingScope = { ...f.input, kind: 'callback_proposal', proposalId: 'person_candidate_absent' };
    delete missingScope.confirmed;
    delete missingScope.expectedRevision;
    const callback = f.access(missingScope, { catId: 'callback-cat' });
    assert.deepEqual(await callback.admitProposalForget(missingScope), { requestedAt: timestamp });
    const missing = { proposalId: missingScope.proposalId, requestId, receipt: f.receipt('already_absent') };
    assert.deepEqual(await callback.recordProposalForgetAbsence(missing), {
      outcome: 'already_absent',
      receipt: missing.receipt,
    });
    assert.deepEqual(
      await callback.readProposalForgetReceipt({ proposalId: missing.proposalId, requestId }),
      missing.receipt,
    );
  },
);
