/**
 * Shared harness: messages a provider service yielded → real route → real
 * ToolEventLog → recall correlator → recall_events rows.
 */

import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { FakeRedis } from './fake-redis.js';

const { ToolEventLog } = await import('../../dist/domains/cats/services/tool-usage/ToolEventLog.js');
const { SCHEMA_V1, applyMigrations } = await import('../../dist/domains/memory/schema.js');
const { triggerRecallCorrelation } = await import('../../dist/domains/memory/recall-correlation-hook.js');

export const RECALL_FIXTURE_EVENTS = readFileSync(
  new URL('../fixtures/claude-stream-json/recall-five-searches.ndjson', import.meta.url),
  'utf8',
)
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line));

// query → resultCount, read from each search's own recall-meta in the stream.
export const EXPECTED_RECALL_COUNTS = new Map([
  ['Opus 4.5 tool call 只调一次', 5],
  ['Opus 4.5 懒猫国王竞选', 1],
  ['宪宪 名字由来 Constitutional AI', 5],
  ['Opus 4.5 Hyperfocus 小刹车', 5],
  ['2月8日 茶话会 宪宪 名字', 5],
]);

class RecallTestRedis extends FakeRedis {
  async expire() {}

  async zrange(key, start, _stop, withScores) {
    const rows = (this.sortedSets.get(key) ?? []).slice(start);
    return withScores === 'WITHSCORES'
      ? rows.flatMap(({ member, score }) => [member, String(score)])
      : rows.map(({ member }) => member);
  }
}

function createRouteDeps(services, toolEventLog) {
  let invocationSeq = 0;
  let messageSeq = 0;
  const storedById = new Map();
  return {
    services,
    toolEventLog,
    invocationDeps: {
      registry: {
        create: () => ({ invocationId: `inner-inv-${++invocationSeq}`, callbackToken: `tok-${invocationSeq}` }),
        verify: () => ({ ok: false, reason: 'unknown_invocation' }),
      },
      sessionManager: {
        get: async () => null,
        getOrCreate: async () => ({}),
        resolveWorkingDirectory: () => '/tmp/test',
      },
      threadStore: {
        get: async () => null,
        getParticipantsWithActivity: async () => [],
        updateParticipantActivity: async () => {},
        consumeMentionRoutingFeedback: async () => undefined,
      },
      apiUrl: 'http://127.0.0.1:3004',
    },
    messageStore: {
      append: async (msg) => {
        const stored = { id: `msg-${++messageSeq}`, ...msg, threadId: msg.threadId ?? 'default' };
        storedById.set(stored.id, stored);
        return stored;
      },
      getById: async (id) => storedById.get(id) ?? null,
      getRecent: () => [],
      getMentionsFor: () => [],
      getRecentMentionsFor: () => [],
      getBefore: () => [],
      getByThread: () => [],
      getByThreadAfter: () => [],
      getByThreadBefore: () => [],
    },
    draftStore: { delete: () => Promise.resolve(), touch: () => Promise.resolve(), upsert: () => Promise.resolve() },
    socketManager: { broadcastToRoom: () => {} },
  };
}

/** Replays what the real Claude service yielded, so only the route + ledger are under test here. */
function replayService(catId, messages) {
  return {
    async *invoke() {
      for (const message of messages) {
        if (message.type !== 'done') yield { ...message, catId, timestamp: Date.now() };
      }
      yield { type: 'done', catId, timestamp: Date.now() };
    },
  };
}

export async function recallEventsFor(routeModule, routeExport, messages) {
  const { [routeExport]: route } = await import(`../../dist/domains/cats/services/agents/routing/${routeModule}.js`);
  const log = new ToolEventLog(new RecallTestRedis());
  const deps = createRouteDeps({ opus: replayService('opus', messages) }, log);
  for await (const _ of route(deps, ['opus'], 'hello', 'user1', 'thread1', {})) {
    // Drain the real route.
  }
  const events = await log.readRecentByThread('thread1', 50);
  const db = new Database(':memory:');
  try {
    db.exec(SCHEMA_V1);
    db.prepare('INSERT INTO schema_version (version, applied_at) VALUES (1, ?)').run(new Date().toISOString());
    applyMigrations(db);
    await triggerRecallCorrelation(db, events, 'inner-inv-1', 'opus');
    return db.prepare('SELECT query, result_status, result_count, abandoned, consumed_json FROM recall_events').all();
  } finally {
    db.close();
  }
}
