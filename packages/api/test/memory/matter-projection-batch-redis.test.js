import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { createRedisClient } from '@cat-cafe/shared/utils';
import { messageFrom } from '../../dist/domains/cats/services/stores/message-from.js';
import { RedisMessageStore } from '../../dist/domains/cats/services/stores/redis/RedisMessageStore.js';
import { RedisThreadStore } from '../../dist/domains/cats/services/stores/redis/RedisThreadStore.js';
import { MatterMemoryService } from '../../dist/domains/memory/matters/MatterMemoryService.js';
import { matterOpeningDirectorySnapshot } from '../../dist/domains/memory/matters/matter-opening-directory.js';
import { createMatterProjectionSession } from '../../dist/domains/memory/matters/matter-projection-session.js';
import { matterPointerSourceRevision } from '../../dist/domains/memory/matters/matter-reference.js';
import { canReadMatterThread, readMatterMessage } from '../../dist/domains/memory/matters/matter-source.js';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';
import { clearAuthTestNamespace, createAuthTestNamespace } from '../helpers/redis-auth-namespace.js';
import { assertRedisIsolationOrThrow, redisIsolationSkipReason } from '../helpers/redis-test-helpers.js';

const TOP_13_ACTIVE_COUNTS = [535, 2, 191, 29, 31, 35, 117, 30, 6, 19, 18, 3, 21]; // sum = 1037

test('F332 opening directory deduplicates per pass, isolates pass 2 after pass 1, and logs success stats', async () => {
  const evidence = new SqliteEvidenceStore(':memory:');
  await evidence.initialize();
  const db = evidence.getDb();

  const counts = [...TOP_13_ACTIVE_COUNTS, 4, 4]; // 15 pages -> catalog(limit:12) inspects 13 pages
  const threadIds = Array.from({ length: 10 }, (_, i) => `t-${i}`);
  const threads = new Map(threadIds.map((id) => [id, { id, createdBy: 'owner' }]));
  threads.set('t-current', { id: 't-current', createdBy: 'owner' });

  const messages = new Map();
  const owner = { userId: 'owner', viewer: { type: 'user' } };

  let currentPhase = 'setup';
  const timeline = [];
  let threadReads = 0;
  let messageReads = 0;

  const service = new MatterMemoryService({
    db,
    runWrite: (op) => op(),
    messageStore: {
      getById: async (id) => {
        if (currentPhase !== 'setup') {
          messageReads++;
          timeline.push({ phase: currentPhase, op: 'message', count: 1 });
        }
        return messages.get(id) ?? null;
      },
      getMatterSourceMessages: async (ids) => {
        if (currentPhase !== 'setup') {
          messageReads += ids.length;
          timeline.push({ phase: currentPhase, op: 'message', count: ids.length });
        }
        return new Map(ids.map((id) => [id, messages.get(id) ?? null]));
      },
    },
    threadStore: {
      get: async (id) => {
        if (currentPhase !== 'setup') {
          threadReads++;
          timeline.push({ phase: currentPhase, op: 'thread', count: 1 });
        }
        return threads.get(id) ?? null;
      },
      getMatterAccessThreads: async (ids) => {
        if (currentPhase !== 'setup') {
          threadReads += ids.length;
          timeline.push({ phase: currentPhase, op: 'thread', count: ids.length });
        }
        return new Map(ids.map((id) => [id, threads.get(id) ?? null]));
      },
      list: async () => [...threads.values()],
    },
  });

  try {
    let msgSeq = 0;
    for (let p = counts.length - 1; p >= 0; p--) {
      const target = counts[p];
      let matterId = '';
      let rev = 0;
      for (let e = 0; e < target; e++) {
        const id = `m-${++msgSeq}`;
        const threadId = threadIds[msgSeq % threadIds.length];
        messages.set(id, {
          id,
          threadId,
          userId: 'owner',
          catId: null,
          content: `Entry text ${msgSeq}`,
          timestamp: 1000 + msgSeq,
          mentions: [],
        });
        if (e === 0) {
          const res = await service.write(owner, {
            operation: 'create',
            requestId: `c-${p}-${e}`,
            title: `Page ${p}`,
            summary: `Summary ${p}-${e}`,
            sources: [{ threadId, messageId: id }],
          });
          matterId = res.matter.matterId;
          rev = res.matter.revision;
        } else {
          const res = await service.write(owner, {
            operation: 'append',
            requestId: `a-${p}-${e}`,
            matterId,
            expectedRevision: rev,
            summary: `Summary ${p}-${e}`,
            sources: [{ threadId, messageId: id }],
          });
          rev = res.matter.revision;
        }
      }
      db.prepare('UPDATE memory_matters SET updated_at = ? WHERE matter_id = ?').run(100_000 - p * 100, matterId);
    }

    const origProject = service.project.bind(service);
    let projectCallIndex = 0;
    const passEndTimestamps = { pass1LastFinish: 0, pass2FirstStart: Number.POSITIVE_INFINITY };
    service.project = async (...args) => {
      const idx = ++projectCallIndex;
      currentPhase = idx <= 13 ? 'pass1' : 'pass2';
      if (idx === 14) passEndTimestamps.pass2FirstStart = timeline.length;
      const out = await origProject(...args);
      if (idx === 13) passEndTimestamps.pass1LastFinish = timeline.length;
      return out;
    };

    const infoLogs = [];
    const snap = await matterOpeningDirectorySnapshot(service, 'owner', 'codex61-sol', 't-current', {
      invocationId: 'inv-batch-check',
      logger: {
        warn: () => {},
        info: (fields, msg) => infoLogs.push({ fields, msg }),
      },
    });

    assert.equal(snap.unavailable, false);
    assert.equal(snap.entries.length, 12);
    assert.equal(projectCallIndex, 26, 'both passes (13 discovery + 13 fresh revalidation) remain intact');

    // 10 unique threads read once in pass1 + once in pass2 = 20 (down from 2,074)
    assert.equal(threadReads, 20);
    // 1,037 unique messages read once in pass1 + once in pass2 = 2,074, batched per page instead of 2,074 HGETALLs
    assert.equal(messageReads, 2074);
    const messageBatchOps = timeline.filter((t) => t.op === 'message');
    assert.ok(messageBatchOps.length <= 26, `expected batched message reads per page, got ${messageBatchOps.length}`);

    // Pass 2 starts strictly after Pass 1 finishes, with zero pass1 reads leaking into pass2
    assert.ok(passEndTimestamps.pass2FirstStart >= passEndTimestamps.pass1LastFinish);
    assert.ok(timeline.slice(0, passEndTimestamps.pass1LastFinish).every((t) => t.phase === 'pass1'));
    assert.ok(timeline.slice(passEndTimestamps.pass2FirstStart).every((t) => t.phase === 'pass2'));

    // Structured success log emitted
    assert.equal(infoLogs.length, 1);
    const firstLog = infoLogs[0];
    assert.ok(firstLog);
    assert.equal(firstLog.msg, '[F332] Opening matter directory loaded');
    assert.equal(firstLog.fields.invocationId, 'inv-batch-check');
    assert.equal(firstLog.fields.pageCount, 12);
    assert.equal(typeof firstLog.fields.elapsedMs, 'number');
    assert.equal(firstLog.fields.activeEntryCount, 1016); // top 12 pages = 1037 - 21 = 1016
    assert.equal(firstLog.fields.storageReads.threadReads, 20);
    assert.equal(firstLog.fields.storageReads.messageReads, 2074);
  } finally {
    await evidence.close();
  }
});

