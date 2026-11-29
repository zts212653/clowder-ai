import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { headers, matterCallbackFixture } from './helpers/matter-callback-fixture.js';

// 11-26 18:4x PST（thread_mw9jh0edn2fvrbny#0001795747676190-000153-d9d9f7e5 与 #0001795748013895-000186-085a3680）：
// 第一次 correct 成功、回执给了新版本号却没给新条目编号；拿新版本号配旧编号再改，一律落进笼统的 404 not_available。
describe('F332 correcting an entry that an earlier correction already replaced', () => {
  let fixture;
  let sequence = 0;
  beforeEach(async () => {
    fixture = await matterCallbackFixture();
  });
  afterEach(async () => {
    await fixture.app.close();
    await fixture.evidenceStore.close();
  });
  const request = (input, caller = 'call-a') =>
    fixture.app.inject({
      method: 'POST',
      url: '/api/callbacks/memory-matters/write',
      headers: headers(caller),
      payload: { requestId: `superseded-${sequence++}`, ...input },
    });
  const write = async (input, caller = 'call-a') => {
    const response = await request(input, caller);
    assert.ok(response.statusCode < 300, response.body);
    return response.json();
  };
  const read = async (matterId, history = false) => {
    const response = await fixture.app.inject({
      url: `/api/callbacks/memory-matters/${matterId}?history=${history}`,
      headers: headers('call-a'),
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const threads = () => [{ threadId: fixture.threadA.id }, { threadId: fixture.threadB.id }];
  const page = async () => {
    const [a] = threads();
    const created = await write({ operation: 'create', title: 'Status page', summary: '第一版', sources: [a] });
    return { matterId: created.matter.matterId, created, first: (await read(created.matter.matterId)).entries[0] };
  };

  it('create, append and correct receipts name the entry each one wrote', async () => {
    const [a, b] = threads();
    const { matterId, created, first } = await page();
    assert.deepEqual(created.entryIds, [first.entryId]);

    const appended = await write({ operation: 'append', matterId, expectedRevision: 1, summary: '追加', sources: [b] });
    const added = (await read(matterId)).entries.find((entry) => entry.entryId !== first.entryId);
    assert.deepEqual(appended.entryIds, [added.entryId]);

    const corrected = await write({
      operation: 'correct',
      matterId,
      expectedRevision: 2,
      entryId: first.entryId,
      summary: '第二版',
      source: a,
    });
    const replacement = (await read(matterId)).entries.find((entry) => entry.summary === '第二版');
    assert.deepEqual(corrected.entryIds, [replacement.entryId]);
    assert.notEqual(replacement.entryId, first.entryId);
  });

  it('the old id says it was replaced and gives the current one, which then works', async () => {
    const [a] = threads();
    const { matterId, first } = await page();
    const once = await write({
      operation: 'correct',
      matterId,
      expectedRevision: 1,
      entryId: first.entryId,
      summary: '第二版',
      source: a,
    });
    const second = await write({
      operation: 'correct',
      matterId,
      expectedRevision: 2,
      entryId: once.entryIds[0],
      summary: '第三版',
      source: a,
    });

    // the shape of 11-26: the page revision from the last receipt, the entry id from before the first correction
    for (const operation of ['correct', 'retire_entry']) {
      const response = await request({
        operation,
        matterId,
        expectedRevision: 3,
        entryId: first.entryId,
        ...(operation === 'correct' ? { summary: '第四版', source: a } : {}),
      });
      assert.equal(response.statusCode, 409, response.body);
      const body = response.json();
      assert.equal(body.error, 'entry_superseded');
      assert.equal(body.currentEntryId, second.entryIds[0], 'follows the whole chain to the active entry');
      assert.match(body.message, new RegExp(second.entryIds[0]));
    }
    assert.equal((await read(matterId)).matter.revision, 3, 'a refused change writes nothing');

    const fixed = await write({
      operation: 'correct',
      matterId,
      expectedRevision: 3,
      entryId: second.entryIds[0],
      summary: '第四版',
      source: a,
    });
    assert.equal(fixed.matter.revision, 4);
  });

  it('a stale page revision still says stale first, and a retry of the applied request replays its receipt', async () => {
    const [a] = threads();
    const { matterId, first } = await page();
    const input = {
      operation: 'correct',
      requestId: 'same-correction',
      matterId,
      expectedRevision: 1,
      entryId: first.entryId,
      summary: '第二版',
      source: a,
    };
    const applied = await write(input);
    assert.deepEqual(await write(input), applied, 'the same request is answered by its stored receipt');

    const stale = await request({ ...input, requestId: 'stale', summary: '第三版' });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error, 'stale_revision');
  });

  it('an entry whose line ends retired says so and names no current entry', async () => {
    const [a, b] = threads();
    const { matterId, first } = await page();
    const replaced = await write({
      operation: 'correct',
      matterId,
      expectedRevision: 1,
      entryId: first.entryId,
      summary: '第二版',
      source: a,
    });
    await write({ operation: 'retire_entry', matterId, expectedRevision: 2, entryId: replaced.entryIds[0] });
    await write({ operation: 'append', matterId, expectedRevision: 3, summary: '另一条', sources: [b] });

    for (const entryId of [first.entryId, replaced.entryIds[0]]) {
      const response = await request({
        operation: 'correct',
        matterId,
        expectedRevision: 4,
        entryId,
        summary: '再改',
        source: a,
      });
      assert.equal(response.statusCode, 409, response.body);
      assert.equal(response.json().error, 'entry_retired');
      assert.equal(response.json().currentEntryId, undefined);
      assert.match(response.json().message, /append/i, 'a correction of retired content can come back as a new entry');

      // 守望猫 11-27：撤下一条已撤下的条目，照「改为追加」做会把刚撤掉的内容写回来
      const retire = await request({ operation: 'retire_entry', matterId, expectedRevision: 4, entryId });
      assert.equal(retire.statusCode, 409, retire.body);
      assert.equal(retire.json().error, 'entry_retired');
      assert.doesNotMatch(retire.json().message, /append/i);
    }
    assert.equal((await read(matterId)).matter.revision, 4, 'a refused change writes nothing');
  });

  it('an id that was never on the page stays not_available', async () => {
    const [a] = threads();
    const { matterId } = await page();
    const response = await request({
      operation: 'correct',
      matterId,
      expectedRevision: 1,
      entryId: 'entry_00000000-0000-4000-8000-000000000000',
      summary: '第二版',
      source: a,
    });
    assert.equal(response.statusCode, 404);
    assert.equal(response.json().error, 'not_available');
  });

  it('a correction that lands on an existing active entry names that entry', async () => {
    const [a, b] = threads();
    const created = await write({ operation: 'create', title: 'Dedup', summary: '归纳', sources: [a, b] });
    const matterId = created.matter.matterId;
    const entries = (await read(matterId)).entries;
    const target = entries.find((entry) => entry.source.threadId === a.threadId);
    const other = entries.find((entry) => entry.entryId !== target.entryId);
    assert.deepEqual(new Set(created.entryIds), new Set(entries.map((entry) => entry.entryId)));

    const corrected = await write({
      operation: 'correct',
      matterId,
      expectedRevision: 1,
      entryId: other.entryId,
      summary: other.summary,
      source: a,
    });
    assert.deepEqual(corrected.entryIds, [target.entryId]);
    const response = await request({
      operation: 'correct',
      matterId,
      expectedRevision: 2,
      entryId: other.entryId,
      summary: '改',
      source: b,
    });
    assert.equal(response.json().currentEntryId, target.entryId);
  });
});
