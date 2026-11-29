import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { MemoryCueEpisodeStore } from '../../dist/domains/memory/cue/MemoryCueEpisodeStore.js';
import { projectInvocationCues } from '../../dist/domains/memory/cue/project-invocation-cues.js';
import { IndexBuilder } from '../../dist/domains/memory/IndexBuilder.js';
import { MatterMemoryService } from '../../dist/domains/memory/matters/MatterMemoryService.js';
import { matterOpeningDirectory } from '../../dist/domains/memory/matters/matter-opening-directory.js';
import { matterDigest } from '../../dist/domains/memory/matters/matter-source.js';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';

const astra = { userId: 'owner-a', viewer: { type: 'cat', catId: 'codex-astra' } };
const sol = { userId: 'owner-a', viewer: { type: 'cat', catId: 'codex61-sol' } };
const owner = { userId: 'owner-a', viewer: { type: 'user' } };
const scope = { ownerUserId: 'owner-a', threadId: 'b', invocationId: 'read-b' };
const selection = (message, extra = {}) => ({
  threadId: message.threadId,
  messageId: message.id,
  segment: 'body',
  start: 0,
  end: message.content.length,
  quote: message.content,
  ...extra,
});

describe('F332 canonical matters: privacy, lossless sources and immutable read evidence', () => {
  let directory;
  let evidence;
  let service;
  let messages;
  let threads;
  let sequence;
  let dbPath;
  const message = (id, content, extra = {}) => ({
    id,
    threadId: 'a',
    userId: 'owner-a',
    from: { kind: 'user', userId: 'owner-a' },
    catId: null,
    content,
    timestamp: 100,
    mentions: [],
    ...extra,
  });
  const reopen = async () => {
    evidence = new SqliteEvidenceStore(dbPath);
    await evidence.initialize();
    service = new MatterMemoryService({
      db: evidence.getDb(),
      runWrite: (operation) => evidence.runExclusive(operation),
      messageStore: { getById: (id) => messages.get(id) ?? null },
      threadStore: {
        get: (id) => threads.get(id) ?? null,
        list: (userId) => [...threads.values()].filter((thread) => thread.createdBy === userId),
      },
    });
  };
  const create = async (sources, title = 'Settings decision') =>
    service.write(astra, {
      operation: 'create',
      requestId: `create-${sequence++}`,
      title,
      description: 'Cat interpretation',
      sources,
    });
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'f332-matters-'));
    dbPath = join(directory, 'memory.sqlite');
    messages = new Map();
    threads = new Map([
      ['a', { id: 'a', createdBy: 'owner-a' }],
      ['b', { id: 'b', createdBy: 'owner-a' }],
      ['foreign', { id: 'foreign', createdBy: 'owner-b' }],
    ]);
    sequence = 0;
    messages.set('first', message('first', 'Use the current workspace entry.'));
    await reopen();
  });
  afterEach(async () => {
    await evidence.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it('revalidates mixed-page metadata for each cat, including retired sources, and keeps owner management possible', async () => {
    messages.set(
      'private',
      message('private', 'Private title material', { visibility: 'whisper', whisperTo: ['codex-astra'] }),
    );
    const created = await create(
      [selection(messages.get('first')), selection(messages.get('private'))],
      'Private mixed matter',
    );
    const id = created.matter.matterId;
    assert.equal((await service.catalog(astra)).items.length, 1);
    assert.deepEqual(await service.catalog(sol), { items: [] });
    await assert.rejects(service.read(sol, id), /not_available/);
    const page = await service.read(astra, id);
    const hidden = page.entries.find((entry) => entry.source.messageId === 'private');
    await service.write(astra, {
      operation: 'retire_entry',
      requestId: 'retire-private',
      matterId: id,
      expectedRevision: page.matter.revision,
      entryId: hidden.entryId,
    });
    assert.deepEqual(await service.catalog(sol, { query: 'Private' }), { items: [] });
    assert.deepEqual(await service.catalog({ ...astra, userId: 'owner-b' }), { items: [] });
    messages.get('private').deletedAt = 200;
    const managed = await service.catalog(owner, { management: true });
    assert.deepEqual(Object.keys(managed.items[0]).sort(), ['matterId', 'revision', 'status', 'unavailable']);
    assert.equal(JSON.stringify(managed).includes('Private'), false);
    const retired = await service.write(owner, {
      operation: 'retire',
      requestId: 'retire-unavailable',
      matterId: id,
      expectedRevision: managed.items[0].revision,
    });
    const forgotten = await service.write(owner, {
      operation: 'forget',
      requestId: 'forget-unavailable',
      matterId: id,
      expectedRevision: retired.matter.revision,
    });
    assert.equal(forgotten.outcome, 'forgotten');
    assert.equal((await service.catalog(owner, { management: true })).items.length, 0);
  });

  it('rejects foreign, recalled, deleted-thread and unpublished source admission without leaking a page', async () => {
    for (const [id, changes] of [
      ['foreign', { threadId: 'foreign', userId: 'owner-b' }],
      ['recalled', { recall: { recalledAt: 5 } }],
      ['queued', { deliveryStatus: 'queued' }],
      ['deleted', { _tombstone: true }],
    ]) {
      const source = message(id, 'Should stay unavailable', changes);
      messages.set(id, source);
      await assert.rejects(create([selection(source)]), /not_available/);
    }
    threads.get('a').deletedAt = 10;
    await assert.rejects(create([selection(messages.get('first'))]), /not_available/);
    assert.equal(evidence.getDb().prepare('SELECT COUNT(*) AS n FROM memory_matters').get().n, 0);
  });

  it('persists lightweight summaries, detects message changes and keeps historical unknown authors through additive migration', async () => {
    const legacy = await create([selection(messages.get('first'))], 'Existing quoted page');
    const db = evidence.getDb();
    // Recreate the deployed pre-summary columns, not a rewritten legacy page.
    db.exec(`UPDATE memory_matter_requests SET result_json = json_remove(result_json, '$.writeRef', '$.snapshot');
      ALTER TABLE memory_matters DROP COLUMN description_author_json;
      ALTER TABLE memory_matters DROP COLUMN description_author_role;
      ALTER TABLE memory_matters DROP COLUMN description_entry_id;
      ALTER TABLE memory_matters DROP COLUMN access_guards_json;
      ALTER TABLE memory_matter_entries DROP COLUMN summary;
      ALTER TABLE memory_matter_entries DROP COLUMN summary_author_json;
      ALTER TABLE memory_matter_entries DROP COLUMN summary_author_role;
      DELETE FROM schema_version WHERE version >= 84;`);
    await evidence.close();
    await reopen();
    const old = await service.read(sol, legacy.matter.matterId);
    assert.equal(old.matter.descriptionAuthor, undefined);
    assert.equal(old.entries[0].summaryAuthor, undefined);
    assert.equal(old.entries[0].quote, messages.get('first').content);
    const input = {
      operation: 'create',
      requestId: 'summary-persist',
      title: 'Light memory',
      summary: '只是一句归纳。',
      sources: [{ threadId: 'a', messageId: 'first' }],
    };
    const created = await service.write(astra, input);
    messages.set(
      'private-trigger',
      message('private-trigger', 'A private trigger', {
        visibility: 'whisper',
        whisperTo: ['codex-astra'],
      }),
    );
    const guarded = await service.write(
      { ...astra, invocation: { threadId: 'a', triggerMessageId: 'private-trigger' } },
      {
        operation: 'create',
        requestId: 'persist-privacy',
        title: 'Private note',
        summary: 'Private interpretation',
        sources: [{ threadId: 'a' }],
      },
    );
    await evidence.close();
    await reopen();
    await assert.rejects(service.read(sol, guarded.matter.matterId), /not_available/);
    const guardedPage = await service.read(astra, guarded.matter.matterId);
    assert.equal(guardedPage.entries[0].source.kind, 'thread');
    assert.equal(JSON.stringify(guardedPage).includes('accessGuards'), false);
    messages.get('private-trigger').recall = { recalledAt: 200 };
    await assert.rejects(service.read(astra, guarded.matter.matterId), /not_available/);
    assert.equal(
      (await service.writeSnapshot(sol, created.matter.matterId, created.writeRef)).entries[0].summary,
      input.summary,
    );
    assert.deepEqual(await service.write(astra, input), created);
    const read = await service.readForInvocation(scope, 'codex61-sol', created.matter.matterId);
    assert.equal(read.entries[0].summary, input.summary);
    assert.deepEqual(read.entries[0].summaryAuthor, { kind: 'agent', catId: 'codex-astra' });
    const details = new MemoryCueEpisodeStore(evidence.getDb()).listByInvocation('owner-a', 'b', 'read-b')[0]
      .readDetails;
    assert.equal((await service.readReceipt('owner-a', 'codex61-sol', details)).status, 'current');
    messages.get('first').content += '  ';
    const changed = await service.read(sol, created.matter.matterId);
    assert.equal(
      changed.entries[0].sourceStatus,
      'changed',
      'Even raw whitespace changes invalidate a message-level snapshot',
    );
    assert.equal(changed.summaryStatus, 'sources_changed');
    assert.equal(changed.entries[0].summary, input.summary);
    assert.equal((await service.readReceipt('owner-a', 'codex61-sol', details)).status, 'changed');
    await service.write(owner, {
      operation: 'forget',
      requestId: 'forget-light',
      matterId: created.matter.matterId,
      expectedRevision: 1,
    });
    await evidence.close();
    await reopen();
    assert.equal((await service.write(astra, input)).outcome, 'forgotten');
    await assert.rejects(service.read(sol, created.matter.matterId), /not_available/);
  });

  it('preserves raw whitespace, block/attachment coordinates and the two speakers of a quote', async () => {
    messages.set(
      'quoted',
      message('quoted', 'One  precise\nquote', { from: { kind: 'agent', catId: 'codex61-sol' }, catId: 'codex61-sol' }),
    );
    const attachment = {
      v: 1,
      id: 'quote-1',
      kind: 'quote',
      text: messages.get('quoted').content,
      comment: '  Keep this\nspacing.  ',
      selectionStart: 0,
      selectionEnd: messages.get('quoted').content.length,
      source: { kind: 'message', threadId: 'a', messageId: 'quoted', senderCatId: 'codex61-sol' },
    };
    const outer = message('outer', 'Body plus serialized quote', {
      contentBlocks: [
        { type: 'text', text: 'Owner body' },
        { type: 'context_attachment', attachment },
      ],
    });
    messages.set('outer', outer);
    const source = (segment, text) =>
      selection(outer, {
        segment,
        contentBlockIndex: 1,
        attachmentId: 'quote-1',
        start: 0,
        end: text.length,
        quote: text,
      });
    const created = await create([source('quote_comment', attachment.comment), source('quote_text', attachment.text)]);
    const page = await service.read(astra, created.matter.matterId);
    const comment = page.entries.find((entry) => entry.source.segment === 'quote_comment');
    const quote = page.entries.find((entry) => entry.source.segment === 'quote_text');
    assert.equal(comment.quote, attachment.comment);
    assert.equal(comment.source.author.kind, 'user');
    assert.equal(quote.attribution, 'quoted_in_message');
    assert.equal(quote.verifiedQuotedAuthor.catId, 'codex61-sol');
    messages.delete('quoted');
    assert.equal(
      (await service.read(astra, created.matter.matterId)).entries.find(
        (entry) => entry.attribution === 'quoted_in_message',
      ).verifiedQuotedAuthor,
      undefined,
    );
    attachment.comment = attachment.comment.trim();
    const changed = await service.read(astra, created.matter.matterId);
    assert.ok(changed.entries.every((entry) => entry.sourceStatus === 'changed' && entry.quote === undefined));
    await assert.rejects(create([selection(outer)]), /invalid_source/);
  });

  it('keeps pages, replacements, exact retries and forget suppression through force rebuild and reopening', async () => {
    const input = {
      operation: 'create',
      requestId: 'persistent-create',
      title: 'Persistence',
      description: '',
      sources: [selection(messages.get('first'))],
    };
    const [created, retry] = await Promise.all([service.write(astra, input), service.write(astra, input)]);
    assert.deepEqual(retry, created);
    const id = created.matter.matterId;
    messages.set('replacement', message('replacement', 'The revised entry.'));
    const page = await service.read(astra, id);
    await service.write(astra, {
      operation: 'correct',
      requestId: 'correct-persist',
      matterId: id,
      expectedRevision: 1,
      entryId: page.entries[0].entryId,
      source: selection(messages.get('replacement')),
    });
    const docs = join(directory, 'docs');
    mkdirSync(docs);
    writeFileSync(join(docs, 'note.md'), '# Index fixture\n');
    await new IndexBuilder(evidence, docs).rebuild({ force: true });
    await evidence.close();
    await reopen();
    assert.deepEqual(await service.write(astra, input), created);
    const restored = await service.read(astra, id, { history: true });
    assert.equal(restored.entries.find((entry) => entry.source.messageId === 'first').status, 'superseded');
    assert.equal((await service.read(sol, id)).entries[0].quote, 'The revised entry.');
    await service.write(owner, { operation: 'forget', requestId: 'forget-persist', matterId: id, expectedRevision: 2 });
    await new IndexBuilder(evidence, docs).rebuild({ force: true });
    await evidence.close();
    await reopen();
    assert.equal((await service.write(astra, input)).outcome, 'forgotten');
    assert.deepEqual(await service.catalog(astra), { items: [] });
    await assert.rejects(service.write(astra, { ...input, title: 'different retry' }), /request_conflict/);
  });

  it('records atomic read pairs, merges pages only in projection and preserves old versions after correction', async () => {
    messages.set('second', message('second', 'Another source.'));
    const id = (await create([selection(messages.get('first')), selection(messages.get('second'))])).matter.matterId;
    await service.catalog(sol);
    await service.read(owner, id);
    const db = evidence.getDb();
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_cue_events').get().n, 0);
    db.exec(
      "CREATE TEMP TRIGGER fail_matter_drill BEFORE INSERT ON memory_cue_events WHEN NEW.consumption_outcome = 'drilled' BEGIN SELECT RAISE(ABORT, 'read pair fault'); END",
    );
    await assert.rejects(service.readForInvocation(scope, 'codex61-sol', id), /read pair fault/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_cue_events').get().n, 0);
    db.exec('DROP TRIGGER fail_matter_drill');
    const first = await service.readForInvocation(scope, 'codex61-sol', id, { limit: 1 });
    const originalRows = db.prepare('SELECT * FROM memory_cue_events ORDER BY rowid').all();
    await service.readForInvocation(scope, 'codex61-sol', id, { limit: 1 });
    assert.deepEqual(db.prepare('SELECT * FROM memory_cue_events ORDER BY rowid').all(), originalRows);
    await service.readForInvocation(scope, 'codex61-sol', id, { limit: 1, cursor: first.nextCursor });
    const ledger = new MemoryCueEpisodeStore(db);
    const cues = projectInvocationCues(ledger.listByInvocation('owner-a', 'b', 'read-b'));
    assert.equal(cues.length, 1);
    assert.equal(cues[0].source, 'pull');
    assert.equal(cues[0].readDetails.entries.length, 2);
    assert.equal(cues[0].status, 'drilled');
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM memory_cue_events WHERE consumption_outcome = 'applied'").get().n,
      0,
    );
    assert.throws(() => db.prepare('UPDATE memory_cue_events SET occurred_at = 5').run(), /append-only/);
    await service.write(owner, {
      operation: 'edit',
      requestId: 'explanation',
      matterId: id,
      expectedRevision: 1,
      title: 'Changed title',
      description: 'Changed interpretation',
    });
    assert.deepEqual(await service.readReceipt('owner-a', 'codex61-sol', cues[0].readDetails), {
      status: 'changed',
      title: 'Changed title',
    });
    await service.readForInvocation(scope, 'codex61-sol', id);
    assert.equal(projectInvocationCues(ledger.listByInvocation('owner-a', 'b', 'read-b')).length, 2);
    messages.get('first').visibility = 'whisper';
    messages.get('first').whisperTo = ['codex-astra'];
    assert.deepEqual(await service.readReceipt('owner-a', 'codex61-sol', cues[0].readDetails), {
      status: 'not_available',
    });
    await assert.rejects(service.readForInvocation(scope, 'codex61-sol', id), /not_available/);
  });

  it('pages visible catalogue entries without exposing hidden-page counts and refreshes the opening directory', async () => {
    for (let index = 0; index < 14; index++) await create([selection(messages.get('first'))], `Matter ${index}`);
    messages.set('hidden', message('hidden', 'secret', { visibility: 'whisper', whisperTo: ['codex-astra'] }));
    await create([selection(messages.get('hidden'))], 'Secret title');
    const directoryText = await matterOpeningDirectory(service, 'owner-a', 'codex61-sol');
    assert.equal(directoryText.includes('Secret title'), false);
    const first = await service.catalog(sol);
    assert.equal(first.items.length, 12);
    assert.ok(first.nextCursor);
    const last = await service.catalog(sol, { cursor: first.nextCursor });
    assert.equal(last.items.length, 2);
    assert.equal(last.nextCursor, undefined);
    await assert.rejects(service.catalog(astra, { cursor: first.nextCursor }), /invalid_cursor/);
    const updated = await service.write(owner, {
      operation: 'edit',
      requestId: 'directory-edit',
      matterId: first.items[0].matterId,
      expectedRevision: first.items[0].revision,
      title: 'New directory title',
      description: '',
    });
    assert.equal(updated.matter.revision, 2);
    assert.match(await matterOpeningDirectory(service, 'owner-a', 'codex61-sol'), /New directory title/);
  });

  it('orders matter entries newest-first, paginates older entries with totalEntries, and rejects invalid cursors', async () => {
    const created = await service.write(astra, {
      operation: 'create',
      requestId: 'order-1',
      title: 'Long commander ledger',
      description: 'Top summary',
      summary: 'Entry 1',
      sources: [{ threadId: 'a' }],
    });
    const id = created.matter.matterId;
    for (let i = 2; i <= 7; i++) {
      await service.write(astra, {
        operation: 'append',
        requestId: `order-${i}`,
        matterId: id,
        expectedRevision: i - 1,
        summary: `Entry ${i}`,
        sources: [{ threadId: 'a' }],
      });
    }
    const beforeRetire = await service.read(owner, id, { limit: 30 });
    const retiredTarget = beforeRetire.entries.find((entry) => entry.summary === 'Entry 2');
    await service.write(owner, {
      operation: 'retire_entry',
      requestId: 'retire-entry-2',
      matterId: id,
      expectedRevision: 7,
      entryId: retiredTarget.entryId,
    });

    const page1 = await service.read(owner, id, { limit: 5 });
    assert.equal(page1.totalEntries, 6);
    assert.deepEqual(
      page1.entries.map((entry) => entry.summary),
      ['Entry 7', 'Entry 6', 'Entry 5', 'Entry 4', 'Entry 3'],
    );
    assert.ok(page1.nextCursor);

    const page2 = await service.read(owner, id, { limit: 5, cursor: page1.nextCursor });
    assert.equal(page2.totalEntries, 6);
    assert.deepEqual(
      page2.entries.map((entry) => entry.summary),
      ['Entry 1'],
    );
    assert.equal(page2.nextCursor, undefined);

    const withHistory = await service.read(owner, id, { history: true, limit: 5 });
    assert.equal(withHistory.totalEntries, 7);
    assert.equal(withHistory.entries[0].summary, 'Entry 7');

    const badCursor = Buffer.from(JSON.stringify({ scope: 'wrong', after: 'entry_missing' })).toString('base64url');
    await assert.rejects(service.read(owner, id, { cursor: badCursor }), /invalid_cursor/);
  });

  it('rejects pre-upgrade UUID-order cursors with invalid_cursor while continuing cleanly with new newest-first cursors', async () => {
    const created = await service.write(astra, {
      operation: 'create',
      requestId: 'legacy-cur-1',
      title: 'Upgrade cursor boundary',
      summary: 'a',
      sources: [{ threadId: 'a' }],
    });
    const id = created.matter.matterId;
    for (const [idx, label] of ['c', 'b', 'd'].entries()) {
      await service.write(astra, {
        operation: 'append',
        requestId: `legacy-cur-${idx + 2}`,
        matterId: id,
        expectedRevision: idx + 1,
        summary: label,
        sources: [{ threadId: 'a' }],
      });
    }
    const db = evidence.getDb();
    // Force deterministic entry_id vs created_at so UUID order [a,b,c,d] differs from newest-first [d,b,c,a]
    const rows = db.prepare('SELECT entry_id, summary FROM memory_matter_entries WHERE matter_id = ?').all(id);
    const byLabel = new Map(rows.map((r) => [r.summary, r.entry_id]));
    db.prepare('UPDATE memory_matter_entries SET created_at = ? WHERE entry_id = ?').run(100, byLabel.get('a'));
    db.prepare('UPDATE memory_matter_entries SET created_at = ? WHERE entry_id = ?').run(200, byLabel.get('c'));
    db.prepare('UPDATE memory_matter_entries SET created_at = ? WHERE entry_id = ?').run(300, byLabel.get('b'));
    db.prepare('UPDATE memory_matter_entries SET created_at = ? WHERE entry_id = ?').run(400, byLabel.get('d'));

    // Pre-upgrade scope did not bind sort-order version: [userId, actorKey, publicReply, matterId, revision, history]
    const legacyOwnerScope = matterDigest(['owner-a', 'owner', false, id, 4, false]);
    const legacyOwnerCursor = Buffer.from(
      JSON.stringify({ scope: legacyOwnerScope, after: byLabel.get('b') }),
    ).toString('base64url');
    await assert.rejects(service.read(owner, id, { limit: 2, cursor: legacyOwnerCursor }), /invalid_cursor/);

    const legacyCatScope = matterDigest(['owner-a', 'cat:codex61-sol', false, id, 4, false]);
    const legacyCatCursor = Buffer.from(JSON.stringify({ scope: legacyCatScope, after: byLabel.get('b') })).toString(
      'base64url',
    );
    await assert.rejects(
      service.readForInvocation(scope, 'codex61-sol', id, { limit: 2, cursor: legacyCatCursor }),
      /invalid_cursor/,
    );

    // Newly issued newest-first cursors paginate [d, b] -> [c, a] with zero skipped or duplicated entries
    const firstPage = await service.read(owner, id, { limit: 2 });
    assert.deepEqual(
      firstPage.entries.map((e) => e.summary),
      ['d', 'b'],
    );
    assert.ok(firstPage.nextCursor);
    const secondPage = await service.read(owner, id, { limit: 2, cursor: firstPage.nextCursor });
    assert.deepEqual(
      secondPage.entries.map((e) => e.summary),
      ['c', 'a'],
    );
    assert.equal(secondPage.nextCursor, undefined);
  });
});