test(
  'F332 Redis narrow projection skips HGETALL/SMEMBERS/toolEvents while preserving rich-block & recall checks',
  { skip: redisIsolationSkipReason(process.env.REDIS_URL) },
  async () => {
    assertRedisIsolationOrThrow(process.env.REDIS_URL, 'F332 matter narrow Redis projection');
    const namespace = createAuthTestNamespace('f332-matter-narrow');
    const redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: namespace });
    const evidence = new SqliteEvidenceStore(':memory:');
    await evidence.initialize();

    const messageStore = new RedisMessageStore(redis);
    const threadStore = new RedisThreadStore(redis);
    const owner = { userId: 'owner-redis', viewer: { type: 'user' } };

    try {
      const counts = [...TOP_13_ACTIVE_COUNTS];
      const threadIds = [];
      for (let i = 0; i < 10; i++) {
        const t = await threadStore.create(owner.userId, `Thread ${i}`, `/proj-${i}`);
        threadIds.push(t.id);
      }
      const currentThread = await threadStore.create(owner.userId, 'Current Thread', '/proj-cur');

      const heavyToolEvents = Array.from({ length: 12 }, (_, idx) => ({
        type: 'tool_call',
        toolCallId: `tc-${idx}`,
        name: 'cat_cafe_read_file_slice',
        args: { path: `/some/long/file/path/${idx}.ts` },
        output: 'x'.repeat(1200),
        status: 'completed',
        startedAt: 1000,
        completedAt: 1005,
      }));

      const service = new MatterMemoryService({
        db: evidence.getDb(),
        runWrite: (op) => op(),
        messageStore,
        threadStore,
      });

      let firstPageRichMessageId = '';
      let firstPageMatterId = '';
      let seq = 0;

      for (let p = counts.length - 1; p >= 0; p--) {
        const target = counts[p];
        let matterId = '';
        let rev = 0;
        for (let e = 0; e < target; e++) {
          const n = ++seq;
          const threadId = threadIds[n % threadIds.length];
          const withRich = p === 0 && e === 0;
          const msg = await messageStore.append({
            threadId,
            userId: owner.userId,
            from: { kind: 'agent', catId: 'codex61-sol' },
            content: `Source message #${n} with concise summary target`,
            timestamp: 1_795_400_000_000 + n,
            mentions: [],
            thinking: 't'.repeat(2000),
            toolEvents: heavyToolEvents,
            metadata: { inputTokens: 5000, outputTokens: 800, model: 'gpt-6.1-sol' },
            ...(withRich
              ? {
                  extra: {
                    rich: {
                      v: 1,
                      blocks: [{ kind: 'callout', v: 1, id: 'b1', tone: 'info', body: 'Original rich block' }],
                    },
                  },
                }
              : {}),
          });
          if (withRich) firstPageRichMessageId = msg.id;

          if (e === 0) {
            const created = await service.write(owner, {
              operation: 'create',
              requestId: `rc-${p}-${e}`,
              title: `Redis Page ${p}`,
              summary: `Summary ${p}-${e}`,
              sources: [{ threadId, messageId: msg.id }],
            });
            matterId = created.matter.matterId;
            rev = created.matter.revision;
            if (p === 0) firstPageMatterId = matterId;
          } else {
            const appended = await service.write(owner, {
              operation: 'append',
              requestId: `ra-${p}-${e}`,
              matterId,
              expectedRevision: rev,
              summary: `Summary ${p}-${e}`,
              sources: [{ threadId, messageId: msg.id }],
            });
            rev = appended.matter.revision;
          }
        }
        evidence
          .getDb()
          .prepare('UPDATE memory_matters SET updated_at = ? WHERE matter_id = ?')
          .run(200_000 - p * 100, matterId);
      }

      let hgetallCalls = 0;
      let smembersCalls = 0;
      const origHgetall = redis.hgetall.bind(redis);
      const origSmembers = redis.smembers.bind(redis);
      redis.hgetall = (...args) => {
        hgetallCalls++;
        return origHgetall(...args);
      };
      redis.smembers = (...args) => {
        smembersCalls++;
        return origSmembers(...args);
      };

      const tFast0 = performance.now();
      const snap = await matterOpeningDirectorySnapshot(service, owner.userId, 'codex61-sol', currentThread.id, {
        invocationId: 'redis-bench',
      });
      const fastWallMs = performance.now() - tFast0;

      redis.hgetall = origHgetall;
      redis.smembers = origSmembers;

      console.log(
        `[F332 Redis narrow-batched 13p/1037e w/ 16KB toolEvents] narrowBatchedMs=${fastWallMs.toFixed(1)}ms`,
      );

      assert.equal(snap.unavailable, false);
      assert.equal(snap.entries.length, 12);
      assert.equal(hgetallCalls, 0, 'narrow projection must use pipelined HMGET instead of HGETALL');
      assert.equal(smembersCalls, 0, 'thread access check must not read participants SMEMBERS');

      // Under continuous 50ms/turn main-thread slice contention, 13 pages / 1,037 real Redis rows must not split into
      // 128-row serial pipeline awaits (>1100ms); concurrent wave + chunk pipelines keep fresh load well under budget.
      const stopRedisContention = startSubTripwireContention(50);
      let contendedSnap;
      const tContended0 = performance.now();
      try {
        contendedSnap = await matterOpeningDirectorySnapshot(service, owner.userId, 'codex61-sol', currentThread.id, {
          invocationId: 'redis-bench-contended',
        });
      } finally {
        stopRedisContention();
      }
      const contendedWallMs = performance.now() - tContended0;
      assert.equal(contendedSnap.unavailable, false);
      assert.doesNotMatch(contendedSnap.render(), /缓存目录/);
      assert.ok(
        contendedWallMs < 800,
        `expected 1,037-entry Redis projection under 50ms/turn contention to finish in <800ms, got ${contendedWallMs.toFixed(1)}ms`,
      );

      // Verify extra.rich.blocks is preserved in narrow projection so rich block edits mark sources_changed
      await redis.hset(
        `msg:${firstPageRichMessageId}`,
        'extra',
        JSON.stringify({
          rich: { v: 1, blocks: [{ kind: 'callout', v: 1, id: 'b1', tone: 'warn', body: 'Mutated rich block' }] },
        }),
      );
      const catalogAfterRichEdit = await service.catalog(
        { userId: owner.userId, viewer: { type: 'cat', catId: 'codex61-sol' } },
        { threadId: currentThread.id, limit: 12 },
      );
      const firstItem = catalogAfterRichEdit.items.find(
        (item) => !('unavailable' in item) && item.matterId === firstPageMatterId,
      );
      assert.ok(firstItem && !('unavailable' in firstItem));
      assert.equal(firstItem.summaryStatus, 'sources_changed');
    } finally {
      await evidence.close();
      await clearAuthTestNamespace(redis, namespace);
      await redis.quit();
    }
  },
);

