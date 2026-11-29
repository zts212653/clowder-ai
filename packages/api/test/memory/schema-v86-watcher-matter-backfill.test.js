import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { MemoryCueEpisodeStore } from '../../dist/domains/memory/cue/MemoryCueEpisodeStore.js';
import {
  backfillWatcherMatterAuthorRoles,
  planWatcherMatterRoleBackfill,
  WATCHER_MATTER_ROLE_BACKFILL_ID,
} from '../../dist/domains/memory/matters/backfill/backfill-watcher-matter-roles.js';
import { MatterMemoryService } from '../../dist/domains/memory/matters/MatterMemoryService.js';
import { MatterMemoryStore } from '../../dist/domains/memory/matters/MatterMemoryStore.js';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';
import { applyMigrations, CURRENT_SCHEMA_VERSION } from '../../dist/domains/memory/schema.js';

function rememberRequestId(ownerUserId, catId, threadId, clientRequestId, itemId) {
  const groupId = `remember_${createHash('sha256')
    .update(JSON.stringify([ownerUserId, catId, threadId, clientRequestId]))
    .digest('hex')
    .slice(0, 32)}`;
  return `${groupId}:${itemId}`;
}

function writeTranscript(transcriptDir, threadId, catId, sessionId, events, filename = 'events.live.jsonl') {
  const dir = join(transcriptDir, 'threads', threadId, catId, 'sessions', sessionId);
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const lines = events.map((ev, idx) =>
    JSON.stringify({
      v: 1,
      t: ev.t ?? now - 5000,
      threadId,
      catId,
      sessionId,
      invocationId: ev.invocationId,
      eventNo: idx,
      event: ev.event,
    }),
  );
  writeFileSync(join(dir, filename), `${lines.join('\n')}\n`, 'utf8');
}

function makeMessage(id, threadId, content, ownerUserId = 'owner-a') {
  return {
    id,
    threadId,
    userId: ownerUserId,
    from: { kind: 'user', userId: ownerUserId },
    catId: null,
    content,
    timestamp: 1000,
    mentions: [],
  };
}

