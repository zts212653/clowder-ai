import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTick } from 'node:timers/promises';

import {
  holdWriteOpportunityDelivery,
  resolveWriteOpportunityDispositionBinding,
} from '../../../dist/domains/memory/people/WriteOpportunityDispositionBinding.js';
import { createCodexAppServerObservation } from '../../../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-app-server-observation.js';

const ownerUserId = 'fixture-owner';
const invocationId = 'fixture-invocation';
const ref = {
  opportunityId: `write_opp_${'1'.repeat(32)}`,
  dedupeLineage: `write_lineage_${'2'.repeat(32)}`,
  generation: 1,
};
const now = Date.now();

function deliveryFixture() {
  let record = null;
  const controller = new AbortController();
  const proof = holdWriteOpportunityDelivery({ ownerUserId, invocationId, refs: [ref], signal: controller.signal });
  const store = {
    async get(owner, id) {
      return owner === ownerUserId && id === record?.opportunityId ? record : null;
    },
    async listInvocationOpportunityIds(owner, invocation) {
      return owner === ownerUserId && invocation === record?.invocationId ? [record.opportunityId] : [];
    },
  };
  const resolve = (request = {}) =>
    resolveWriteOpportunityDispositionBinding({ ownerUserId, invocationId, now, store, ...request });
  return {
    proof,
    resolve,
    controller,
    write() {
      record = { ...ref, ownerUserId, invocationId, expiresAt: now + 10_000 };
      return record;
    },
  };
}

test('early exact callback waits for the durable F296 record, and no-ref fallback cannot pass that wait', async (t) => {
  const f = deliveryFixture();
  t.after(() => f.proof.release());
  let settled = false;
  const bound = f.resolve({ ref }).then((value) => {
    settled = true;
    return value;
  });
  const unbound = f.resolve();
  await nextTick();
  assert.equal(settled, false);
  assert.deepEqual(await f.resolve({ ownerUserId: 'another-owner', ref }), {
    status: 'rejected',
    reason: 'unknown_opportunity',
  });
  assert.deepEqual(await f.resolve({ ref: { ...ref, generation: 2 } }), {
    status: 'rejected',
    reason: 'write_opportunity_evidence_unavailable',
  });
  const record = f.write();
  f.proof.settle(true);
  assert.deepEqual(await bound, { status: 'resolved', record });
  assert.deepEqual(await unbound, { status: 'rejected', reason: 'write_opportunity_ref_required' });
});

test('pending proof conveys no authority on aborted callbacks or a positive observation without durable delivery', async (t) => {
  const f = deliveryFixture();
  t.after(() => f.proof.release());
  const request = new AbortController();
  const waiting = f.resolve({ ref, signal: request.signal });
  request.abort();
  assert.deepEqual(await waiting, { status: 'rejected', reason: 'write_opportunity_evidence_unavailable' });
  f.proof.settle(true);
  assert.deepEqual(await f.resolve({ ref }), { status: 'rejected', reason: 'unknown_opportunity' });
  assert.deepEqual(await f.resolve(), { status: 'rejected', reason: 'write_opportunity_evidence_unavailable' });
});

function codexWire(signal, observed) {
  const requests = [];
  const frames = [];
  const observer = createCodexAppServerObservation();
  const process = observer.wrap({
    async write(frame) {
      requests.push(JSON.parse(Buffer.from(frame).toString('utf8')));
    },
    stdout: (async function* () {
      for (const frame of frames) yield Buffer.from(JSON.stringify(frame) + '\n');
    })(),
  });
  const body = '  exact native body\r\ncontinued ';
  observer.begin('owned-thread', signal, [], { body, observed });
  const write = (text = body) =>
    process.write(
      Buffer.from(
        JSON.stringify({
          id: 41,
          jsonrpc: '2.0',
          method: 'turn/start',
          params: { threadId: 'owned-thread', input: [{ type: 'text', text }] },
        }) + '\n',
      ),
    );
  const item = (clientId, threadId = 'owned-thread', turnId = 'owned-turn') => ({
    method: 'item/completed',
    params: { threadId, turnId, item: { type: 'userMessage', clientId } },
  });
  return { frames, requests, process, body, write, item };
}

test('Codex owned App Server wire waits for exact thread, accepted turn and initial item before observing native consumption', async () => {
  const recorded = Promise.withResolvers();
  const stored = Promise.withResolvers();
  const controller = new AbortController();
  const receipts = [];
  const f = codexWire(controller.signal, async (deliveryId) => {
    receipts.push(deliveryId);
    recorded.resolve();
    await stored.promise;
  });
  await f.write();
  const sent = f.requests[0];
  assert.equal(sent.params.input[0].text, f.body);
  const exactId = sent.params.clientUserMessageId;
  assert.equal(typeof exactId, 'string');
  f.frames.push(
    f.item('foreign-client'),
    f.item(exactId, 'foreign-thread'),
    { id: 41, result: { turn: { id: 'owned-turn', status: 'inProgress' } } },
    f.item(exactId, 'owned-thread', 'foreign-turn'),
    f.item(exactId),
    f.item(exactId),
  );
  const iter = f.process.stdout[Symbol.asyncIterator]();
  for (let earlier = 0; earlier < 4; earlier++) {
    assert.equal((await iter.next()).done, false);
    assert.deepEqual(receipts, []);
  }
  let yielded = false;
  const ackFrame = iter.next().then((value) => {
    yielded = true;
    return value;
  });
  await recorded.promise;
  assert.equal(yielded, false);
  stored.resolve();
  assert.equal((await ackFrame).done, false);
  assert.equal((await iter.next()).done, false);
  assert.equal((await iter.next()).done, true);
  assert.deepEqual(receipts, [exactId]);
});

test('Codex never prepares renamed prompt content or reports a native item with unrelated response ownership', async () => {
  const received = [];
  const c = new AbortController();
  const mismatch = codexWire(c.signal, (deliveryId) => {
    received.push(deliveryId);
  });
  await assert.rejects(mismatch.write('different native body'), /does not match the committed request/);
  assert.deepEqual(mismatch.requests, []);

  const wrong = codexWire(c.signal, (deliveryId) => {
    received.push(deliveryId);
  });
  await wrong.write();
  const exactId = wrong.requests[0].params.clientUserMessageId;
  wrong.frames.push(
    wrong.item(exactId),
    { id: 42, result: { turn: { id: 'owned-turn', status: 'inProgress' } } },
    wrong.item(exactId),
  );
  await Array.fromAsync(wrong.process.stdout);
  assert.deepEqual(received, []);
});