test(
  'F332 Redis narrow projection matches full get/getById across thread, message, system-source, and viewer matrices',
  { skip: redisIsolationSkipReason(process.env.REDIS_URL) },
  async () => {
    assertRedisIsolationOrThrow(process.env.REDIS_URL, 'F332 matter narrow vs full differential');
    const namespace = createAuthTestNamespace('f332-matter-diff');
    const redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: namespace });
    const messageStore = new RedisMessageStore(redis);
    const threadStore = new RedisThreadStore(redis);

    const fullReaders = {
      messageStore: { getById: (id) => messageStore.getById(id) },
      threadStore: {
        get: (id, opts) => threadStore.get(id, opts),
        list: (uid, opts) => threadStore.list(uid, opts),
      },
    };
    const narrowReaders = { messageStore, threadStore };

    const actors = [
      { label: 'owner', actor: { userId: 'owner-a', viewer: { type: 'user' } } },
      { label: 'astra', actor: { userId: 'owner-a', viewer: { type: 'cat', catId: 'codex-astra' } } },
      { label: 'sol', actor: { userId: 'owner-a', viewer: { type: 'cat', catId: 'codex61-sol' } } },
      {
        label: 'astra-public',
        actor: { userId: 'owner-a', viewer: { type: 'cat', catId: 'codex-astra' }, publicReply: true },
      },
    ];

    try {
      const ownedThread = await threadStore.create('owner-a', 'Owned', '/proj');
      const otherOwnedThread = await threadStore.create('owner-a', 'Other Owned', '/proj-2');
      const foreignThread = await threadStore.create('owner-b', 'Foreign', '/proj-f');
      const softDeletedThread = await threadStore.create('owner-a', 'Deleted', '/proj-d');
      await redis.hset(`thread:${softDeletedThread.id}`, 'deletedAt', '1795400000000');

      const anchorValid = await threadStore.create('owner-a', 'Anchor Valid', '/proj-av');
      await redis.hset(
        `thread:${anchorValid.id}`,
        'externalRuntimeAnchorState',
        JSON.stringify({
          v: 1,
          provider: 'codex',
          sessionKey: 'sess-1',
          boundUserId: 'owner-a',
          visibility: 'owner_private',
          anchoredAt: 100,
        }),
      );
      const anchorMalformed = await threadStore.create('owner-a', 'Anchor Malformed', '/proj-am');
      await redis.hset(`thread:${anchorMalformed.id}`, 'externalRuntimeAnchorState', '{not-json');
      const anchorForeign = await threadStore.create('owner-a', 'Anchor Foreign', '/proj-af');
      await redis.hset(
        `thread:${anchorForeign.id}`,
        'externalRuntimeAnchorState',
        JSON.stringify({
          v: 1,
          provider: 'codex',
          sessionKey: 'sess-2',
          boundUserId: 'owner-b',
          visibility: 'owner_private',
          anchoredAt: 100,
        }),
      );
      await threadStore.ensureThread('thread_system_shared', 'System Thread');

      const threadIdsToCheck = [
        ownedThread.id,
        otherOwnedThread.id,
        foreignThread.id,
        softDeletedThread.id,
        anchorValid.id,
        anchorMalformed.id,
        anchorForeign.id,
        'thread_system_shared',
        'thread_nonexistent',
      ];

      for (const { label, actor } of actors) {
        const session = createMatterProjectionSession();
        await session.prefetchThreads(narrowReaders, actor, threadIdsToCheck);
        for (const tid of threadIdsToCheck) {
          const fullOk = await canReadMatterThread(fullReaders, actor, tid);
          const narrowOk = session.assertCanReadThread(tid);
          assert.equal(narrowOk, fullOk, `thread access mismatch for ${tid} (${label})`);
        }
      }

      const appendBase = (overrides) =>
        messageStore.append({
          threadId: ownedThread.id,
          userId: 'owner-a',
          from: { kind: 'agent', catId: 'codex-astra' },
          content: 'Differential check body',
          timestamp: 1_795_400_100_000,
          mentions: [],
          ...overrides,
        });

      const mNormal = await appendBase({});
      const mRich = await appendBase({
        from: { kind: 'user', userId: 'owner-a' },
        contentBlocks: [{ type: 'text', text: 'Block text' }],
        extra: { rich: { v: 1, blocks: [{ kind: 'callout', v: 1, id: 'c1', tone: 'info', body: 'Rich' }] } },
      });
      const mRecalled = await appendBase({});
      await redis.hset(
        `msg:${mRecalled.id}`,
        'recall',
        JSON.stringify({ version: 1, exposure: 'none', recalledAt: 12345 }),
      );
      const mMalformedRecall = await appendBase({});
      await redis.hset(`msg:${mMalformedRecall.id}`, 'recall', '{bad-recall');
      const mTombstone = await appendBase({});
      await redis.hset(`msg:${mTombstone.id}`, '_tombstone', '1');
      const mDeleted = await appendBase({});
      await redis.hset(`msg:${mDeleted.id}`, 'deletedAt', '12345');
      const mWhisperAstra = await appendBase({ visibility: 'whisper', whisperTo: ['codex-astra'] });
      const mWhisperSol = await appendBase({ visibility: 'whisper', whisperTo: ['codex61-sol'] });
      const mWhisperRevealed = await appendBase({ visibility: 'whisper', whisperTo: ['codex61-sol'] });
      await redis.hset(`msg:${mWhisperRevealed.id}`, 'revealedAt', '12345');
      const mQueued = await appendBase({});
      await redis.hset(`msg:${mQueued.id}`, 'deliveryStatus', 'queued');
      const mCanceledUser = await appendBase({ from: { kind: 'user', userId: 'owner-a' } });
      await redis.hset(`msg:${mCanceledUser.id}`, 'deliveryStatus', 'canceled');
      const mBriefing = await appendBase({ origin: 'briefing' });
      const mWatcherAstra = await appendBase({
        from: { kind: 'system', service: 'watcher-panel' },
        mentions: ['codex-astra'],
        source: {
          connector: 'watcher-panel',
          label: '守望猫',
          icon: 'watcher',
          meta: { roundId: 'r1', labels: ['甲'] },
        },
        extra: { targetCats: ['codex-astra'] },
      });
      const mHiddenScheduler = await appendBase({
        from: { kind: 'system', service: 'watcher-panel' },
        mentions: ['codex-astra'],
        source: {
          connector: 'watcher-panel',
          label: '守望猫',
          icon: 'watcher',
          meta: { roundId: 'r2', labels: ['甲'] },
        },
        extra: { targetCats: ['codex-astra'], scheduler: { hiddenTrigger: true } },
      });
      const mLegacyNoFrom = await appendBase({});
      await redis.hdel(`msg:${mLegacyNoFrom.id}`, 'from');
      await redis.hset(`msg:${mLegacyNoFrom.id}`, 'catId', 'codex61-sol');
      const mBadSource = await appendBase({});
      await redis.hdel(`msg:${mBadSource.id}`, 'from');
      await redis.hset(`msg:${mBadSource.id}`, 'source', '{invalid-json');
      const mForeignUser = await messageStore.append({
        threadId: foreignThread.id,
        userId: 'owner-b',
        from: { kind: 'agent', catId: 'codex-astra' },
        content: 'Foreign row',
        timestamp: 1_795_400_200_000,
        mentions: [],
      });

      const coordinates = [
        ...[
          mNormal,
          mRich,
          mRecalled,
          mMalformedRecall,
          mTombstone,
          mDeleted,
          mWhisperAstra,
          mWhisperSol,
          mWhisperRevealed,
          mQueued,
          mCanceledUser,
          mBriefing,
          mWatcherAstra,
          mHiddenScheduler,
          mLegacyNoFrom,
          mBadSource,
        ].map((m) => ({ label: m.id, threadId: ownedThread.id, messageId: m.id })),
        { label: 'wrong-thread', threadId: otherOwnedThread.id, messageId: mNormal.id },
        { label: 'foreign-row-in-owned-coord', threadId: ownedThread.id, messageId: mForeignUser.id },
        { label: 'missing-message', threadId: ownedThread.id, messageId: 'msg-does-not-exist' },
      ];

      for (const { label: actorLabel, actor } of actors) {
        const session = createMatterProjectionSession();
        await session.prefetchThreads(
          narrowReaders,
          actor,
          coordinates.map((c) => c.threadId),
        );
        await session.prefetchMessages(
          narrowReaders,
          actor,
          coordinates.map((c) => c.messageId),
        );
        for (const coord of coordinates) {
          const fullMsg = await readMatterMessage(fullReaders, actor, coord);
          const narrowMsg = session.readLoadedMessage(actor, coord);
          assert.equal(
            Boolean(narrowMsg),
            Boolean(fullMsg),
            `admission mismatch for ${coord.label} (${actorLabel}): narrow=${Boolean(narrowMsg)} full=${Boolean(fullMsg)}`,
          );
          if (fullMsg && narrowMsg) {
            assert.deepEqual(messageFrom(narrowMsg), messageFrom(fullMsg), `author mismatch for ${coord.label}`);
            assert.equal(
              matterPointerSourceRevision(narrowMsg),
              matterPointerSourceRevision(fullMsg),
              `pointer revision mismatch for ${coord.label}`,
            );
          }
        }
        // Anchor key boundary expectations so differential parity cannot pass vacuously
        assert.equal(
          session.readLoadedMessage(actor, { threadId: ownedThread.id, messageId: mRecalled.id }),
          null,
          `valid recall marker must reject (${actorLabel})`,
        );
        assert.equal(
          Boolean(session.readLoadedMessage(actor, { threadId: ownedThread.id, messageId: mWatcherAstra.id })),
          actorLabel !== 'sol',
          `watcher delivery admission mismatch (${actorLabel})`,
        );
        assert.equal(
          Boolean(session.readLoadedMessage(actor, { threadId: ownedThread.id, messageId: mWhisperAstra.id })),
          actorLabel === 'owner' || actorLabel === 'astra',
          `whisper publicReply/recipient admission mismatch (${actorLabel})`,
        );
      }
    } finally {
      await clearAuthTestNamespace(redis, namespace);
      await redis.quit();
    }
  },
);