function createV86Fixture() {
  const root = mkdtempSync(join(tmpdir(), 'matter-v86-backfill-'));
  const dbPath = join(root, 'evidence.sqlite');
  const transcriptDir = join(root, 'transcripts');
  mkdirSync(transcriptDir, { recursive: true });

  const db = new Database(dbPath);
  applyMigrations(db);

  const store = new MatterMemoryStore(db);
  const messages = new Map();
  const threads = new Map([
    ['thread-main', { id: 'thread-main', createdBy: 'owner-a' }],
    ['thread-shared', { id: 'thread-shared', createdBy: 'owner-a' }],
    ['thread-legacy', { id: 'thread-legacy', createdBy: 'owner-a' }],
  ]);

  const addSource = (id, threadId, content) => {
    const msg = makeMessage(id, threadId, content);
    messages.set(id, msg);
    return {
      threadId,
      messageId: id,
      segment: 'body',
      start: 0,
      end: content.length,
      quote: content,
    };
  };

  const service = new MatterMemoryService({
    db,
    runWrite: (op) => Promise.resolve(op()),
    messageStore: { getById: (id) => messages.get(id) ?? null },
    threadStore: {
      get: (id) => threads.get(id) ?? null,
      list: (userId) => [...threads.values()].filter((t) => t.createdBy === userId),
    },
  });

  return {
    root,
    dbPath,
    transcriptDir,
    db,
    store,
    service,
    addSource,
    cleanup() {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function planAndBackfill(deps) {
  const plan = await planWatcherMatterRoleBackfill(deps);
  return backfillWatcherMatterAuthorRoles({ ...deps, approvedRequests: plan.candidates });
}

describe('Schema V86: hard-evidence watcher matter author role backfill', () => {
  it('backfills verified watcher entries & descriptions across requestId formats and masks cat reads while preserving owner identity', async () => {
    const fx = createV86Fixture();
    try {
      const s0 = fx.addSource('msg-0', 'thread-main', 'Initial mainline note');
      const s1 = fx.addSource('msg-1', 'thread-main', 'Global dictation requirement');
      const s2 = fx.addSource('msg-2', 'thread-main', 'Voice in annotation requirement');
      const s3 = fx.addSource('msg-3', 'thread-main', 'Configurable voice shortcut');
      const s4 = fx.addSource('msg-4', 'thread-main', 'Watcher created explicit desc');
      const s5 = fx.addSource('msg-5', 'thread-main', 'Watcher created seed desc');
      const s6 = fx.addSource('msg-6', 'thread-main', 'Watcher superseded source');

      // 1. matter_target: created by ordinary opus55, then 3 pre-#7321 watcher appends (no writerRole persisted)
      const targetCreate = fx.store.write(
        'owner-a',
        'cat:opus55',
        {
          operation: 'create',
          requestId: 'ordinary-create-main',
          title: '活着的宪宪',
          description: '小导演写的事情简介',
          summary: '普通猫起始归纳',
          sources: [s0],
        },
        [s0],
        undefined,
        { kind: 'agent', catId: 'opus55' },
      );
      const targetId = targetCreate.matter.matterId;

      const r16ReqId = rememberRequestId('owner-a', 'codex62-sol', 'thread-main', 'watch-batch-r16', 'voice-annot');
      fx.store.write(
        'owner-a',
        'cat:codex62-sol',
        {
          operation: 'append',
          matterId: targetId,
          expectedRevision: 1,
          requestId: 'watcher-001226-global-dictation-entry',
          summary: '守望归纳 r5',
          sources: [s1],
        },
        [s1],
        undefined,
        { kind: 'agent', catId: 'codex62-sol' },
        undefined,
        await fx.service.read({ userId: 'owner-a', viewer: { type: 'user' } }, targetId),
      );
      fx.store.write(
        'owner-a',
        'cat:codex62-sol',
        {
          operation: 'append',
          matterId: targetId,
          expectedRevision: 2,
          requestId: r16ReqId,
          summary: '守望归纳 r16',
          sources: [s2],
        },
        [s2],
        undefined,
        { kind: 'agent', catId: 'codex62-sol' },
        undefined,
        await fx.service.read({ userId: 'owner-a', viewer: { type: 'user' } }, targetId),
      );
      fx.store.write(
        'owner-a',
        'cat:codex62-sol',
        {
          operation: 'append',
          matterId: targetId,
          expectedRevision: 3,
          requestId: 'custom-non-watcher-prefix-r17',
          summary: '守望归纳 r17',
          sources: [s3],
        },
        [s3],
        undefined,
        { kind: 'agent', catId: 'codex62-sol' },
        undefined,
        await fx.service.read({ userId: 'owner-a', viewer: { type: 'user' } }, targetId),
      );

      // 2. matter_desc_watcher: watcher create -> ordinary edit -> watcher edit (latest descChange = watcher)
      const descCreate = fx.store.write(
        'owner-a',
        'cat:codex62-sol',
        {
          operation: 'create',
          requestId: 'watcher-desc-r1',
          title: '昇腾优化目标',
          description: '守望首版说明',
          summary: '首条归纳',
          sources: [s4],
        },
        [s4],
        undefined,
        { kind: 'agent', catId: 'codex62-sol' },
      );
      const descMatterId = descCreate.matter.matterId;
      fx.store.write(
        'owner-a',
        'cat:gemini-neon',
        {
          operation: 'edit',
          matterId: descMatterId,
          expectedRevision: 1,
          requestId: 'ordinary-desc-r2',
          title: '昇腾优化目标',
          description: '普通猫中间改过',
        },
        [],
        undefined,
        { kind: 'agent', catId: 'gemini-neon' },
        undefined,
        await fx.service.read({ userId: 'owner-a', viewer: { type: 'user' } }, descMatterId),
      );
      fx.store.write(
        'owner-a',
        'cat:codex62-sol',
        {
          operation: 'edit',
          matterId: descMatterId,
          expectedRevision: 2,
          requestId: 'watcher-desc-r3',
          title: '昇腾优化目标',
          description: '守望最新说明',
        },
        [],
        undefined,
        { kind: 'agent', catId: 'codex62-sol' },
        undefined,
        await fx.service.read({ userId: 'owner-a', viewer: { type: 'user' } }, descMatterId),
      );

      // 3. matter_desc_seed: watcher create with implicit descriptionFromEntry (no explicit description)
      const seedCreate = fx.store.write(
        'owner-a',
        'cat:codex62-sol',
        {
          operation: 'create',
          requestId: 'watcher-seed-r1',
          title: '希望直接叫守望猫说话',
          summary: '守望用首条归纳当简介',
          sources: [s5],
        },
        [s5],
        undefined,
        { kind: 'agent', catId: 'codex62-sol' },
      );
      const seedMatterId = seedCreate.matter.matterId;

      // 4. matter_superseded: watcher entry A superseded by watcher entry B
      const supCreate = fx.store.write(
        'owner-a',
        'cat:codex62-sol',
        {
          operation: 'create',
          requestId: 'watcher-sup-r1',
          title: '更正历史测试',
          description: '测试简介',
          summary: '旧守望归纳',
          sources: [s6],
        },
        [s6],
        undefined,
        { kind: 'agent', catId: 'codex62-sol' },
      );
      const supMatterId = supCreate.matter.matterId;
      const oldEntryId = fx.store.entries(supMatterId)[0].entryId;
      fx.store.write(
        'owner-a',
        'cat:codex62-sol',
        {
          operation: 'correct',
          matterId: supMatterId,
          expectedRevision: 1,
          entryId: oldEntryId,
          requestId: 'watcher-sup-r2',
          summary: '新守望归纳',
          source: s6,
        },
        [s6],
        undefined,
        { kind: 'agent', catId: 'codex62-sol' },
        undefined,
        await fx.service.read({ userId: 'owner-a', viewer: { type: 'user' } }, supMatterId),
      );

      // Write verified watcher panel transcript for codex62-sol in thread-main
      writeTranscript(fx.transcriptDir, 'thread-main', 'codex62-sol', 'sess-watcher-main', [
        {
          invocationId: 'inv-w-1',
          event: {
            type: 'tool_use',
            toolName: 'mcp:cat-cafe-memory/cat_cafe_remember',
            toolInput: {
              clientRequestId: 'watch-batch-r5',
              items: [
                {
                  itemId: 'r5',
                  target: 'matter',
                  payload: { requestId: 'watcher-001226-global-dictation-entry' },
                },
              ],
            },
          },
        },
        {
          invocationId: 'inv-w-2',
          event: {
            type: 'tool_use',
            toolName: 'mcp:cat-cafe-memory/cat_cafe_remember',
            toolInput: {
              clientRequestId: 'watch-batch-r16',
              items: [{ itemId: 'voice-annot', target: 'matter', payload: {} }],
            },
          },
        },
        {
          invocationId: 'inv-w-3',
          event: {
            type: 'tool_use',
            toolName: 'mcp:cat-cafe-memory/cat_cafe_remember',
            toolInput: {
              clientRequestId: 'watch-batch-r17',
              items: [
                { itemId: 'r17', target: 'matter', payload: { requestId: 'custom-non-watcher-prefix-r17' } },
                { itemId: 'd1', target: 'matter', payload: { requestId: 'watcher-desc-r1' } },
                { itemId: 'd3', target: 'matter', payload: { requestId: 'watcher-desc-r3' } },
                { itemId: 'seed', target: 'matter', payload: { requestId: 'watcher-seed-r1' } },
                { itemId: 'sup1', target: 'matter', payload: { requestId: 'watcher-sup-r1' } },
                { itemId: 'sup2', target: 'matter', payload: { requestId: 'watcher-sup-r2' } },
              ],
            },
          },
        },
      ]);

      const sessions = new Map([
        [
          'sess-watcher-main',
          {
            id: 'sess-watcher-main',
            userId: 'owner-a',
            catId: 'codex62-sol',
            threadId: 'thread-main',
            sessionPurpose: 'watcher',
          },
        ],
      ]);
      const executions = new Map([
        ['inv-w-1', { invocationId: 'inv-w-1', executionKind: 'watcher' }],
        ['inv-w-2', { invocationId: 'inv-w-2', executionKind: 'watcher' }],
        ['inv-w-3', { invocationId: 'inv-w-3', executionKind: 'watcher' }],
      ]);

      const logs = [];
      const result = await planAndBackfill({
        db: fx.db,
        runWrite: (op) => Promise.resolve(op()),
        ownerUserId: 'owner-a',
        transcriptDataDir: fx.transcriptDir,
        sessions: { get: (id) => sessions.get(id) ?? null },
        executions: { get: (id) => executions.get(id) ?? null },
        watcherPanelLedger: {
          list: async () => [
            {
              roundId: 'wpr:src-1',
              userId: 'owner-a',
              threadId: 'thread-main',
              createdAt: 1_795_170_000_000,
              members: [
                { catId: 'codex62-sol', sessionId: 'sess-watcher-main', invocationId: 'inv-w-1' },
                { catId: 'codex62-sol', sessionId: 'sess-watcher-main', invocationId: 'inv-w-2' },
                { catId: 'codex62-sol', sessionId: 'sess-watcher-main', invocationId: 'inv-w-3' },
              ],
            },
          ],
        },
        logger: {
          info: (obj, msg) => logs.push({ level: 'info', obj, msg }),
          warn: (obj, msg) => logs.push({ level: 'warn', obj, msg }),
        },
      });

      assert.equal(result.skipped, false);
      assert.equal(result.entriesUpdated.length, 7); // 3 on target + 1 desc + 1 seed + 2 superseded/active
      assert.equal(result.descriptionsUpdated.length, 3); // descMatter + seedMatter + supMatter (NOT targetId!)

      // Check cat read vs owner read on matter_target (r5/r16/r17 acceptance shape)
      const catView = await fx.service.read(
        { userId: 'owner-a', viewer: { type: 'cat', catId: 'gemini-neon' } },
        targetId,
      );
      assert.equal(catView.matter.descriptionAuthor?.catId, 'opus55');
      assert.equal(catView.matter.descriptionAuthorRole, undefined);
      const catWatcherEntries = catView.entries.filter((e) => e.summaryAuthorRole === 'watcher');
      assert.equal(catWatcherEntries.length, 3);
      for (const e of catWatcherEntries) {
        assert.deepEqual(e.summaryAuthor, { kind: 'system', service: 'watcher-panel' });
      }
      const catOrdinaryEntries = catView.entries.filter((e) => e.summaryAuthorRole !== 'watcher');
      assert.equal(catOrdinaryEntries.length, 1);
      assert.equal(catOrdinaryEntries[0].summaryAuthor?.catId, 'opus55');

      const ownerView = await fx.service.read({ userId: 'owner-a', viewer: { type: 'user' } }, targetId);
      const ownerWatcherEntries = ownerView.entries.filter((e) => e.summaryAuthorRole === 'watcher');
      assert.equal(ownerWatcherEntries.length, 3);
      for (const e of ownerWatcherEntries) {
        assert.deepEqual(e.summaryAuthor, { kind: 'agent', catId: 'codex62-sol' });
      }

      // Check descriptions
      assert.equal(fx.store.get('owner-a', targetId).descriptionAuthorRole, undefined);
      assert.equal(fx.store.get('owner-a', descMatterId).descriptionAuthorRole, 'watcher');
      assert.equal(fx.store.get('owner-a', seedMatterId).descriptionAuthorRole, 'watcher');
      assert.equal(fx.store.get('owner-a', supMatterId).descriptionAuthorRole, 'watcher');

      // Check superseded entry + active entry both tagged
      const supEntries = fx.store.entries(supMatterId);
      assert.equal(supEntries.length, 2);
      assert.ok(supEntries.every((e) => e.summaryAuthorRole === 'watcher'));

      // Check per-row migration logs for reversibility
      const rowLogs = logs.filter((l) => l.msg === '[matter-backfill] Backfilled watcher author role');
      assert.equal(rowLogs.length, 10); // 7 entries + 3 descriptions
      assert.ok(rowLogs.every((l) => l.obj.previousRole === null && l.obj.newRole === 'watcher' && l.obj.requestId));

      // Check durable audit row & O(1) idempotent skip on second boot
      const auditRow = fx.db
        .prepare('SELECT migration_id, summary_json FROM memory_matter_author_role_backfills WHERE migration_id = ?')
        .get(WATCHER_MATTER_ROLE_BACKFILL_ID);
      assert.ok(auditRow);
      const secondRun = await backfillWatcherMatterAuthorRoles({
        db: fx.db,
        runWrite: (op) => Promise.resolve(op()),
        ownerUserId: 'owner-a',
        transcriptDataDir: fx.transcriptDir,
        sessions: {
          get: () => {
            throw new Error('should not query sessions after completion');
          },
        },
        executions: {
          get: () => {
            throw new Error('should not query executions after completion');
          },
        },
      });
      assert.equal(secondRun.skipped, true);
      assert.equal(secondRun.reason, 'already_completed');

      // Force re-run is an idempotent no-op
      const forcedRun = await backfillWatcherMatterAuthorRoles({
        db: fx.db,
        runWrite: (op) => Promise.resolve(op()),
        ownerUserId: 'owner-a',
        transcriptDataDir: fx.transcriptDir,
        sessions: { get: (id) => sessions.get(id) ?? null },
        executions: { get: (id) => executions.get(id) ?? null },
        force: true,
      });
      assert.equal(forcedRun.skipped, false);
      assert.equal(forcedRun.entriesUpdated.length, 0);
      assert.equal(forcedRun.descriptionsUpdated.length, 0);
    } finally {
      fx.cleanup();
    }
  });

  it('rejects watcher-* prefix from ordinary cats, same-cat ordinary sessions, contradictory executions, and overwritten descriptions', async () => {
    const fx = createV86Fixture();
    try {
      const s1 = fx.addSource('m1', 'thread-shared', 'Ordinary opus55 watcher-* topic');
      const s2 = fx.addSource('m2', 'thread-shared', 'Same-cat ordinary worker write');
      const s3 = fx.addSource('m3', 'thread-shared', 'Same-cat watcher write');
      const s4 = fx.addSource('m4', 'thread-shared', 'Contradicted execution write');
      const s5 = fx.addSource('m5', 'thread-shared', 'Description later edited by ordinary same cat');
      const s6 = fx.addSource('m6', 'thread-shared', 'Source corrected without summary change');
      const s7 = fx.addSource('m7', 'thread-shared', 'Source corrected WITH summary change');

      // 1. Ordinary opus55 with requestId starting with "watcher-"
      const ordWatcherPrefix = fx.store.write(
        'owner-a',
        'cat:opus55',
        {
          operation: 'create',
          requestId: 'watcher-open-issues-matter-20261119-1745',
          title: '守望猫在修的事',
          description: '普通猫写的守望话题',
          summary: '普通猫归纳',
          sources: [s1],
        },
        [s1],
        undefined,
        { kind: 'agent', catId: 'opus55' },
      );

      // 2. Same cat (codex62-sol) in same thread: ordinary worker write vs watcher write + watcher retire_entry on ordinary entry
      const s8 = fx.addSource('m8', 'thread-shared', 'Ordinary entry later retired by watcher');
      const sharedMatter = fx.store.write(
        'owner-a',
        'cat:codex62-sol',
        {
          operation: 'create',
          requestId: 'worker-write-1',
          title: '同猫双会话线程',
          description: '普通工位创建的简介',
          summary: '普通工位归纳',
          sources: [s2, s8],
        },
        [s2, s8],
        undefined,
        { kind: 'agent', catId: 'codex62-sol' },
      );
      const sharedId = sharedMatter.matter.matterId;
      const ordinaryToRetireId = fx.store.entries(sharedId).find((e) => e.source.messageId === 'm8').entryId;
      fx.store.write(
        'owner-a',
        'cat:codex62-sol',
        {
          operation: 'append',
          matterId: sharedId,
          expectedRevision: 1,
          requestId: 'watcher-write-2',
          summary: '守望会话归纳',
          sources: [s3],
        },
        [s3],
        undefined,
        { kind: 'agent', catId: 'codex62-sol' },
        undefined,
        await fx.service.read({ userId: 'owner-a', viewer: { type: 'user' } }, sharedId),
      );
      fx.store.write(
        'owner-a',
        'cat:codex62-sol',
        {
          operation: 'retire_entry',
          matterId: sharedId,
          expectedRevision: 2,
          entryId: ordinaryToRetireId,
          requestId: 'watcher-retire-ordinary-entry',
        },
        [],
        undefined,
        { kind: 'agent', catId: 'codex62-sol' },
        undefined,
        await fx.service.read({ userId: 'owner-a', viewer: { type: 'user' } }, sharedId),
      );
      fx.store.write(
        'owner-a',
        'cat:codex62-sol',
        {
          operation: 'append',
          matterId: sharedId,
          expectedRevision: 3,
          requestId: 'contradicted-write-3',
          summary: '执行记录冲突归纳',
          sources: [s4],
        },
        [s4],
        undefined,
        { kind: 'agent', catId: 'codex62-sol' },
        undefined,
        await fx.service.read({ userId: 'owner-a', viewer: { type: 'user' } }, sharedId),
      );

      // 3. Watcher creates description at r1, then ORDINARY same-cat edits description at r2
      const overwrittenDesc = fx.store.write(
        'owner-a',
        'cat:codex62-sol',
        {
          operation: 'create',
          requestId: 'watcher-desc-orig',
          title: '简介被普通猫改写',
          description: '守望原简介',
          summary: '守望原条目',
          sources: [s5],
        },
        [s5],
        undefined,
        { kind: 'agent', catId: 'codex62-sol' },
      );
      const overwrittenDescId = overwrittenDesc.matter.matterId;
      fx.store.write(
        'owner-a',
        'cat:codex62-sol',
        {
          operation: 'edit',
          matterId: overwrittenDescId,
          expectedRevision: 1,
          requestId: 'ordinary-same-cat-edit-desc',
          title: '简介被普通猫改写',
          description: '普通同猫改写后的新简介',
        },
        [],
        undefined,
        { kind: 'agent', catId: 'codex62-sol' },
        undefined,
        await fx.service.read({ userId: 'owner-a', viewer: { type: 'user' } }, overwrittenDescId),
      );

      // 4. Watcher entry corrected by ordinary cat: (a) unchanged summary -> propagates; (b) changed summary -> does NOT propagate
      const corrMatter = fx.store.write(
        'owner-a',
        'cat:codex62-sol',
        {
          operation: 'create',
          requestId: 'watcher-corr-base',
          title: '更正传播边界',
          description: '测试简介',
          summary: '守望原句',
          sources: [s6],
        },
        [s6],
        undefined,
        { kind: 'agent', catId: 'codex62-sol' },
      );
      const corrId = corrMatter.matter.matterId;
      const baseEntryId = fx.store.entries(corrId)[0].entryId;
      // Ordinary cat changes ONLY source (unchanged summary)
      fx.store.write(
        'owner-a',
        'cat:opus55',
        {
          operation: 'correct',
          matterId: corrId,
          expectedRevision: 1,
          entryId: baseEntryId,
          requestId: 'ordinary-correct-same-summary',
          summary: '守望原句',
          source: s7,
        },
        [s7],
        undefined,
        { kind: 'agent', catId: 'opus55' },
        undefined,
        await fx.service.read({ userId: 'owner-a', viewer: { type: 'user' } }, corrId),
      );
      const activeAfterSame = fx.store.entries(corrId).find((e) => e.status === 'active');
      // Ordinary cat then changes summary too
      fx.store.write(
        'owner-a',
        'cat:opus55',
        {
          operation: 'correct',
          matterId: corrId,
          expectedRevision: 2,
          entryId: activeAfterSame.entryId,
          requestId: 'ordinary-correct-new-summary',
          summary: '普通猫重写后的新归纳',
          source: s7,
        },
        [s7],
        undefined,
        { kind: 'agent', catId: 'opus55' },
        undefined,
        await fx.service.read({ userId: 'owner-a', viewer: { type: 'user' } }, corrId),
      );

      // Transcripts
      writeTranscript(fx.transcriptDir, 'thread-shared', 'opus55', 'sess-opus-ordinary', [
        {
          invocationId: 'inv-opus-ord',
          event: {
            type: 'tool_use',
            toolName: 'mcp__cat-cafe-memory__cat_cafe_remember',
            toolInput: {
              clientRequestId: 'opus-ord-1',
              items: [
                { itemId: 'x', target: 'matter', payload: { requestId: 'watcher-open-issues-matter-20261119-1745' } },
              ],
            },
          },
        },
      ]);
      writeTranscript(fx.transcriptDir, 'thread-shared', 'codex62-sol', 'sess-sol-ordinary', [
        {
          invocationId: 'inv-sol-ord',
          event: {
            type: 'tool_use',
            toolName: 'mcp:cat-cafe-memory/cat_cafe_remember',
            toolInput: {
              clientRequestId: 'sol-ord-1',
              items: [
                { itemId: 'w1', target: 'matter', payload: { requestId: 'worker-write-1' } },
                { itemId: 'ed', target: 'matter', payload: { requestId: 'ordinary-same-cat-edit-desc' } },
              ],
            },
          },
        },
      ]);
      writeTranscript(fx.transcriptDir, 'thread-shared', 'codex62-sol', 'sess-sol-watcher', [
        {
          invocationId: 'inv-sol-watch',
          event: {
            type: 'tool_use',
            toolName: 'mcp:cat-cafe-memory/cat_cafe_remember',
            toolInput: {
              clientRequestId: 'sol-watch-1',
              items: [
                { itemId: 'w2', target: 'matter', payload: { requestId: 'watcher-write-2' } },
                { itemId: 'ret1', target: 'matter', payload: { requestId: 'watcher-retire-ordinary-entry' } },
                { itemId: 'd0', target: 'matter', payload: { requestId: 'watcher-desc-orig' } },
                { itemId: 'c0', target: 'matter', payload: { requestId: 'watcher-corr-base' } },
              ],
            },
          },
        },
        {
          invocationId: 'inv-contradicted',
          event: {
            type: 'tool_use',
            toolName: 'mcp:cat-cafe-memory/cat_cafe_remember',
            toolInput: {
              clientRequestId: 'sol-watch-contradicted',
              items: [{ itemId: 'w3', target: 'matter', payload: { requestId: 'contradicted-write-3' } }],
            },
          },
        },
        // Non-write tool_result mentioning worker-write-1 must NEVER trigger backfill
        {
          invocationId: 'inv-sol-watch',
          event: {
            type: 'tool_result',
            toolName: 'mcp:cat-cafe-collab/cat_cafe_get_thread_context',
            content: '{"requestId":"worker-write-1"}',
          },
        },
      ]);

      const sessions = new Map([
        [
          'sess-opus-ordinary',
          { id: 'sess-opus-ordinary', userId: 'owner-a', catId: 'opus55', threadId: 'thread-shared' },
        ],
        [
          'sess-sol-ordinary',
          { id: 'sess-sol-ordinary', userId: 'owner-a', catId: 'codex62-sol', threadId: 'thread-shared' },
        ],
        [
          'sess-sol-watcher',
          {
            id: 'sess-sol-watcher',
            userId: 'owner-a',
            catId: 'codex62-sol',
            threadId: 'thread-shared',
            sessionPurpose: 'watcher',
          },
        ],
      ]);
      const executions = new Map([
        ['inv-opus-ord', { invocationId: 'inv-opus-ord', executionKind: 'ordinary' }],
        ['inv-sol-ord', { invocationId: 'inv-sol-ord', executionKind: 'ordinary' }],
        ['inv-sol-watch', { invocationId: 'inv-sol-watch', executionKind: 'watcher' }],
        ['inv-contradicted', { invocationId: 'inv-contradicted', executionKind: 'ordinary' }],
      ]);

      await planAndBackfill({
        db: fx.db,
        runWrite: (op) => Promise.resolve(op()),
        ownerUserId: 'owner-a',
        transcriptDataDir: fx.transcriptDir,
        sessions: { get: (id) => sessions.get(id) ?? null },
        executions: { get: (id) => executions.get(id) ?? null },
      });

      // 1. Ordinary opus55 watcher-* prefix untouched
      assert.equal(fx.store.get('owner-a', ordWatcherPrefix.matter.matterId).descriptionAuthorRole, undefined);
      assert.equal(fx.store.entries(ordWatcherPrefix.matter.matterId)[0].summaryAuthorRole, undefined);

      // 2. Shared thread: only watcher-write-2 marked; worker-write-1, watcher-retired ordinary entry & contradicted-write-3 untouched
      assert.equal(fx.store.get('owner-a', sharedId).descriptionAuthorRole, undefined);
      const sharedEntries = fx.store.entries(sharedId);
      assert.equal(sharedEntries.find((e) => e.source.messageId === 'm2').summaryAuthorRole, undefined);
      assert.equal(sharedEntries.find((e) => e.entryId === ordinaryToRetireId).summaryAuthorRole, undefined);
      assert.equal(sharedEntries.find((e) => e.summary === '守望会话归纳').summaryAuthorRole, 'watcher');
      assert.equal(sharedEntries.find((e) => e.summary === '执行记录冲突归纳').summaryAuthorRole, undefined);

      // 3. Overwritten description stays NULL even though same catId; original entry is watcher
      assert.equal(fx.store.get('owner-a', overwrittenDescId).descriptionAuthorRole, undefined);
      assert.equal(fx.store.entries(overwrittenDescId)[0].summaryAuthorRole, 'watcher');

      // 4. Correct propagation: base + unchanged-summary successor = watcher; changed-summary successor = undefined
      const corrEntries = fx.store.entries(corrId);
      assert.equal(corrEntries.find((e) => e.entryId === baseEntryId).summaryAuthorRole, 'watcher');
      assert.equal(corrEntries.find((e) => e.entryId === activeAfterSame.entryId).summaryAuthorRole, 'watcher');
      assert.equal(corrEntries.find((e) => e.status === 'active').summaryAuthorRole, undefined);
    } finally {
      fx.cleanup();
    }
  });

  it('supports legacy single-watcher sessions without panel ledger and Claude SDK tool_use-only SHA-256 requestIds', async () => {
    const fx = createV86Fixture();
    try {
      const s = fx.addSource('m-leg', 'thread-legacy', 'Legacy watcher note');
      const reqId = rememberRequestId('owner-a', 'codex-astra', 'thread-legacy', 'legacy-client-req', 'ep03-title');
      const created = fx.store.write(
        'owner-a',
        'cat:codex-astra',
        {
          operation: 'create',
          requestId: reqId,
          title: 'RSI Ep.03 标题',
          description: '单守望猫创建的简介',
          summary: '单守望猫归纳',
          sources: [s],
        },
        [s],
        undefined,
        { kind: 'agent', catId: 'codex-astra' },
      );

      // Only tool_use logged (Claude SDK style, no tool_result), sealed events.jsonl
      writeTranscript(
        fx.transcriptDir,
        'thread-legacy',
        'codex-astra',
        'sess-legacy-single-watcher',
        [
          {
            invocationId: 'inv-legacy-w',
            event: {
              type: 'tool_use',
              toolName: 'mcp__cat-cafe-memory__cat_cafe_remember',
              toolInput: {
                clientRequestId: 'legacy-client-req',
                items: [{ itemId: 'ep03-title', target: 'matter', payload: {} }],
              },
            },
          },
        ],
        'events.jsonl',
      );

      const result = await planAndBackfill({
        db: fx.db,
        runWrite: (op) => Promise.resolve(op()),
        ownerUserId: 'owner-a',
        transcriptDataDir: fx.transcriptDir,
        sessions: {
          get: (id) =>
            id === 'sess-legacy-single-watcher'
              ? {
                  id,
                  userId: 'owner-a',
                  catId: 'codex-astra',
                  threadId: 'thread-legacy',
                  sessionPurpose: 'watcher',
                }
              : null,
        },
        executions: {
          get: (id) => (id === 'inv-legacy-w' ? { invocationId: id, executionKind: 'watcher' } : null),
        },
        // No watcherPanelLedger passed — legacy single-watcher path
      });

      assert.equal(result.entriesUpdated.length, 1);
      assert.equal(result.descriptionsUpdated.length, 1);
      assert.equal(fx.store.get('owner-a', created.matter.matterId).descriptionAuthorRole, 'watcher');
      assert.equal(fx.store.entries(created.matter.matterId)[0].summaryAuthorRole, 'watcher');
    } finally {
      fx.cleanup();
    }
  });

  it('guards against watcher retry of ordinary write, source-only correction, deduped repoint, post-backfill dedup, missing transcripts, explicit requestId, and force audit preservation', async () => {
    const fx = createV86Fixture();
    try {
      const catId = 'codex62-sol';
      const ordinary = { userId: 'owner-a', viewer: { type: 'cat', catId } };
      const watcher = { ...ordinary, sourceRole: 'watcher' };
      const threadId = 'thread-main';
      const wSess = 'p1-watcher-sess';
      const wInv = 'p1-watcher-inv';
      const oSess = 'p1-worker-sess';
      const oInv = 'p1-worker-inv';

      const sessions = {
        get: (id) =>
          id === wSess
            ? { id, userId: 'owner-a', catId, threadId, sessionPurpose: 'watcher' }
            : id === oSess
              ? { id, userId: 'owner-a', catId, threadId, sessionPurpose: 'work' }
              : null,
      };
      const executions = {
        get: (id) =>
          id === wInv
            ? { invocationId: id, executionKind: 'watcher', catId, threadId }
            : id === oInv
              ? { invocationId: id, executionKind: 'ordinary', catId, threadId }
              : null,
      };

      // Case 1: Missing transcript `threads/` directory with pending candidate must NOT set completion fence
      const sLate = fx.addSource('late-src', threadId, 'Pending history');
      const lateInput = {
        operation: 'create',
        requestId: 'late-watcher-create',
        title: 'Delayed history',
        summary: 'Exact late summary',
        sources: [sLate],
      };
      const lateCreated = await fx.service.write(ordinary, lateInput);
      const lateSnap = fx.store.writeSnapshot('owner-a', lateCreated.matter.matterId, lateCreated.writeRef);

      const missingRun = await backfillWatcherMatterAuthorRoles({
        db: fx.db,
        runWrite: (op) => Promise.resolve(op()),
        ownerUserId: 'owner-a',
        transcriptDataDir: fx.transcriptDir,
        sessions,
        executions,
      });
      assert.equal(missingRun.skipped, false);
      assert.equal(missingRun.incomplete, true);
      assert.equal(missingRun.entriesUpdated.length, 0);

      // Case 2: Watcher retry of ordinary same-cat write (after recordedAt) + explicit payload.requestId suppresses default key
      const sRetry = fx.addSource('retry-src', threadId, 'Shared retry source');
      const retryInput = {
        operation: 'create',
        requestId: 'shared-retry-req',
        title: 'Retry isolation',
        summary: 'Ordinary summary',
        sources: [sRetry],
      };
      const retryCreated = await fx.service.write(ordinary, retryInput);
      const retrySnap = fx.store.writeSnapshot('owner-a', retryCreated.matter.matterId, retryCreated.writeRef);
      await fx.service.write(watcher, retryInput);

      // Ordinary write whose requestId happens to equal the default remember hash of a watcher call with explicit payload.requestId
      const sDefault = fx.addSource('default-key-src', threadId, 'Default key collision');
      const defaultKey = rememberRequestId('owner-a', catId, threadId, 'explicit-group', 'explicit-item');
      const defaultCreated = await fx.service.write(ordinary, {
        operation: 'create',
        requestId: defaultKey,
        title: 'Ordinary default-key collision',
        summary: 'Ordinary default-key summary',
        sources: [sDefault],
      });
      const defaultSnap = fx.store.writeSnapshot('owner-a', defaultCreated.matter.matterId, defaultCreated.writeRef);

      // Case 3: Source-only watcher correction keeps ordinary summary and seed description ordinary
      const sCorrA = fx.addSource('corr-a', threadId, 'Original ordinary source');
      const sCorrB = fx.addSource('corr-b', threadId, 'Better source');
      const corrCreated = await fx.service.write(ordinary, {
        operation: 'create',
        requestId: 'ordinary-orig-corr',
        title: 'Source-only correction',
        summary: 'Ordinary authored summary',
        sources: [sCorrA],
      });
      const corrMatterId = corrCreated.matter.matterId;
      const corrEntryId = fx.store.entries(corrMatterId)[0].entryId;
      const sourceOnlyCorrection = {
        operation: 'correct',
        requestId: 'watcher-source-only-corr',
        matterId: corrMatterId,
        expectedRevision: 1,
        entryId: corrEntryId,
        source: sCorrB,
      };
      const corrApplied = await fx.service.write(watcher, sourceOnlyCorrection);
      const corrSnap = fx.store.writeSnapshot('owner-a', corrMatterId, corrApplied.writeRef);

      // Case 4: Correction repointing onto a pre-existing ordinary duplicate must NOT contaminate the pre-existing entry
      const sDupA = fx.addSource('dup-a', threadId, 'Historical watcher source');
      const sDupB = fx.addSource('dup-b', threadId, 'Separate ordinary source');
      const dupCreation = {
        operation: 'create',
        requestId: 'old-watcher-orig-dup',
        title: 'Dedup repoint',
        summary: 'Shared duplicate summary',
        sources: [sDupA],
      };
      const dupCreated = await fx.service.write(ordinary, dupCreation);
      const dupMatterId = dupCreated.matter.matterId;
      const dupOrig = fx.store.entries(dupMatterId)[0];
      const dupSnap = fx.store.writeSnapshot('owner-a', dupMatterId, dupCreated.writeRef);
      await fx.service.write(ordinary, {
        operation: 'append',
        requestId: 'old-ordinary-copy-dup',
        matterId: dupMatterId,
        expectedRevision: 1,
        summary: dupCreation.summary,
        sources: [sDupB],
      });
      const preExisting = fx.store.entries(dupMatterId).find((e) => e.entryId !== dupOrig.entryId);
      await fx.service.write(ordinary, {
        operation: 'correct',
        requestId: 'old-repoint-dup',
        matterId: dupMatterId,
        expectedRevision: 2,
        entryId: dupOrig.entryId,
        source: sDupB,
      });

      // Write transcripts for worker + watcher
      writeTranscript(fx.transcriptDir, threadId, catId, oSess, [
        {
          invocationId: oInv,
          t: retrySnap.recordedAt - 10,
          event: {
            type: 'tool_use',
            toolName: 'mcp:cat-cafe-memory/cat_cafe_remember',
            toolInput: {
              clientRequestId: 'worker-group',
              items: [{ itemId: 'matter', target: 'matter', payload: retryInput }],
            },
          },
        },
      ]);
      writeTranscript(fx.transcriptDir, threadId, catId, wSess, [
        {
          invocationId: wInv,
          t: lateSnap.recordedAt,
          event: {
            type: 'tool_use',
            toolName: 'mcp:cat-cafe-memory/cat_cafe_remember',
            toolInput: {
              clientRequestId: 'watcher-late',
              items: [{ itemId: 'matter', target: 'matter', payload: lateInput }],
            },
          },
        },
        {
          invocationId: wInv,
          t: retrySnap.recordedAt + 10_000,
          event: {
            type: 'tool_use',
            toolName: 'mcp:cat-cafe-memory/cat_cafe_remember',
            toolInput: {
              clientRequestId: 'watcher-retry',
              items: [{ itemId: 'matter', target: 'matter', payload: retryInput }],
            },
          },
        },
        {
          invocationId: wInv,
          t: defaultSnap.recordedAt,
          event: {
            type: 'tool_use',
            toolName: 'mcp:cat-cafe-memory/cat_cafe_remember',
            toolInput: {
              clientRequestId: 'explicit-group',
              items: [{ itemId: 'explicit-item', target: 'matter', payload: { requestId: 'unrelated-explicit-id' } }],
            },
          },
        },
        {
          invocationId: wInv,
          t: corrSnap.recordedAt,
          event: {
            type: 'tool_use',
            toolName: 'mcp:cat-cafe-memory/cat_cafe_remember',
            toolInput: {
              clientRequestId: 'watcher-corr',
              items: [{ itemId: 'matter', target: 'matter', payload: sourceOnlyCorrection }],
            },
          },
        },
        {
          invocationId: wInv,
          t: dupSnap.recordedAt,
          event: {
            type: 'tool_use',
            toolName: 'mcp:cat-cafe-memory/cat_cafe_remember',
            toolInput: {
              clientRequestId: 'watcher-dup',
              items: [{ itemId: 'matter', target: 'matter', payload: dupCreation }],
            },
          },
        },
      ]);

      // Now run again — must NOT be skipped after previous unavailable run
      const second = await planAndBackfill({
        db: fx.db,
        runWrite: (op) => Promise.resolve(op()),
        ownerUserId: 'owner-a',
        transcriptDataDir: fx.transcriptDir,
        sessions,
        executions,
      });
      assert.equal(second.skipped, false);
      assert.equal(second.incomplete, undefined);

      // Verify Case 1 (late watcher write backfilled + Case 5: post-backfill canonical dedup!)
      assert.equal(fx.store.entries(lateCreated.matter.matterId)[0].summaryAuthorRole, 'watcher');
      await fx.service.write(watcher, {
        operation: 'append',
        requestId: 'after-backfill-dedup',
        matterId: lateCreated.matter.matterId,
        expectedRevision: 1,
        summary: lateInput.summary,
        sources: [sLate],
      });
      assert.equal(
        fx.store.entries(lateCreated.matter.matterId).filter((e) => e.status === 'active').length,
        1,
        'active watcher entry deduplicates against canonical watcher write after backfill',
      );

      // Verify Case 2 (watcher retry + explicit requestId suppressing default key stay ordinary)
      assert.equal(fx.store.get('owner-a', retryCreated.matter.matterId).descriptionAuthorRole, undefined);
      assert.equal(fx.store.entries(retryCreated.matter.matterId)[0].summaryAuthorRole, undefined);
      assert.equal(fx.store.get('owner-a', defaultCreated.matter.matterId).descriptionAuthorRole, undefined);
      assert.equal(fx.store.entries(defaultCreated.matter.matterId)[0].summaryAuthorRole, undefined);

      // Verify Case 3 (source-only watcher correction keeps ordinary summary & description ordinary)
      assert.equal(fx.store.get('owner-a', corrMatterId).descriptionAuthorRole, undefined);
      assert.equal(fx.store.entries(corrMatterId).find((e) => e.status === 'active').summaryAuthorRole, undefined);

      // Verify Case 4 (original watcher entry marked, pre-existing ordinary duplicate stays ordinary)
      assert.equal(
        fx.store.entries(dupMatterId).find((e) => e.entryId === dupOrig.entryId).summaryAuthorRole,
        'watcher',
      );
      assert.equal(
        fx.store.entries(dupMatterId).find((e) => e.entryId === preExisting.entryId).summaryAuthorRole,
        undefined,
      );

      // Verify Case 6 (force rescan preserves original rollback audit ledger)
      const readAudit = () =>
        JSON.parse(
          fx.db
            .prepare('SELECT summary_json FROM memory_matter_author_role_backfills WHERE migration_id = ?')
            .get(WATCHER_MATTER_ROLE_BACKFILL_ID).summary_json,
        );
      const beforeForceCount = readAudit().entriesUpdated.length;
      assert.equal(beforeForceCount, 2); // late + dupOrig
      await backfillWatcherMatterAuthorRoles({
        db: fx.db,
        runWrite: (op) => Promise.resolve(op()),
        ownerUserId: 'owner-a',
        transcriptDataDir: fx.transcriptDir,
        sessions,
        executions,
        force: true,
      });
      assert.equal(readAudit().entriesUpdated.length, beforeForceCount);
    } finally {
      fx.cleanup();
    }
  });

  it('guards against overlapping retry tool_result, active canonical source_key collisions, missing known watcher sessions, pre-backfill readReceipt continuity, and ordinary rewriting correct dedup on description_entry_id', async () => {
    const fx = createV86Fixture();
    try {
      const catId = 'codex62-sol';
      const ordinary = { userId: 'owner-a', viewer: { type: 'cat', catId } };
      const watcher = { ...ordinary, sourceRole: 'watcher' };
      const threadId = 'thread-main';
      const wSessA = 'r2-watcher-sess-a';
      const wInvA = 'r2-watcher-inv-a';
      const wSessMissing = 'r2-watcher-sess-missing';
      const wInvMissing = 'r2-watcher-inv-missing';

      // 1. Overlapping watcher retry tool_use (+5ms) + tool_result (+8ms) must NEVER establish ownership
      const sOverlap = fx.addSource('r2-overlap', threadId, 'Original overlapping source');
      const overlapInput = {
        operation: 'create',
        requestId: 'r2-ordinary-overlapping-req',
        title: 'Overlap isolation',
        summary: 'Ordinary overlap summary',
        sources: [sOverlap],
      };
      const overlapWritten = await fx.service.write(ordinary, overlapInput);
      const overlapId = overlapWritten.matter.matterId;
      const overlapSnap = fx.store.writeSnapshot('owner-a', overlapId, overlapWritten.writeRef);
      const overlapRetry = await fx.service.write(watcher, overlapInput);
      assert.deepEqual(overlapRetry, overlapWritten);

      // 2. Pre-existing canonical watcher entry + old pre-migration watcher entry must NOT absorb future ordinary writes
      const sColl = fx.addSource('r2-coll', threadId, 'Same source on both sides of release');
      const collInput = {
        operation: 'create',
        requestId: 'r2-old-before-canonical',
        title: 'Canonical collision',
        summary: 'Exact shared summary',
        sources: [sColl],
      };
      const collCreated = await fx.service.write(ordinary, collInput);
      const collId = collCreated.matter.matterId;
      const collSnap = fx.store.writeSnapshot('owner-a', collId, collCreated.writeRef);
      await fx.service.write(watcher, {
        operation: 'append',
        requestId: 'r2-already-native-watcher',
        matterId: collId,
        expectedRevision: 1,
        summary: collInput.summary,
        sources: [sColl],
      });

      // 3. Pre-backfill readReceipt stays 'current' after role-only backfill, while real source edits still return 'changed'
      const sRead = fx.addSource('r2-read', threadId, 'Unchanged guarded read source');
      const readInput = {
        operation: 'create',
        requestId: 'r2-guarded-read-req',
        title: 'Guarded read receipt',
        summary: 'Watcher summary read before backfill',
        sources: [sRead],
      };
      const readCreated = await fx.service.write(ordinary, readInput);
      const readId = readCreated.matter.matterId;
      const readSnap = fx.store.writeSnapshot('owner-a', readId, readCreated.writeRef);
      const readScope = { ownerUserId: 'owner-a', threadId, invocationId: 'r2-pre-backfill-reader' };
      await fx.service.readForInvocation(readScope, 'codex61-sol', readId);
      const readDetails = new MemoryCueEpisodeStore(fx.db).listByInvocation(
        'owner-a',
        threadId,
        readScope.invocationId,
      )[0].readDetails;
      assert.equal(
        (await fx.service.readReceipt('owner-a', 'codex61-sol', readDetails, false, { audience: 'owner' })).status,
        'current',
      );

      // 4. Known ledger watcher session missing under an otherwise populated threads/ root
      const sPartial = fx.addSource('r2-partial', threadId, 'Deferred known session source');
      const partialInput = {
        operation: 'create',
        requestId: 'r2-partial-known-session',
        title: 'Partial history',
        summary: 'Deferred watcher summary',
        sources: [sPartial],
      };
      const partialCreated = await fx.service.write(ordinary, partialInput);
      const partialId = partialCreated.matter.matterId;
      const partialSnap = fx.store.writeSnapshot('owner-a', partialId, partialCreated.writeRef);

      // 5. Ordinary rewriting `correct` deduping onto an existing watcher entry must NOT tag matter.descriptionAuthorRole
      const sDescA = fx.addSource('r2-desc-a', threadId, 'Seed description source');
      const sDescB = fx.addSource('r2-desc-b', threadId, 'Existing watcher entry source');
      const descCreated = await fx.service.write(ordinary, {
        operation: 'create',
        requestId: 'r2-desc-ordinary-create',
        title: 'Description rewrite dedup',
        summary: 'Original ordinary description',
        sources: [sDescA],
      });
      const descId = descCreated.matter.matterId;
      const seedEntryId = fx.store.entries(descId)[0].entryId;
      const watcherAppend = await fx.service.write(ordinary, {
        operation: 'append',
        requestId: 'r2-desc-watcher-append',
        matterId: descId,
        expectedRevision: 1,
        summary: 'Rewritten summary matching watcher entry',
        sources: [sDescB],
      });
      const watcherAppendSnap = fx.store.writeSnapshot('owner-a', descId, watcherAppend.writeRef);
      const watcherEntryId = fx.store.entries(descId).find((e) => e.entryId !== seedEntryId).entryId;
      await fx.service.write(ordinary, {
        operation: 'correct',
        requestId: 'r2-desc-ordinary-rewrite-dedup',
        matterId: descId,
        expectedRevision: 2,
        entryId: seedEntryId,
        summary: 'Rewritten summary matching watcher entry',
        source: sDescB,
      });
      assert.equal(fx.store.get('owner-a', descId).descriptionEntryId, watcherEntryId);

      // Write session A transcript (session Missing is intentionally absent on pass 1!)
      const toolName = 'mcp:cat-cafe-memory/cat_cafe_remember';
      writeTranscript(fx.transcriptDir, threadId, catId, wSessA, [
        {
          invocationId: wInvA,
          t: overlapSnap.recordedAt + 5,
          event: {
            type: 'tool_use',
            toolName,
            toolInput: {
              clientRequestId: 'r2-later-retry',
              items: [{ target: 'matter', itemId: 'same', payload: overlapInput }],
            },
          },
        },
        {
          invocationId: wInvA,
          t: overlapSnap.recordedAt + 8,
          event: {
            type: 'tool_result',
            toolName,
            content: JSON.stringify({ results: [{ target: 'matter', itemId: 'same', result: overlapRetry }] }),
          },
        },
        {
          invocationId: wInvA,
          t: collSnap.recordedAt,
          event: {
            type: 'tool_use',
            toolName,
            toolInput: {
              clientRequestId: 'r2-coll-group',
              items: [{ target: 'matter', itemId: 'coll', payload: collInput }],
            },
          },
        },
        {
          invocationId: wInvA,
          t: readSnap.recordedAt,
          event: {
            type: 'tool_use',
            toolName,
            toolInput: {
              clientRequestId: 'r2-read-group',
              items: [{ target: 'matter', itemId: 'read', payload: readInput }],
            },
          },
        },
        {
          invocationId: wInvA,
          t: watcherAppendSnap.recordedAt,
          event: {
            type: 'tool_use',
            toolName,
            toolInput: {
              clientRequestId: 'r2-desc-group',
              items: [
                {
                  target: 'matter',
                  itemId: 'desc-w',
                  payload: { requestId: 'r2-desc-watcher-append' },
                },
              ],
            },
          },
        },
      ]);

      const watcherPanelLedger = {
        list: () => [
          {
            roundId: 'r2-known-round',
            userId: 'owner-a',
            threadId,
            createdAt: partialSnap.recordedAt,
            members: [
              { catId, sessionId: wSessA, invocationId: wInvA },
              { catId, sessionId: wSessMissing, invocationId: wInvMissing },
            ],
          },
        ],
      };
      const sessions = {
        get: (id) =>
          id === wSessA || id === wSessMissing
            ? { id, userId: 'owner-a', catId, threadId, sessionPurpose: 'watcher' }
            : null,
      };
      const executions = {
        get: (id) =>
          id === wInvA
            ? {
                invocationId: id,
                executionKind: 'watcher',
                catId,
                threadId,
                startedAt: overlapSnap.recordedAt - 100,
                endedAt: Math.max(overlapSnap.recordedAt, watcherAppendSnap.recordedAt) + 100,
              }
            : id === wInvMissing
              ? { invocationId: id, executionKind: 'watcher', catId, threadId }
              : null,
      };

      // Pass 1: wSessMissing is absent -> partial commit + rollback audit preserved + NO completion fence
      const first = await planAndBackfill({
        db: fx.db,
        runWrite: (op) => Promise.resolve(op()),
        ownerUserId: 'owner-a',
        transcriptDataDir: fx.transcriptDir,
        sessions,
        executions,
        watcherPanelLedger,
      });
      assert.equal(first.skipped, false);
      assert.equal(first.incomplete, true);
      assert.equal(first.reason, 'missing_known_watcher_sessions');
      assert.equal(first.entriesUpdated.length, 3); // coll + read + desc-watcher-append

      // Overlapping retry remained ordinary
      assert.equal(fx.store.entries(overlapId)[0].summaryAuthorRole, undefined);

      // Active canonical watcher collision released ordinary slot so a new ordinary write succeeds
      assert.equal(
        fx.store.entries(collId).every((e) => e.summaryAuthorRole === 'watcher'),
        true,
      );
      await fx.service.write(ordinary, {
        operation: 'append',
        requestId: 'r2-ordinary-after-rekey',
        matterId: collId,
        expectedRevision: 2,
        summary: collInput.summary,
        sources: [sColl],
      });
      assert.equal(fx.store.entries(collId).filter((e) => e.status === 'active' && !e.summaryAuthorRole).length, 1);

      // Guarded readReceipt remains 'current' for owner & cat after role-only backfill, with fresh watcher role
      const ownerReceipt = await fx.service.readReceipt('owner-a', 'codex61-sol', readDetails, false, {
        audience: 'owner',
      });
      assert.equal(ownerReceipt.status, 'current');
      assert.equal(ownerReceipt.page.entries[0].summaryAuthorRole, 'watcher');
      const catReceipt = await fx.service.readReceipt('owner-a', 'codex61-sol', readDetails, false, {
        audience: 'cat',
      });
      assert.equal(catReceipt.status, 'current');
      // Tampered entryRevision still returns 'changed'
      const tampered = {
        ...readDetails,
        entries: readDetails.entries.map((entry) => ({ ...entry, entryRevision: 'tampered-digest' })),
      };
      assert.equal(
        (await fx.service.readReceipt('owner-a', 'codex61-sol', tampered, false, { audience: 'owner' })).status,
        'changed',
      );

      // Ordinary rewriting `correct` deduped onto watcher entry kept matter.descriptionAuthorRole ordinary
      assert.equal(fx.store.entries(descId).find((e) => e.entryId === watcherEntryId).summaryAuthorRole, 'watcher');
      assert.equal(fx.store.get('owner-a', descId).descriptionAuthorRole, undefined);

      // Now materialize the missing known watcher session and re-run WITHOUT force
      writeTranscript(fx.transcriptDir, threadId, catId, wSessMissing, [
        {
          invocationId: wInvMissing,
          t: partialSnap.recordedAt,
          event: {
            type: 'tool_use',
            toolName,
            toolInput: {
              clientRequestId: 'r2-partial-group',
              items: [{ target: 'matter', itemId: 'partial', payload: partialInput }],
            },
          },
        },
      ]);
      const second = await planAndBackfill({
        db: fx.db,
        runWrite: (op) => Promise.resolve(op()),
        ownerUserId: 'owner-a',
        transcriptDataDir: fx.transcriptDir,
        sessions,
        executions,
        watcherPanelLedger,
      });
      assert.equal(second.skipped, false);
      assert.equal(second.incomplete, undefined);
      assert.equal(fx.store.entries(partialId)[0].summaryAuthorRole, 'watcher');

      // Audit ledger merged pass 1 (3 entries) + pass 2 (1 entry) = 4 entries and is now completed
      const mergedAudit = JSON.parse(
        fx.db
          .prepare('SELECT summary_json FROM memory_matter_author_role_backfills WHERE migration_id = ?')
          .get(WATCHER_MATTER_ROLE_BACKFILL_ID).summary_json,
      );
      assert.equal(mergedAudit.status, 'completed');
      assert.equal(mergedAudit.entriesUpdated.length, 4);

      // Third run skips in O(1)
      const third = await backfillWatcherMatterAuthorRoles({
        db: fx.db,
        runWrite: (op) => Promise.resolve(op()),
        ownerUserId: 'owner-a',
        transcriptDataDir: fx.transcriptDir,
        sessions: {
          get: () => {
            throw new Error('should skip after completion');
          },
        },
        executions: {
          get: () => {
            throw new Error('should skip after completion');
          },
        },
        watcherPanelLedger,
      });
      assert.equal(third.skipped, true);
      assert.equal(third.reason, 'already_completed');
    } finally {
      fx.cleanup();
    }
  });

  it('guards against same-ms rejected watcher attempts (409), holds back claims on ordinary transcript EACCES until recovered, and promotes active watcher-backfill rows on retire_entry', async () => {
    const fx = createV86Fixture();
    try {
      const catId = 'codex62-sol';
      const ordinary = { userId: 'owner-a', viewer: { type: 'cat', catId } };
      const watcher = { ...ordinary, sourceRole: 'watcher' };
      const threadId = 'thread-main';
      const ordinaryThreadId = 'thread-shared';
      const wSess = 'r3-watcher-sess';
      const wInv = 'r3-watcher-inv';
      const oSess = 'r3-worker-sess';
      const oInv = 'r3-worker-inv';
      const toolName = 'mcp:cat-cafe-memory/cat_cafe_remember';

      const sessions = {
        get: (id) =>
          id === wSess
            ? { id, userId: 'owner-a', catId, threadId, sessionPurpose: 'watcher' }
            : id === oSess
              ? { id, userId: 'owner-a', catId, threadId: ordinaryThreadId, sessionPurpose: 'work' }
              : null,
      };
      const executions = {
        get: (id) =>
          id === wInv
            ? { invocationId: id, executionKind: 'watcher', catId, threadId }
            : id === oInv
              ? { invocationId: id, executionKind: 'ordinary', catId, threadId: ordinaryThreadId }
              : null,
      };

      // Case 1: Same-millisecond conflicting watcher attempt (409 request_conflict + different summary)
      const sConflict = fx.addSource('r3-conflict-src', threadId, 'Original selected source');
      const ordConflictReq = {
        operation: 'create',
        requestId: 'r3-ordinary-conflicting-id',
        title: 'Conflict isolation',
        summary: 'Ordinary accepted summary',
        sources: [sConflict],
      };
      const conflictWritten = await fx.service.write(ordinary, ordConflictReq);
      const conflictId = conflictWritten.matter.matterId;
      const conflictTime = fx.store.writeSnapshot('owner-a', conflictId, conflictWritten.writeRef).recordedAt;
      const failedWatcherReq = { ...ordConflictReq, summary: 'Different rejected watcher summary' };
      await assert.rejects(fx.service.write(watcher, failedWatcherReq), /request_conflict/);

      // Case 2: Cross-thread ordinary write + watcher retry, while ordinary sessions/ directory hits EACCES
      const sEacces = fx.addSource('r3-eacces-src', ordinaryThreadId, 'Cross-thread source');
      const eaccesReq = {
        operation: 'create',
        requestId: 'r3-cross-thread-overlap',
        title: 'EACCES holdback',
        summary: 'Ordinary cross-thread summary',
        sources: [sEacces],
      };
      const eaccesCreated = await fx.service.write(ordinary, eaccesReq);
      const eaccesId = eaccesCreated.matter.matterId;
      const eaccesTime = fx.store.writeSnapshot('owner-a', eaccesId, eaccesCreated.writeRef).recordedAt;
      const eaccesRetry = await fx.service.write(watcher, eaccesReq);
      assert.deepEqual(eaccesRetry, eaccesCreated);

      // Case 3: Collided active watcher row promoted back to canonical watcher key when canonical holder retires
      const sPromote = fx.addSource('r3-promote-src', threadId, 'Identical source surviving release');
      const promoteReq = {
        operation: 'create',
        requestId: 'r3-legacy-before-native',
        title: 'Promote after retire',
        summary: 'Shared watcher summary',
        sources: [sPromote],
      };
      const promoteWritten = await fx.service.write(ordinary, promoteReq);
      const promoteId = promoteWritten.matter.matterId;
      const oldEntry = fx.store.entries(promoteId)[0];
      const promoteTime = fx.store.writeSnapshot('owner-a', promoteId, promoteWritten.writeRef).recordedAt;
      await fx.service.write(watcher, {
        operation: 'append',
        requestId: 'r3-native-canonical-key',
        matterId: promoteId,
        expectedRevision: 1,
        summary: promoteReq.summary,
        sources: [sPromote],
      });
      const canonicalEntry = fx.store.entries(promoteId).find((e) => e.entryId !== oldEntry.entryId);

      // Write watcher transcript containing all 3 attempts
      writeTranscript(fx.transcriptDir, threadId, catId, wSess, [
        {
          invocationId: wInv,
          t: conflictTime,
          event: {
            type: 'tool_use',
            toolUseId: 'tu-conflict',
            toolName,
            toolInput: {
              clientRequestId: 'r3-conflict-group',
              items: [{ target: 'matter', itemId: 'one', payload: failedWatcherReq }],
            },
          },
        },
        {
          invocationId: wInv,
          t: conflictTime + 20,
          event: {
            type: 'tool_result',
            toolUseId: 'tu-conflict',
            toolName,
            toolResultStatus: 'ok',
            content: `mcp:cat-cafe-memory/cat_cafe_remember (completed)\n${JSON.stringify({
              results: [{ target: 'matter', itemId: 'one', statusCode: 409, result: { error: 'request_conflict' } }],
            })}`,
          },
        },
        {
          invocationId: wInv,
          t: eaccesTime - 5,
          event: {
            type: 'tool_use',
            toolUseId: 'tu-eacces',
            toolName,
            toolInput: {
              clientRequestId: 'r3-eacces-group',
              items: [{ target: 'matter', itemId: 'two', payload: eaccesReq }],
            },
          },
        },
        {
          invocationId: wInv,
          t: eaccesTime + 15,
          event: {
            type: 'tool_result',
            toolUseId: 'tu-eacces',
            toolName,
            content: JSON.stringify({
              results: [{ target: 'matter', itemId: 'two', statusCode: 201, result: eaccesRetry }],
            }),
          },
        },
        {
          invocationId: wInv,
          t: promoteTime,
          event: {
            type: 'tool_use',
            toolUseId: 'tu-promote',
            toolName,
            toolInput: {
              clientRequestId: 'r3-promote-group',
              items: [{ target: 'matter', itemId: 'three', payload: promoteReq }],
            },
          },
        },
      ]);

      // Pass 1: Ordinary thread sessions directory is unreadable (EACCES) -> MUST hold back cat's claims!
      const unavailableDir = join(fx.transcriptDir, 'threads', ordinaryThreadId, catId, 'sessions');
      mkdirSync(unavailableDir, { recursive: true });
      chmodSync(unavailableDir, 0);
      let first;
      try {
        first = await planAndBackfill({
          db: fx.db,
          runWrite: (op) => Promise.resolve(op()),
          ownerUserId: 'owner-a',
          transcriptDataDir: fx.transcriptDir,
          sessions,
          executions,
        });
      } finally {
        chmodSync(unavailableDir, 0o700);
      }
      assert.equal(first.incomplete, true);
      assert.equal(first.reason, 'transcript_read_error');
      assert.equal(fx.store.entries(eaccesId)[0].summaryAuthorRole, undefined);
      assert.equal(fx.store.entries(conflictId)[0].summaryAuthorRole, undefined);

      // Pass 2: Restore readability and write the ordinary worker transcript
      writeTranscript(fx.transcriptDir, ordinaryThreadId, catId, oSess, [
        {
          invocationId: oInv,
          t: eaccesTime - 10,
          event: {
            type: 'tool_use',
            toolName,
            toolInput: {
              clientRequestId: 'r3-ord-orig',
              items: [{ target: 'matter', itemId: 'x', payload: eaccesReq }],
            },
          },
        },
      ]);
      const second = await planAndBackfill({
        db: fx.db,
        runWrite: (op) => Promise.resolve(op()),
        ownerUserId: 'owner-a',
        transcriptDataDir: fx.transcriptDir,
        sessions,
        executions,
      });
      assert.equal(second.skipped, false);
      assert.equal(second.incomplete, undefined);

      // Verify Case 1 & Case 2 stayed ordinary
      assert.equal(fx.store.get('owner-a', conflictId).descriptionAuthorRole, undefined);
      assert.equal(fx.store.entries(conflictId)[0].summaryAuthorRole, undefined);
      assert.equal(fx.store.entries(eaccesId)[0].summaryAuthorRole, undefined);

      // Verify Case 3: old entry backfilled & detached; retiring canonical promotes old entry back to canonical key
      assert.equal(
        fx.store.entries(promoteId).every((e) => e.summaryAuthorRole === 'watcher'),
        true,
      );
      await fx.service.write(watcher, {
        operation: 'retire_entry',
        requestId: 'r3-retire-canonical',
        matterId: promoteId,
        expectedRevision: 2,
        entryId: canonicalEntry.entryId,
      });
      assert.equal(fx.store.entries(promoteId).filter((e) => e.status === 'active').length, 1);
      await fx.service.write(watcher, {
        operation: 'append',
        requestId: 'r3-append-same-watcher-after-retire',
        matterId: promoteId,
        expectedRevision: 3,
        summary: promoteReq.summary,
        sources: [sPromote],
      });
      assert.equal(fx.store.entries(promoteId).filter((e) => e.status === 'active').length, 1);
    } finally {
      fx.cleanup();
    }
  });

  it('requires explicit verified origin approval (blocking fully-paired strictly-timed replays & forged approvals), loads runtime manifestPath fail-closed, and rejects unchanged_entry on active collision aliases', async () => {
    const fx = createV86Fixture();
    try {
      const catId = 'codex62-sol';
      const ordinary = { userId: 'owner-a', viewer: { type: 'cat', catId } };
      const watcher = { ...ordinary, sourceRole: 'watcher' };
      const threadId = 'thread-main';
      const wSess = 'r4-watcher-sess';
      const wInv = 'r4-watcher-inv';
      const toolName = 'mcp:cat-cafe-memory/cat_cafe_remember';

      const linkedAttempt = (payload, toolUseId, start, end, rowResult) => [
        {
          invocationId: wInv,
          t: start,
          event: {
            type: 'tool_use',
            toolUseId,
            toolName,
            toolInput: {
              clientRequestId: `grp-${toolUseId}`,
              items: [{ target: 'matter', itemId: 'one', payload }],
            },
          },
        },
        {
          invocationId: wInv,
          t: end,
          event: {
            type: 'tool_result',
            toolUseId,
            toolName,
            content: `${toolName} (completed)\n${JSON.stringify({
              results: [{ target: 'matter', itemId: 'one', ...rowResult }],
            })}`,
          },
        },
      ];

      // 1. Fully-paired strictly-timed watcher replay whose ordinary transcript is absent (R4 P1-1)
      const sReplay = fx.addSource('r4-replay-src', 'thread-shared', 'Original public source');
      const replayInput = {
        operation: 'create',
        requestId: 'r4-ordinary-before-paired-replay',
        title: 'Strict timing replay',
        summary: 'Ordinary summary replayed by watcher',
        sources: [sReplay],
      };
      const watcherSubmittedAt = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 10));
      const replayWritten = await fx.service.write(ordinary, replayInput);
      const replayId = replayWritten.matter.matterId;
      const replaySnap = fx.store.writeSnapshot('owner-a', replayId, replayWritten.writeRef);
      const replayEcho = await fx.service.write(watcher, replayInput);
      const resultAt = Date.now();
      assert.ok(watcherSubmittedAt < replaySnap.recordedAt && replaySnap.recordedAt <= resultAt);
      assert.deepEqual(replayEcho, replayWritten);

      // 2. Genuine r16-shaped Codex headed 409 stale_revision followed by 200 applied
      const sBase = fx.addSource('r4-r16-base', threadId, 'Context source');
      const sR16 = fx.addSource('r4-r16-src', threadId, 'Verified r16 watcher source');
      const r16Base = await fx.service.write(ordinary, {
        operation: 'create',
        requestId: 'r4-context-before-r16',
        title: 'R16 context',
        summary: 'Ordinary context summary',
        sources: [sBase],
      });
      const r16Id = r16Base.matter.matterId;
      const r16Input = {
        operation: 'append',
        requestId: 'r4-r16-shaped-retry',
        matterId: r16Id,
        expectedRevision: 1,
        summary: 'Verified r16 watcher summary',
        sources: [sR16],
      };
      const r16Stale = { ...r16Input, expectedRevision: 0 };
      await assert.rejects(fx.service.write(ordinary, r16Stale), /stale_revision/);
      const r16Applied = await fx.service.write(ordinary, r16Input);
      const r16Snap = fx.store.writeSnapshot('owner-a', r16Id, r16Applied.writeRef);

      // 3. Active collision alias unchanged_entry check (R4 P1-2)
      const sAlias = fx.addSource('r4-alias-src', threadId, 'Same selected source');
      const aliasCreate = {
        operation: 'create',
        requestId: 'r4-pre-alias-watcher-write',
        title: 'Alias unchanged guard',
        summary: 'Exact alias summary',
        sources: [sAlias],
      };
      const aliasCreated = await fx.service.write(ordinary, aliasCreate);
      const aliasId = aliasCreated.matter.matterId;
      const historicalAlias = fx.store.entries(aliasId)[0];
      const aliasSnap = fx.store.writeSnapshot('owner-a', aliasId, aliasCreated.writeRef);
      await fx.service.write(watcher, {
        operation: 'append',
        requestId: 'r4-active-canonical-before-alias',
        matterId: aliasId,
        expectedRevision: 1,
        summary: aliasCreate.summary,
        sources: [sAlias],
      });

      writeTranscript(fx.transcriptDir, threadId, catId, wSess, [
        ...linkedAttempt(replayInput, 'tu-r4-replay', watcherSubmittedAt, resultAt, {
          statusCode: 201,
          result: replayEcho,
        }),
        ...linkedAttempt(r16Stale, 'tu-r4-stale', r16Snap.recordedAt - 28_000, r16Snap.recordedAt - 27_000, {
          statusCode: 409,
          result: { error: 'stale_revision' },
        }),
        ...linkedAttempt(r16Input, 'tu-r4-r16', r16Snap.recordedAt - 129, r16Snap.recordedAt + 75, {
          statusCode: 200,
          result: r16Applied,
        }),
        ...linkedAttempt(aliasCreate, 'tu-r4-alias', aliasSnap.recordedAt - 10, aliasSnap.recordedAt + 10, {
          statusCode: 200,
          result: aliasCreated,
        }),
      ]);

      const commonDeps = {
        db: fx.db,
        runWrite: (op) => Promise.resolve(op()),
        ownerUserId: 'owner-a',
        transcriptDataDir: fx.transcriptDir,
        sessions: { get: (id) => ({ id, userId: 'owner-a', catId, threadId, sessionPurpose: 'watcher' }) },
        executions: {
          get: (id) => ({
            invocationId: id,
            executionKind: 'watcher',
            catId,
            threadId,
            startedAt: Math.min(watcherSubmittedAt, r16Snap.recordedAt - 30_000, aliasSnap.recordedAt - 100) - 1,
            endedAt: Math.max(resultAt, r16Snap.recordedAt + 100, aliasSnap.recordedAt + 100) + 1,
          }),
        },
      };

      // Step A: Without explicit approval manifest, ZERO rows are mutated (blocks indistinguishable replay!)
      const unapproved = await backfillWatcherMatterAuthorRoles(commonDeps);
      assert.equal(unapproved.incomplete, true);
      assert.equal(unapproved.reason, 'awaiting_verified_manifest');
      assert.equal(unapproved.entriesUpdated.length, 0);
      assert.equal(fx.store.entries(replayId)[0].summaryAuthorRole, undefined);
      assert.equal(fx.store.get('owner-a', replayId).descriptionAuthorRole, undefined);

      // Step B: Malformed runtime manifest fails closed without mutating anything
      const badManifestPath = join(fx.root, 'bad-manifest.json');
      writeFileSync(badManifestPath, '{"version":999}', 'utf8');
      const badResult = await backfillWatcherMatterAuthorRoles({ ...commonDeps, manifestPath: badManifestPath });
      assert.equal(badResult.incomplete, true);
      assert.equal(badResult.reason, 'manifest_unreadable');
      assert.equal(badResult.entriesUpdated.length, 0);

      // Step C: Forged approval for an ordinary request fails hard-evidence double lock
      const forged = await backfillWatcherMatterAuthorRoles({
        ...commonDeps,
        approvedRequests: [
          {
            actorKey: `cat:${catId}`,
            requestId: 'r4-context-before-r16',
            matterId: r16Id,
            revision: 1,
            recordedAt: fx.store.writeSnapshot('owner-a', r16Id, r16Base.writeRef).recordedAt,
            sessionId: wSess,
            invocationId: wInv,
          },
        ],
      });
      assert.equal(forged.incomplete, true);
      assert.equal(forged.entriesUpdated.length, 0);
      assert.equal(forged.rejectedApprovals?.length, 1);

      // Step D: Plan -> approve ONLY verified r16 + alias via runtime manifestPath (leaving replay unapproved!)
      const plan = await planWatcherMatterRoleBackfill(commonDeps);
      assert.equal(plan.status, 'ready');
      const verifiedSubset = plan.candidates.filter((c) => c.requestId !== replayInput.requestId);
      assert.equal(verifiedSubset.length, 2);
      const manifestPath = join(fx.root, 'verified-manifest.json');
      writeFileSync(
        manifestPath,
        JSON.stringify({
          version: 1,
          ownerUserId: 'owner-a',
          approvedRequests: verifiedSubset,
          sealRemainingAsReviewed: true,
        }),
        'utf8',
      );
      const applied = await backfillWatcherMatterAuthorRoles({ ...commonDeps, manifestPath });
      assert.equal(applied.skipped, false);
      assert.equal(applied.incomplete, undefined);
      assert.equal(applied.entriesUpdated.length, 2);

      // Unapproved replay stayed ordinary; verified r16 & alias were backfilled
      assert.equal(fx.store.entries(replayId)[0].summaryAuthorRole, undefined);
      assert.equal(fx.store.get('owner-a', replayId).descriptionAuthorRole, undefined);
      assert.equal(fx.store.entries(r16Id).find((e) => e.summary === r16Input.summary).summaryAuthorRole, 'watcher');
      assert.equal(fx.store.entries(r16Id).find((e) => e.summary !== r16Input.summary).summaryAuthorRole, undefined);
      assert.equal(
        fx.store.entries(aliasId).every((e) => e.summaryAuthorRole === 'watcher'),
        true,
      );
      assert.equal(fx.store.entries(aliasId).filter((e) => e.status === 'active').length, 2);

      // Step E: Unchanged `correct` on the active migrated collision alias rejects `unchanged_entry` (R4 P1-2)
      await assert.rejects(
        fx.service.write(watcher, {
          operation: 'correct',
          requestId: 'r4-unchanged-alias-correction',
          matterId: aliasId,
          expectedRevision: 2,
          entryId: historicalAlias.entryId,
          source: sAlias,
          summary: aliasCreate.summary,
        }),
        (error) => {
          assert.equal(error.code, 'invalid_source');
          assert.equal(error.detail?.reason, 'unchanged_entry');
          return true;
        },
      );
      assert.equal(fx.store.get('owner-a', aliasId).revision, 2);
      assert.equal(fx.store.entries(aliasId).filter((e) => e.status === 'active').length, 2);
    } finally {
      fx.cleanup();
    }
  });

  it('defers completion when historical rows exist without a manifest, rejects unmatched manifest entries on an empty DB, and logs pending candidate coordinates', async () => {
    // 1. Empty DB + explicit manifest with unknown request -> unverified_approved_requests, NOT completed
    const emptyFx = createV86Fixture();
    try {
      const wrongManifest = join(emptyFx.root, 'wrong-target-manifest.json');
      writeFileSync(
        wrongManifest,
        JSON.stringify({
          version: 1,
          ownerUserId: 'owner-a',
          approvedRequests: [
            {
              actorKey: 'cat:codex62-sol',
              requestId: 'not-in-this-database',
              matterId: 'matter-missing',
              revision: 1,
              recordedAt: Date.now(),
              sessionId: 'sess-missing',
              invocationId: 'inv-missing',
            },
          ],
        }),
        'utf8',
      );
      const emptyResult = await backfillWatcherMatterAuthorRoles({
        db: emptyFx.db,
        runWrite: (op) => Promise.resolve(op()),
        ownerUserId: 'owner-a',
        transcriptDataDir: emptyFx.transcriptDir,
        manifestPath: wrongManifest,
        sessions: { get: () => null },
        executions: { get: () => null },
      });
      assert.equal(emptyResult.incomplete, true);
      assert.equal(emptyResult.reason, 'unverified_approved_requests');
      assert.equal(emptyResult.rejectedApprovals?.length, 1);
      assert.equal(emptyFx.db.prepare('SELECT summary_json FROM memory_matter_author_role_backfills').get(), undefined);
    } finally {
      emptyFx.cleanup();
    }

    // 2. Existing threads/ archive with pending historical write and no manifest stays retryable until archive + manifest arrive
    const fx = createV86Fixture();
    try {
      const catId = 'codex62-sol';
      const threadId = 'thread-main';
      const wSess = 'r5-late-watcher-sess';
      const wInv = 'r5-late-watcher-inv';
      const ordinary = { userId: 'owner-a', viewer: { type: 'cat', catId } };
      const source = fx.addSource('r5-late-src', threadId, 'Historical source');
      const creation = {
        operation: 'create',
        requestId: 'r5-manifest-ready-later',
        title: 'Delayed manifest',
        summary: 'Exact historical summary',
        sources: [source],
      };
      const written = await fx.service.write(ordinary, creation);
      const id = written.matter.matterId;
      const snap = fx.store.writeSnapshot('owner-a', id, written.writeRef);
      mkdirSync(join(fx.transcriptDir, 'threads'), { recursive: true });

      const manifestPath = join(fx.root, 'verified-after-first-boot.json');
      const deps = {
        db: fx.db,
        runWrite: (op) => Promise.resolve(op()),
        ownerUserId: 'owner-a',
        transcriptDataDir: fx.transcriptDir,
        manifestPath,
        sessions: {
          get: (sid) =>
            sid === wSess ? { id: sid, userId: 'owner-a', catId, threadId, sessionPurpose: 'watcher' } : null,
        },
        executions: {
          get: (iid) => (iid === wInv ? { invocationId: iid, executionKind: 'watcher', catId, threadId } : null),
        },
      };

      // Boot 1: no watcher files yet, no manifest -> must NOT set completed fence
      const first = await backfillWatcherMatterAuthorRoles(deps);
      assert.equal(first.incomplete, true);
      assert.equal(first.reason, 'awaiting_verified_manifest');
      assert.equal(fx.store.entries(id)[0].summaryAuthorRole, undefined);

      // Transcript arrives, still no manifest -> logs full pending candidate coordinates for operator reconciliation
      writeTranscript(fx.transcriptDir, threadId, catId, wSess, [
        {
          invocationId: wInv,
          t: snap.recordedAt,
          event: {
            type: 'tool_use',
            toolName: 'mcp:cat-cafe-memory/cat_cafe_remember',
            toolInput: {
              clientRequestId: 'r5-late-group',
              items: [{ itemId: 'matter', target: 'matter', payload: creation }],
            },
          },
        },
      ]);
      const pendingLogs = [];
      const second = await backfillWatcherMatterAuthorRoles({
        ...deps,
        logger: {
          info: (obj, msg) => pendingLogs.push({ obj, msg }),
          warn: () => {},
        },
      });
      assert.equal(second.incomplete, true);
      assert.equal(second.reason, 'awaiting_verified_manifest');
      const loggedCandidate = pendingLogs.find(
        (entry) => entry.msg === '[matter-backfill] Pending watcher matter write awaiting verified manifest',
      );
      assert.ok(loggedCandidate);
      assert.equal(loggedCandidate.obj.requestId, creation.requestId);
      assert.equal(loggedCandidate.obj.matterId, id);
      assert.equal(loggedCandidate.obj.sessionId, wSess);

      // Manifest arrives -> Boot 3 applies and completes cleanly
      const plan = await planWatcherMatterRoleBackfill(deps);
      assert.equal(plan.candidates.length, 1);
      writeFileSync(
        manifestPath,
        JSON.stringify({ version: 1, ownerUserId: 'owner-a', approvedRequests: plan.candidates }),
        'utf8',
      );
      const third = await backfillWatcherMatterAuthorRoles(deps);
      assert.equal(third.skipped, false);
      assert.equal(third.incomplete, undefined);
      assert.equal(third.entriesUpdated.length, 1);
      assert.equal(fx.store.entries(id)[0].summaryAuthorRole, 'watcher');

      // 3. Expanding an already-completed manifest with a newly restored verified batch applies batch 2 and retains batch 1 rollback audit
      const secondCreation = {
        operation: 'create',
        requestId: 'r6-later-reconciled-batch',
        title: 'Second verified batch',
        summary: 'Later restored watcher summary',
        sources: [fx.addSource('r6-later-src', threadId, 'Later restored source')],
      };
      const secondWritten = await fx.service.write(ordinary, secondCreation);
      const secondId = secondWritten.matter.matterId;
      const secondSnap = fx.store.writeSnapshot('owner-a', secondId, secondWritten.writeRef);

      // Same manifest as before -> still skips in O(1) without querying sessions/executions
      const sameManifestSkip = await backfillWatcherMatterAuthorRoles({
        ...deps,
        sessions: {
          get: () => {
            throw new Error('same manifest after completion should skip in O(1)');
          },
        },
        executions: {
          get: () => {
            throw new Error('same manifest after completion should skip in O(1)');
          },
        },
      });
      assert.equal(sameManifestSkip.skipped, true);
      assert.equal(sameManifestSkip.reason, 'already_completed');

      // Restore second transcript, expand manifest with second candidate, and re-run without force
      writeTranscript(fx.transcriptDir, threadId, catId, wSess, [
        {
          invocationId: wInv,
          t: snap.recordedAt,
          event: {
            type: 'tool_use',
            toolName: 'mcp:cat-cafe-memory/cat_cafe_remember',
            toolInput: {
              clientRequestId: 'r5-late-group',
              items: [{ itemId: 'matter', target: 'matter', payload: creation }],
            },
          },
        },
        {
          invocationId: wInv,
          t: secondSnap.recordedAt,
          event: {
            type: 'tool_use',
            toolName: 'mcp:cat-cafe-memory/cat_cafe_remember',
            toolInput: {
              clientRequestId: 'r6-late-group',
              items: [{ itemId: 'matter', target: 'matter', payload: secondCreation }],
            },
          },
        },
      ]);
      const latePlan = await planWatcherMatterRoleBackfill(deps);
      const lateCandidate = latePlan.candidates.find((item) => item.requestId === secondCreation.requestId);
      assert.ok(lateCandidate);
      writeFileSync(
        manifestPath,
        JSON.stringify({ version: 1, ownerUserId: 'owner-a', approvedRequests: [...plan.candidates, lateCandidate] }),
        'utf8',
      );
      const fourth = await backfillWatcherMatterAuthorRoles(deps);
      assert.equal(fourth.skipped, false);
      assert.equal(fourth.incomplete, undefined);
      assert.equal(fourth.entriesUpdated.length, 1);
      assert.equal(fx.store.entries(secondId)[0].summaryAuthorRole, 'watcher');
      const finalAudit = JSON.parse(
        fx.db
          .prepare('SELECT summary_json FROM memory_matter_author_role_backfills WHERE migration_id = ?')
          .get(WATCHER_MATTER_ROLE_BACKFILL_ID).summary_json,
      );
      assert.deepEqual(
        finalAudit.entriesUpdated.map((item) => item.requestId).sort(),
        [creation.requestId, secondCreation.requestId].sort(),
      );
    } finally {
      fx.cleanup();
    }
  });

  it('guards against same-ms summary-changing correction dedup onto ordinary entries, propagates watcher authorship across owner source-only corrections, and enforces exact coordinate matching on audited approvals', async () => {
    const fx = createV86Fixture();
    try {
      const catId = 'codex62-sol';
      const threadId = 'thread-main';
      const wSess = 'r7-watcher-sess';
      const wInv = 'r7-watcher-inv';
      const ordinary = { userId: 'owner-a', viewer: { type: 'cat', catId } };
      const owner = { userId: 'owner-a', viewer: { type: 'user' } };
      const toolName = 'mcp:cat-cafe-memory/cat_cafe_remember';

      const depsFor = (manifestPath) => ({
        db: fx.db,
        runWrite: (op) => Promise.resolve(op()),
        ownerUserId: 'owner-a',
        transcriptDataDir: fx.transcriptDir,
        manifestPath,
        sessions: {
          get: (sid) =>
            sid === wSess ? { id: sid, userId: 'owner-a', catId, threadId, sessionPurpose: 'watcher' } : null,
        },
        executions: {
          get: (iid) => (iid === wInv ? { invocationId: iid, executionKind: 'watcher', catId, threadId } : null),
        },
      });

      // Case 1: Same-millisecond summary-changing watcher `correct` deduplicating onto a pre-existing ordinary `append`
      const sStart = fx.addSource('r7-chg-start', threadId, 'Original source');
      const sReuse = fx.addSource('r7-chg-reuse', threadId, 'Ordinary appended source');
      const baseCreated = await fx.service.write(ordinary, {
        operation: 'create',
        requestId: 'r7-changed-correct-page',
        title: 'Changed correct dedup',
        summary: 'Initial ordinary summary',
        sources: [sStart],
      });
      const dedupMatterId = baseCreated.matter.matterId;
      const oldSeed = fx.store.entries(dedupMatterId)[0];
      const ordAppendInput = {
        operation: 'append',
        requestId: 'r7-ordinary-original-occurrence',
        matterId: dedupMatterId,
        expectedRevision: 1,
        summary: 'Previously authored ordinary summary',
        sources: [sReuse],
      };
      const watcherCorrectInput = {
        operation: 'correct',
        requestId: 'r7-verified-watcher-rewrite',
        matterId: dedupMatterId,
        expectedRevision: 2,
        entryId: oldSeed.entryId,
        summary: ordAppendInput.summary,
        source: sReuse,
      };
      const realNow = Date.now;
      const fixedNow = Date.now();
      Date.now = () => fixedNow;
      let appended;
      let corrected;
      try {
        appended = await fx.service.write(ordinary, ordAppendInput);
        corrected = await fx.service.write(ordinary, watcherCorrectInput);
      } finally {
        Date.now = realNow;
      }
      const ordSnap = fx.store.writeSnapshot('owner-a', dedupMatterId, appended.writeRef);
      const corrSnap = fx.store.writeSnapshot('owner-a', dedupMatterId, corrected.writeRef);
      const ordinaryEntryId = ordSnap.entries[0].entryId;
      assert.equal(ordSnap.recordedAt, corrSnap.recordedAt);
      assert.equal(corrSnap.entries[0].entryId, ordinaryEntryId);

      // Case 2: Owner (`actor_key = 'owner'`) performs a source-only correction preserving watcher summary
      const sOwnA = fx.addSource('r7-owner-a', threadId, 'Original watcher source');
      const sOwnB = fx.addSource('r7-owner-b', threadId, 'Owner replaced source');
      const ownerSeedInput = {
        operation: 'create',
        requestId: 'r7-watcher-seed-before-owner-correct',
        title: 'Owner source-only correction',
        summary: 'Watcher summary kept by owner',
        sources: [sOwnA],
      };
      const ownerSeed = await fx.service.write(ordinary, ownerSeedInput);
      const ownerMatterId = ownerSeed.matter.matterId;
      const ownerSeedSnap = fx.store.writeSnapshot('owner-a', ownerMatterId, ownerSeed.writeRef);
      const oldWatcherEntry = fx.store.entries(ownerMatterId)[0];
      const ownerCorrect = await fx.service.write(owner, {
        operation: 'correct',
        requestId: 'r7-owner-source-only',
        matterId: ownerMatterId,
        expectedRevision: 1,
        entryId: oldWatcherEntry.entryId,
        summary: ownerSeedInput.summary,
        source: sOwnB,
      });
      const replacementEntry = fx.store.writeSnapshot('owner-a', ownerMatterId, ownerCorrect.writeRef).entries[0];

      writeTranscript(fx.transcriptDir, threadId, catId, wSess, [
        {
          invocationId: wInv,
          t: corrSnap.recordedAt,
          event: {
            type: 'tool_use',
            toolName,
            toolInput: {
              clientRequestId: 'r7-watcher-rewrite-group',
              items: [{ itemId: 'm1', target: 'matter', payload: watcherCorrectInput }],
            },
          },
        },
        {
          invocationId: wInv,
          t: ownerSeedSnap.recordedAt,
          event: {
            type: 'tool_use',
            toolName,
            toolInput: {
              clientRequestId: 'r7-owner-seed-group',
              items: [{ itemId: 'm2', target: 'matter', payload: ownerSeedInput }],
            },
          },
        },
      ]);

      const manifestPath = join(fx.root, 'r7-manifest.json');
      const plan = await planWatcherMatterRoleBackfill(depsFor(manifestPath));
      assert.equal(plan.candidates.length, 2);
      writeFileSync(
        manifestPath,
        JSON.stringify({ version: 1, ownerUserId: 'owner-a', approvedRequests: plan.candidates }),
        'utf8',
      );
      const applied = await backfillWatcherMatterAuthorRoles(depsFor(manifestPath));
      assert.equal(applied.incomplete, undefined);

      // Verify Case 1: ordinary entry reused by watcher rewrite stays ordinary, while rewritten description is watcher
      assert.equal(
        applied.entriesUpdated.some((item) => item.entryId === ordinaryEntryId),
        false,
      );
      assert.equal(
        fx.store.entries(dedupMatterId).find((item) => item.entryId === ordinaryEntryId).summaryAuthorRole,
        undefined,
      );
      assert.equal(fx.store.get('owner-a', dedupMatterId).descriptionAuthorRole, 'watcher');

      // Verify Case 2: owner source-only replacement inherits watcher role & stays masked on cat reads
      assert.equal(
        fx.store.entries(ownerMatterId).find((item) => item.entryId === replacementEntry.entryId).summaryAuthorRole,
        'watcher',
      );
      const catProjection = await fx.service.project(ordinary, ownerMatterId);
      assert.deepEqual(catProjection.entries.find((item) => item.entryId === replacementEntry.entryId).summaryAuthor, {
        kind: 'system',
        service: 'watcher-panel',
      });

      // Verify Case 3: changing revision/invocationId on an already-audited manifest item is rejected, NOT skipped
      const tampered = { ...plan.candidates[0], revision: 99, invocationId: 'other-invocation' };
      writeFileSync(
        manifestPath,
        JSON.stringify({ version: 1, ownerUserId: 'owner-a', approvedRequests: [tampered] }),
        'utf8',
      );
      const afterTamper = await backfillWatcherMatterAuthorRoles(depsFor(manifestPath));
      assert.equal(afterTamper.skipped, false);
      assert.equal(afterTamper.reason, 'unverified_approved_requests');
      assert.equal(afterTamper.rejectedApprovals?.length, 1);
      assert.equal(afterTamper.entriesUpdated.length, 0);
    } finally {
      fx.cleanup();
    }
  });

  it('tracks description_entry_id ownership across unrelated deduped corrections and rejects conflicting duplicate manifest coordinates symmetrically', async () => {
    const ordinary = { userId: 'owner-a', viewer: { type: 'cat', catId: 'codex62-sol' } };

    // Case 1: Unrelated watcher correction deduping onto an ordinary description seed must NOT claim description
    const fx1 = createV86Fixture();
    try {
      const seedSrc = fx1.addSource('r8-seed-1', 'thread-main', 'Seed description source');
      const otherSrc = fx1.addSource('r8-other-1', 'thread-main', 'Unrelated entry source');
      const created = await fx1.service.write(ordinary, {
        operation: 'create',
        requestId: 'r8-create-ordinary',
        title: 'Seed ownership 1',
        summary: 'Seed description text',
        sources: [seedSrc],
      });
      const matterId = created.matter.matterId;
      const seedEntryId = fx1.store.entries(matterId)[0].entryId;
      const appended = await fx1.service.write(ordinary, {
        operation: 'append',
        requestId: 'r8-append-other',
        matterId,
        expectedRevision: 1,
        summary: 'Independent entry summary',
        sources: [otherSrc],
      });
      const otherEntryId = fx1.store.writeSnapshot('owner-a', matterId, appended.writeRef).entries[0].entryId;
      const corrPayload = {
        operation: 'correct',
        requestId: 'r8-correct-other-to-seed',
        matterId,
        expectedRevision: 2,
        entryId: otherEntryId,
        summary: 'Seed description text',
        source: seedSrc,
      };
      const corrWrite = await fx1.service.write(ordinary, corrPayload);
      const corrSnap = fx1.store.writeSnapshot('owner-a', matterId, corrWrite.writeRef);
      writeTranscript(fx1.transcriptDir, 'thread-main', 'codex62-sol', 'sess-r8-1', [
        {
          invocationId: 'inv-r8-1',
          t: corrSnap.recordedAt,
          event: {
            type: 'tool_use',
            toolName: 'mcp:cat-cafe-memory/cat_cafe_remember',
            toolInput: {
              clientRequestId: 'r8-group-1',
              items: [{ itemId: 'm1', target: 'matter', payload: corrPayload }],
            },
          },
        },
      ]);
      const manifestPath = join(fx1.root, 'r8-case1.json');
      writeFileSync(
        manifestPath,
        JSON.stringify({
          version: 1,
          ownerUserId: 'owner-a',
          approvedRequests: [
            {
              actorKey: 'cat:codex62-sol',
              requestId: corrPayload.requestId,
              matterId,
              revision: 3,
              recordedAt: corrSnap.recordedAt,
              sessionId: 'sess-r8-1',
              invocationId: 'inv-r8-1',
            },
          ],
        }),
        'utf8',
      );
      const res1 = await backfillWatcherMatterAuthorRoles({
        db: fx1.db,
        ownerUserId: 'owner-a',
        runWrite: (op) => Promise.resolve(op()),
        transcriptDataDir: fx1.transcriptDir,
        manifestPath,
        sessions: {
          get: (id) =>
            id === 'sess-r8-1'
              ? { id, userId: 'owner-a', catId: 'codex62-sol', threadId: 'thread-main', sessionPurpose: 'watcher' }
              : null,
        },
        executions: {
          get: (id) =>
            id === 'inv-r8-1'
              ? { invocationId: id, executionKind: 'watcher', catId: 'codex62-sol', threadId: 'thread-main' }
              : null,
        },
      });
      assert.equal(res1.descriptionsUpdated.length, 0);
      assert.equal(fx1.store.get('owner-a', matterId).descriptionAuthorRole, undefined);
      assert.equal(
        fx1.store.entries(matterId).find((entry) => entry.entryId === seedEntryId).summaryAuthorRole,
        undefined,
      );
    } finally {
      fx1.cleanup();
    }

    // Case 2: Unrelated ordinary correction deduping onto a watcher description seed must NOT block watcher description backfill
    const fx2 = createV86Fixture();
    try {
      const seedSrc = fx2.addSource('r8-seed-2', 'thread-main', 'Watcher seed source');
      const otherSrc = fx2.addSource('r8-other-2', 'thread-main', 'Ordinary unrelated source');
      const createPayload = {
        operation: 'create',
        requestId: 'r8-create-watcher',
        title: 'Seed ownership 2',
        summary: 'Watcher seed description',
        sources: [seedSrc],
      };
      const created = await fx2.service.write(ordinary, createPayload);
      const matterId = created.matter.matterId;
      const createSnap = fx2.store.writeSnapshot('owner-a', matterId, created.writeRef);
      const appended = await fx2.service.write(ordinary, {
        operation: 'append',
        requestId: 'r8-append-ordinary-2',
        matterId,
        expectedRevision: 1,
        summary: 'Ordinary independent summary',
        sources: [otherSrc],
      });
      const otherEntryId = fx2.store.writeSnapshot('owner-a', matterId, appended.writeRef).entries[0].entryId;
      await fx2.service.write(ordinary, {
        operation: 'correct',
        requestId: 'r8-correct-ordinary-to-seed',
        matterId,
        expectedRevision: 2,
        entryId: otherEntryId,
        summary: 'Watcher seed description',
        source: seedSrc,
      });
      writeTranscript(fx2.transcriptDir, 'thread-main', 'codex62-sol', 'sess-r8-2', [
        {
          invocationId: 'inv-r8-2',
          t: createSnap.recordedAt,
          event: {
            type: 'tool_use',
            toolName: 'mcp:cat-cafe-memory/cat_cafe_remember',
            toolInput: {
              clientRequestId: 'r8-group-2',
              items: [{ itemId: 'm2', target: 'matter', payload: createPayload }],
            },
          },
        },
      ]);
      const baseDeps = {
        db: fx2.db,
        ownerUserId: 'owner-a',
        transcriptDataDir: fx2.transcriptDir,
        sessions: {
          get: (id) =>
            id === 'sess-r8-2'
              ? { id, userId: 'owner-a', catId: 'codex62-sol', threadId: 'thread-main', sessionPurpose: 'watcher' }
              : null,
        },
        executions: {
          get: (id) =>
            id === 'inv-r8-2'
              ? { invocationId: id, executionKind: 'watcher', catId: 'codex62-sol', threadId: 'thread-main' }
              : null,
        },
      };
      const plan = await planWatcherMatterRoleBackfill(baseDeps);
      assert.equal(plan.candidates.length, 1);

      // Case 3: Conflicting duplicate coordinates in runtime manifest are rejected symmetrically regardless of order
      const exact = plan.candidates[0];
      const conflicting = { ...exact, revision: exact.revision + 1, invocationId: 'inv-mismatch' };
      const manifestAB = join(fx2.root, 'dup-ab.json');
      const manifestBA = join(fx2.root, 'dup-ba.json');
      writeFileSync(
        manifestAB,
        JSON.stringify({ version: 1, ownerUserId: 'owner-a', approvedRequests: [exact, conflicting] }),
        'utf8',
      );
      writeFileSync(
        manifestBA,
        JSON.stringify({ version: 1, ownerUserId: 'owner-a', approvedRequests: [conflicting, exact] }),
        'utf8',
      );
      const runAB = await backfillWatcherMatterAuthorRoles({
        ...baseDeps,
        runWrite: (op) => Promise.resolve(op()),
        manifestPath: manifestAB,
      });
      const runBA = await backfillWatcherMatterAuthorRoles({
        ...baseDeps,
        runWrite: (op) => Promise.resolve(op()),
        manifestPath: manifestBA,
      });
      assert.deepEqual(runAB, runBA);
      assert.equal(runAB.incomplete, true);
      assert.equal(runAB.reason, 'unverified_approved_requests');
      assert.equal(runAB.entriesUpdated.length, 0);
      assert.equal(runAB.descriptionsUpdated.length, 0);
      assert.equal(runAB.rejectedApprovals?.length, 2);
      assert.ok(runAB.rejectedApprovals?.some((item) => item.revision === conflicting.revision));
      assert.equal(fx2.store.get('owner-a', matterId).descriptionAuthorRole, undefined);

      // Now apply clean verified manifest -> Case 2 watcher description succeeds cleanly
      const manifestClean = join(fx2.root, 'clean.json');
      writeFileSync(
        manifestClean,
        JSON.stringify({ version: 1, ownerUserId: 'owner-a', approvedRequests: [exact] }),
        'utf8',
      );
      const applied = await backfillWatcherMatterAuthorRoles({
        ...baseDeps,
        runWrite: (op) => Promise.resolve(op()),
        manifestPath: manifestClean,
      });
      assert.equal(applied.incomplete, undefined);
      assert.equal(applied.descriptionsUpdated[0]?.requestId, createPayload.requestId);
      assert.equal(fx2.store.get('owner-a', matterId).descriptionAuthorRole, 'watcher');
    } finally {
      fx2.cleanup();
    }
  });

  it('upgrades an on-disk V85 database to V86 via SqliteEvidenceStore.initialize()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sqlite-v85-to-v86-'));
    const dbPath = join(dir, 'evidence.sqlite');
    try {
      const raw = new Database(dbPath);
      applyMigrations(raw);
      raw.exec('DROP TABLE IF EXISTS memory_matter_author_role_backfills');
      raw.prepare('DELETE FROM schema_version WHERE version >= 86').run();
      assert.equal(raw.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, 85);
      raw.close();

      const store = new SqliteEvidenceStore(dbPath);
      await store.initialize();
      try {
        assert.ok(CURRENT_SCHEMA_VERSION >= 86);
        assert.equal(
          store.getDb().prepare('SELECT MAX(version) AS v FROM schema_version').get().v,
          CURRENT_SCHEMA_VERSION,
        );
        const table = store
          .getDb()
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_matter_author_role_backfills'",
          )
          .get();
        assert.ok(table);
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
