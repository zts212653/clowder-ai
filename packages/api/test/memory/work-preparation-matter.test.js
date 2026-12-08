import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemoryCueRuntime } from '../../dist/domains/memory/cue/createMemoryCueRuntime.js';
import { matterPreparationFixture } from '../helpers/work-preparation-matter-fixture.js';

test('preparation keeps a thread-only summary and records its interpretation without claiming an original read', async (t) => {
  const f = await matterPreparationFixture(t);
  await f.matters.write(f.actor, {
    operation: 'retire',
    requestId: 'retire-original',
    matterId: f.created.matter.matterId,
    expectedRevision: 1,
  });
  await f.matters.write(f.actor, {
    operation: 'create',
    requestId: 'summary-only',
    title: 'html w3allconditions',
    summary: '只记归纳，原对话里保留完整条件。',
    sources: [{ threadId: 'history' }],
  });
  const prepared = await f.prepare();
  assert.equal(prepared.statusCode, 200, prepared.body);
  const [pointer] = prepared.json().pointers;
  assert.ok(pointer, prepared.body);
  const read = await f.app.inject({
    method: 'POST',
    url: '/api/callbacks/memory-cues/drill',
    payload: { handle: pointer.readRef.handle, requestId: 'read-light-summary' },
  });
  assert.equal(read.statusCode, 200, read.body);
  assert.equal(read.json().payload.entries[0].summary, '只记归纳，原对话里保留完整条件。');
  assert.equal(read.json().payload.entries[0].source.kind, 'thread');
  assert.equal(read.json().payload.entries[0].quote, undefined);
  const receipts = f.episodes.listByCue(f.actor.userId, pointer.cueId);
  assert.deepEqual(
    receipts.map((receipt) => receipt.consumptionOutcome),
    ['presented', 'drilled'],
  );
  assert.ok(receipts.every((receipt) => typeof receipt.readDetails.entries[0].entryRevision === 'string'));
  assert.ok(receipts.every((receipt) => receipt.readDetails.entries[0].sourceRevision === undefined));
});

test('a prepared Matter returns every supporting condition beyond twelve and records exactly those reads', async (t) => {
  const { actor, app, rows, episodes, prepare: runPrepare } = await matterPreparationFixture(t);
  const prepare = await runPrepare();
  assert.equal(prepare.statusCode, 200, prepare.body);
  const [pointer] = prepare.json().pointers;
  assert.ok(pointer, prepare.body);
  const read = await app.inject({
    method: 'POST',
    url: '/api/callbacks/memory-cues/drill',
    payload: { handle: pointer.readRef.handle, requestId: 'read-all-conditions' },
  });
  assert.equal(read.statusCode, 200, read.body);
  const page = read.json().payload;
  assert.deepEqual(page.entries.map((entry) => entry.quote).sort(), rows.map((row) => row.content).sort());
  assert.equal(page.nextCursor, undefined, 'this complete read has no omitted supporting source');
  const actual = page.entries.map((entry) => ({ entryId: entry.entryId, sourceRevision: entry.source.sourceRevision }));
  const receipts = episodes.listByCue(actor.userId, pointer.cueId);
  assert.deepEqual(
    receipts.map((receipt) => receipt.consumptionOutcome),
    ['presented', 'drilled'],
  );
  for (const receipt of receipts) assert.deepEqual(receipt.readDetails.entries, actual);
});

test('prepared and historical drills use the bound consumer and stop when the memory plugin is unavailable', async (t) => {
  const f = await matterPreparationFixture(t);
  const prepared = await f.prepare();
  const [pointer] = prepared.json().pointers;
  const firstRead = await f.app.inject({
    method: 'POST',
    url: '/api/callbacks/memory-cues/drill',
    payload: { handle: pointer.readRef.handle, requestId: 'first-presented-drill' },
  });
  assert.equal(firstRead.statusCode, 200, firstRead.body);
  f.pluginCalls.length = 0;
  const [receipt] = f.episodes.listByCue(f.actor.userId, pointer.cueId);
  const request = {
    scope: f.scope,
    consumerCatId: f.auth.catId,
    family: 'matter',
    anchor: receipt.sourceAnchor,
    expectedRevision: receipt.sourceRevision,
  };
  const runtime = createMemoryCueRuntime({
    ownerUserId: f.actor.userId,
    episodeStore: f.episodes,
    readMatterDrill: f.readMatterDrill,
    messageStore: {},
    profileRepository: {},
    evidenceStore: {},
    eventStore: {},
    entityRegistry: {},
    tasteRepository: {},
    handles: {},
    autoDreamStore: {},
    projectDocsRoot: process.cwd(),
  });
  const historical = () => runtime.sourceReader.read(request);
  const fromPreparation = () => f.service.read({ ...request, opportunityId: receipt.opportunityId });
  for (const read of [historical, fromPreparation]) {
    const result = await read();
    assert.equal(result.status, 'ok');
    assert.equal(result.payload.entries.length, 13);
  }
  assert.deepEqual(
    f.pluginCalls.map(({ operation, caller }) => [
      operation,
      caller.userId,
      caller.catId,
      caller.threadId,
      caller.invocationId,
      caller.memoryPublicReply,
    ]),
    Array(2).fill(['matter.read_receipt', f.auth.userId, f.auth.catId, f.auth.threadId, f.auth.invocationId, true]),
  );

  assert.equal(
    (await runtime.sourceReader.read({ ...request, consumerCatId: 'unbound-fixture-cat' })).status,
    'not_available',
  );
  assert.equal(
    (await f.service.read({ ...request, consumerCatId: 'unbound-fixture-cat', opportunityId: receipt.opportunityId }))
      .status,
    'not_available',
  );
  assert.equal(f.pluginCalls.length, 2);

  const unavailable = { status: 'not_available', invalidationReason: 'scope_revoked' };
  f.state.pluginDisabled = true;
  for (const read of [historical, fromPreparation]) await assert.rejects(read);
  const retry = () =>
    f.app.inject({
      method: 'POST',
      url: '/api/callbacks/memory-cues/drill',
      payload: { handle: pointer.readRef.handle, requestId: 'retry-after-enable' },
    });
  const unavailableRead = await retry();
  assert.equal(unavailableRead.statusCode, 503, unavailableRead.body);
  assert.deepEqual(unavailableRead.json(), { error: 'source_read_failed', retryable: true });
  assert.equal(
    f.episodes.listByCue(f.actor.userId, pointer.cueId).some((row) => row.invalidationReason),
    false,
  );
  f.state.pluginDisabled = false;
  assert.equal((await retry()).statusCode, 200);
  f.history.createdBy = 'revoked-fixture-owner';
  for (const read of [historical, fromPreparation]) assert.deepEqual(await read(), unavailable);
});