test(
  'F332 Redis narrow projection excludes a page whose source is recalled between pass 1 and pass 2',
  { skip: redisIsolationSkipReason(process.env.REDIS_URL) },
  async () => {
    assertRedisIsolationOrThrow(process.env.REDIS_URL, 'F332 matter narrow pass-2 recall exclusion');
    const namespace = createAuthTestNamespace('f332-matter-pass2-recall');
    const redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: namespace });
    const evidence = new SqliteEvidenceStore(':memory:');
    await evidence.initialize();

    const messageStore = new RedisMessageStore(redis);
    const threadStore = new RedisThreadStore(redis);
    const owner = { userId: 'owner-recall', viewer: { type: 'user' } };

    try {
      const thread = await threadStore.create(owner.userId, 'Recall Thread', '/proj-r');
      const msgSurviving = await messageStore.append({
        threadId: thread.id,
        userId: owner.userId,
        from: { kind: 'agent', catId: 'codex61-sol' },
        content: 'Surviving source message',
        timestamp: 1_795_400_300_000,
        mentions: [],
      });
      const msgMidFlightRecalled = await messageStore.append({
        threadId: thread.id,
        userId: owner.userId,
        from: { kind: 'agent', catId: 'codex61-sol' },
        content: 'Recalled right after discovery pass 1',
        timestamp: 1_795_400_300_001,
        mentions: [],
      });

      const service = new MatterMemoryService({
        db: evidence.getDb(),
        runWrite: (op) => op(),
        messageStore,
        threadStore,
      });

      const surviving = await service.write(owner, {
        operation: 'create',
        requestId: 'create-surviving',
        title: 'Surviving Matter',
        summary: 'Stays visible',
        sources: [{ threadId: thread.id, messageId: msgSurviving.id }],
      });
      const recalled = await service.write(owner, {
        operation: 'create',
        requestId: 'create-recalled',
        title: 'Mid-flight Recalled Matter',
        summary: 'Must be withheld by pass 2',
        sources: [{ threadId: thread.id, messageId: msgMidFlightRecalled.id }],
      });

      let projectCalls = 0;
      const origProject = service.project.bind(service);
      service.project = async (...args) => {
        const idx = ++projectCalls;
        const result = await origProject(...args);
        if (idx === 2) {
          // Mutate Redis directly after Pass 1 finishes both pages, before Pass 2 revalidates
          await redis.hset(
            `msg:${msgMidFlightRecalled.id}`,
            'recall',
            JSON.stringify({ version: 1, exposure: 'seen', recalledAt: Date.now() }),
          );
        }
        return result;
      };

      const snap = await matterOpeningDirectorySnapshot(service, owner.userId, 'codex61-sol', thread.id, {
        invocationId: 'inv-pass2-recall',
      });
      const rendered = snap.render();

      assert.equal(snap.unavailable, false);
      assert.equal(projectCalls, 4, '2 discovery projections + 2 fresh revalidation projections');
      assert.equal(snap.entries.length, 1);
      assert.ok(rendered.includes(surviving.matter.matterId), 'surviving matter remains in opening directory');
      assert.ok(
        !rendered.includes(recalled.matter.matterId),
        `recalled matter ${recalled.matter.matterId} must be excluded by pass-2 narrow Redis re-read`,
      );
    } finally {
      await evidence.close();
      await clearAuthTestNamespace(redis, namespace);
      await redis.quit();
    }
  },
);

function startSubTripwireContention(sliceMs) {
  let active = true;
  const tick = () => {
    if (!active) return;
    const t0 = performance.now();
    while (performance.now() - t0 < sliceMs) {
      // Simulate sub-250ms synchronous main-thread slices queued ahead of each I/O callback
    }
    if (active) setImmediate(tick);
  };
  setImmediate(tick);
  return () => {
    active = false;
  };
}

async function seedWaveContentionDataset(service, db, messages, threadIds) {
  const owner = { userId: 'owner', viewer: { type: 'user' } };
  const guardedActor = {
    userId: 'owner',
    viewer: { type: 'cat', catId: 'codex61-sol' },
    invocation: { threadId: 't-wave-cur', triggerMessageId: 'm-guard-whisper' },
  };
  let msgSeq = 0;
  const uniqueInspectedMessages = new Set(['m-guard-whisper']);
  const uniqueInspectedThreads = new Set(['t-wave-cur']);

  for (let p = 14; p >= 0; p--) {
    const entryTotal = p < 13 ? 8 : 3;
    let matterId = '';
    let rev = 0;
    for (let e = 0; e < entryTotal; e++) {
      const id = `m-wave-${++msgSeq}`;
      const threadId = p < 2 && e === 0 ? 't-wave-cur' : threadIds[(p + e) % threadIds.length];
      if (p < 13) {
        uniqueInspectedMessages.add(id);
        uniqueInspectedThreads.add(threadId);
      }
      messages.set(id, {
        id,
        threadId,
        userId: 'owner',
        catId: null,
        content: `Wave entry ${msgSeq}`,
        timestamp: 1000 + msgSeq,
        mentions: [],
      });
      const writer = p === 0 && e === 0 ? guardedActor : owner;
      const result = await service.write(
        writer,
        e === 0
          ? {
              operation: 'create',
              requestId: `wc-${p}-${e}`,
              title: `Wave Page ${p}`,
              summary: `Wave Summary ${p}-${e}`,
              sources: [{ threadId, messageId: id }],
            }
          : {
              operation: 'append',
              requestId: `wa-${p}-${e}`,
              matterId,
              expectedRevision: rev,
              summary: `Wave Summary ${p}-${e}`,
              sources: [{ threadId, messageId: id }],
            },
      );
      matterId = result.matter.matterId;
      rev = result.matter.revision;
    }
    db.prepare('UPDATE memory_matters SET updated_at = ? WHERE matter_id = ?').run(500_000 - p * 100, matterId);
  }
  return { uniqueInspectedMessages, uniqueInspectedThreads };
}

test('F332 opening directory coalesces wave storage round-trips so sub-250ms main-thread slices do not exhaust the 1500ms budget', async () => {
  const evidence = new SqliteEvidenceStore(':memory:');
  await evidence.initialize();
  const db = evidence.getDb();

  const threadIds = Array.from({ length: 10 }, (_, i) => `t-wave-${i}`);
  const threads = new Map(threadIds.map((id) => [id, { id, createdBy: 'owner' }]));
  threads.set('t-wave-cur', { id: 't-wave-cur', createdBy: 'owner' });

  const messages = new Map();
  messages.set('m-guard-whisper', {
    id: 'm-guard-whisper',
    threadId: 't-wave-cur',
    userId: 'owner',
    catId: null,
    content: 'Whisper trigger message visible to codex61-sol',
    timestamp: 900,
    visibility: 'whisper',
    whisperTo: ['codex61-sol'],
    mentions: [],
  });

  let ioPhaseActive = false;
  let threadReads = 0;
  let messageReads = 0;

  const service = new MatterMemoryService({
    db,
    runWrite: (op) => op(),
    messageStore: {
      getById: async (id) => messages.get(id) ?? null,
      getMatterSourceMessages: async (ids) => {
        if (ioPhaseActive) {
          messageReads += ids.length;
          await new Promise((resolve) => setImmediate(resolve));
        }
        return new Map(ids.map((id) => [id, messages.get(id) ?? null]));
      },
    },
    threadStore: {
      get: async (id) => threads.get(id) ?? null,
      getMatterAccessThreads: async (ids) => {
        if (ioPhaseActive) {
          threadReads += ids.length;
          await new Promise((resolve) => setImmediate(resolve));
        }
        return new Map(ids.map((id) => [id, threads.get(id) ?? null]));
      },
      list: async () => [...threads.values()],
    },
  });

  try {
    const { uniqueInspectedMessages, uniqueInspectedThreads } = await seedWaveContentionDataset(
      service,
      db,
      messages,
      threadIds,
    );

    const warnings = [];
    const infoLogs = [];
    ioPhaseActive = true;
    // 50ms per macrotask turn: ~44 serial I/O yields = ~2200ms (>1500ms timeout), whereas <=8 wave yields = ~400ms
    const stopContention = startSubTripwireContention(50);
    let snap;
    try {
      snap = await matterOpeningDirectorySnapshot(service, 'owner', 'codex61-sol', 't-wave-cur', {
        invocationId: 'inv-wave-contention',
        logger: {
          warn: (fields, msg) => warnings.push({ fields, msg }),
          info: (fields, msg) => infoLogs.push({ fields, msg }),
        },
      });
    } finally {
      stopContention();
      ioPhaseActive = false;
    }

    assert.equal(
      snap.unavailable,
      false,
      `fresh opening directory should survive 50ms/turn slice contention without timing out: warnings=${JSON.stringify(warnings.map((w) => ({ msg: w.msg, elapsedMs: w.fields.elapsedMs, stopReason: w.fields.stopReason })))}`,
    );
    const rendered = snap.render();
    assert.doesNotMatch(rendered, /缓存目录/, 'must serve fresh directory directly without relying on snapshot');
    assert.equal(snap.entries.length, 12);
    assert.equal(warnings.length, 0);
    assert.equal(infoLogs.length, 1);

    const stats = infoLogs[0].fields.storageReads;
    assert.equal(stats.pagesProjected, 26, '13 discovery projections + 13 fresh revalidation projections');
    assert.ok(stats.threadBatches <= 6, `expected wave-coalesced threadBatches <= 6, got ${stats.threadBatches}`);
    assert.ok(stats.messageBatches <= 8, `expected wave-coalesced messageBatches <= 8, got ${stats.messageBatches}`);
    assert.equal(
      threadReads,
      uniqueInspectedThreads.size * 2,
      'each unique thread read once in pass 1 and once in pass 2 without in-flight duplicates',
    );
    assert.equal(
      messageReads,
      uniqueInspectedMessages.size * 2,
      'each unique message read once in pass 1 and once in pass 2 without in-flight duplicates',
    );
  } finally {
    await evidence.close();
  }
});

test('F332 snapshot revalidation also coalesces wave storage round-trips across 12 cached pages under contention', async () => {
  const evidence = new SqliteEvidenceStore(':memory:');
  await evidence.initialize();
  const db = evidence.getDb();

  const threadIds = Array.from({ length: 10 }, (_, i) => `t-snap-${i}`);
  const threads = new Map(threadIds.map((id) => [id, { id, createdBy: 'owner' }]));
  const messages = new Map();

  let ioPhaseActive = false;
  const service = new MatterMemoryService({
    db,
    runWrite: (op) => op(),
    messageStore: {
      getById: async (id) => messages.get(id) ?? null,
      getMatterSourceMessages: async (ids) => {
        if (ioPhaseActive) await new Promise((resolve) => setImmediate(resolve));
        return new Map(ids.map((id) => [id, messages.get(id) ?? null]));
      },
    },
    threadStore: {
      get: async (id) => threads.get(id) ?? null,
      getMatterAccessThreads: async (ids) => {
        if (ioPhaseActive) await new Promise((resolve) => setImmediate(resolve));
        return new Map(ids.map((id) => [id, threads.get(id) ?? null]));
      },
      list: async () => [...threads.values()],
    },
  });

  try {
    const owner = { userId: 'owner', viewer: { type: 'user' } };
    for (let p = 11; p >= 0; p--) {
      const id = `m-snap-${p}`;
      const threadId = threadIds[p % threadIds.length];
      messages.set(id, {
        id,
        threadId,
        userId: 'owner',
        catId: null,
        content: `Snapshot entry ${p}`,
        timestamp: 2000 + p,
        mentions: [],
      });
      await service.write(owner, {
        operation: 'create',
        requestId: `sc-${p}`,
        title: `Snap Page ${p}`,
        summary: `Snap Summary ${p}`,
        sources: [{ threadId, messageId: id }],
      });
    }

    // Warm snapshot first
    const warm = await matterOpeningDirectorySnapshot(service, 'owner', 'codex61-sol', 't-snap-0');
    assert.equal(warm.unavailable, false);
    assert.equal(warm.entries.length, 12);

    // Force fresh catalog to fail so restoreOpeningSnapshot runs under 55ms/turn contention
    service.catalog = async () => {
      throw new Error('simulated-fresh-failure');
    };

    const infoLogs = [];
    ioPhaseActive = true;
    const stopContention = startSubTripwireContention(55);
    let fallback;
    try {
      fallback = await matterOpeningDirectorySnapshot(service, 'owner', 'codex61-sol', 't-snap-0', {
        invocationId: 'inv-snap-wave',
        logger: {
          warn: () => {},
          info: (fields, msg) => infoLogs.push({ fields, msg }),
        },
      });
    } finally {
      stopContention();
      ioPhaseActive = false;
    }

    assert.equal(fallback.unavailable, false, 'snapshot revalidation should finish within 1500ms under contention');
    assert.match(fallback.render(), /缓存目录/);
    assert.equal(fallback.entries.length, 12);
    assert.equal(infoLogs.length, 1);
    assert.equal(infoLogs[0].fields.storageReads.pagesProjected, 24);
    assert.equal(infoLogs[0].fields.storageReads.threadBatches, 2);
    assert.equal(infoLogs[0].fields.storageReads.messageBatches, 2);
  } finally {
    await evidence.close();
  }
});
