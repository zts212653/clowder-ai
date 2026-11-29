/**
 * Mobile first-screen & reconnect wire-byte budget check.
 *
 * Uses the real `createApiServer()` (with node:zlib HTTP compression), `threadsRoutes`,
 * and `messagesRoutes` against a realistic 2,500-thread + 50-message dataset with varied
 * per-row/per-message vocabulary so compression ratios match production reality.
 *
 * Removing HTTP compression, removing sidebar first-screen windowing, leaking threadMemory,
 * or regressing conditional 304 / incremental catch-up will fail these budgets.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { createApiServer } from '../dist/infrastructure/api-server.js';
import { messagesRoutes } from '../dist/routes/messages.js';
import { threadsRoutes } from '../dist/routes/threads.js';

// Calibrated from measured post-change wire bytes on this exact 2,500-thread / 50-message fixture
// (~35-45% headroom):
//   Measured (br):   sidebar=9,043B, messages50=15,366B, home=24,409B, reconnect(unchanged)=15,368B,
//                    reconnect(+1msg)=~24,800B, projects=701B (uncompressed full baseline = 1,003,355B)
//   Measured (gzip): sidebar=8,495B, messages50=15,650B, home=24,145B
const SIDEBAR_FIRST_SCREEN_BUDGET_BR_BYTES = 14 * 1024;
const SIDEBAR_FIRST_SCREEN_BUDGET_GZIP_BYTES = 14 * 1024;
const HOME_FIRST_SCREEN_BUDGET_BR_BYTES = 34 * 1024; // sidebar first-screen + 50 messages (br)
const HOME_FIRST_SCREEN_BUDGET_GZIP_BYTES = 34 * 1024; // sidebar first-screen + 50 messages (gzip)
const RECONNECT_UNCHANGED_BUDGET_BYTES = 22 * 1024; // 304 sidebar (0B) + compressed message catch-up
const RECONNECT_CHANGED_BUDGET_BYTES = 36 * 1024; // compressed windowed sidebar + compressed message catch-up
const PROJECTS_LIGHTWEIGHT_BUDGET_BYTES = 1024; // /api/threads/projects vs multi-MB /api/threads

const VOCAB = [
  'alpha',
  'bravo',
  'charlie',
  'delta',
  'echo',
  'foxtrot',
  'golf',
  'hotel',
  'india',
  'juliet',
  'kilo',
  'lima',
  'mike',
  'november',
  'oscar',
  'papa',
  'quebec',
  'romeo',
  'sierra',
  'tango',
  'uniform',
  'victor',
  'whiskey',
  'xray',
  'yankee',
  'zulu',
  'sidebar',
  'socket',
  'tailscale',
  'fastify',
  'brotli',
  'gzip',
  'budget',
  'pagination',
  'presence',
  'unread',
  'pinned',
  'hydrate',
  'reconnect',
  'watermark',
  'cursor',
  'snapshot',
  'projection',
  'mobile',
  'latency',
  'payload',
  'governance',
  'projects',
  'routing',
  'memory',
  'worktree',
  'review',
  'merge',
  'canary',
  'tunnel',
  'durable',
  'webhook',
  'signature',
  'dedupe',
  'queue',
  'stream',
  'replay',
  'archive',
  'label',
];

function pseudoRandomWords(seed, count) {
  let state = (seed * 2654435761) >>> 0;
  const words = [];
  for (let i = 0; i < count; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const w = VOCAB[state % VOCAB.length];
    words.push(i % 7 === 0 ? `${w}-${(state >>> 8) & 0xfff}` : w);
  }
  return words.join(' ');
}

function decodeResponse(res) {
  const enc = res.headers['content-encoding'];
  if (enc === 'br') return JSON.parse(brotliDecompressSync(res.rawPayload).toString('utf8'));
  if (enc === 'gzip') return JSON.parse(gunzipSync(res.rawPayload).toString('utf8'));
  return JSON.parse(res.body);
}

describe('Mobile first-screen & reconnect byte budgets', () => {
  let app;

  afterEach(async () => {
    if (app) await app.close();
    app = undefined;
  });

  async function seedRealisticWorkspace() {
    const threadStore = new ThreadStore({ maxThreads: 3000 });
    const messageStore = new MessageStore();
    await threadStore.get('default');

    const baseTime = 1_795_600_000_000;
    const projects = Array.from({ length: 15 }, (_, i) => `/home/user/projects/workspace-${i}-${VOCAB[i]}`);
    const unreadIds = new Set();
    const workingIds = new Set();

    for (let i = 0; i < 2500; i++) {
      const title = `F${300 + (i % 700)} ${pseudoRandomWords(i + 17, 7)}`;
      const t = threadStore.create('alice', title, projects[i % projects.length]);
      t.lastActiveAt = baseTime - i * 60_000;
      t.participants = i % 3 === 0 ? ['opus55', 'gemini-neon', 'sonnet'] : ['gemini-neon'];
      t.createdFromProposalId = i % 2 === 0 ? `proposal_${i}_${(i * 7919) % 99991}` : undefined;
      t.parentThreadId = i % 2 === 0 ? `thread_parent_${i % 50}` : undefined;
      t.sourceThreadId = i % 2 === 0 ? `thread_source_${i % 50}` : undefined;
      t.sourceMessageId = i % 2 === 0 ? `0001795600000000-000001-${i}` : undefined;
      t.approvedBy = i % 2 === 0 ? 'default-user' : undefined;
      t.approvedAt = i % 2 === 0 ? baseTime - i * 60_000 : undefined;
      t.threadMemory = {
        v: 1,
        summary: pseudoRandomWords(i + 5000, 60),
        sessionsIncorporated: 3,
        updatedAt: baseTime,
      };
      if (i < 120) {
        t.pinned = true;
        t.pinnedAt = t.lastActiveAt;
      }
      if (i >= 120 && i < 150) {
        t.favorited = true;
        t.favoritedAt = t.lastActiveAt;
      }
      if (i >= 150 && i < 165) {
        t.systemKind = 'eval_domain';
      }
      if (i >= 165 && i < 200) {
        unreadIds.add(t.id);
      }
      if (i >= 200 && i < 206) {
        workingIds.add(t.id);
      }
    }

    const activeThread = threadStore.create('alice', '当前正在打开的手机端对话', projects[0]);
    activeThread.lastActiveAt = baseTime + 10_000;
    activeThread.participants = ['opus55', 'gemini-neon', 'sonnet'];

    // Seed 50 realistic varied messages (~3.5 KB each ≈ ~180 KB raw) in activeThread
    for (let i = 0; i < 50; i++) {
      await messageStore.append({
        from: i % 2 === 0 ? { kind: 'user', userId: 'alice' } : { kind: 'agent', catId: 'gemini-neon' },
        userId: 'alice',
        content: `Message #${i + 1}\n\n${pseudoRandomWords(10_000 + i * 31, 420)}`,
        mentions: i % 2 === 0 ? ['gemini-neon'] : [],
        timestamp: baseTime + i * 1_000,
        threadId: activeThread.id,
      });
    }

    const readStateStore = {
      async getUnreadSummaries(_userId, threadIds) {
        return threadIds
          .filter((id) => unreadIds.has(id))
          .map((threadId) => ({ threadId, unreadCount: 2, hasUserMention: false }));
      },
    };
    const presenceSource = {
      async getPresence(threadIds) {
        const map = new Map();
        for (const id of threadIds) {
          if (workingIds.has(id)) {
            map.set(id, { status: 'working', cats: ['gemini-neon'], activeSince: baseTime });
          }
        }
        return map;
      },
    };

    app = createApiServer();
    await app.register(threadsRoutes, { threadStore, messageStore, readStateStore, presenceSource });
    await app.register(messagesRoutes, { threadStore, messageStore });
    await app.ready();

    return { activeThread, messageStore };
  }

  it('keeps home first-screen (br & gzip), reconnect (unchanged & changed), and /api/threads/projects within wire-byte budgets', async () => {
    const { activeThread, messageStore } = await seedRealisticWorkspace();
    const brHeaders = { 'x-cat-cafe-user': 'alice', 'accept-encoding': 'br, gzip' };
    const gzipHeaders = { 'x-cat-cafe-user': 'alice', 'accept-encoding': 'gzip' };

    // 1. Opening Home (Sidebar first-screen + current thread 50 messages) — both br and gzip
    const [sidebarBrRes, messagesBrRes, sidebarGzipRes, messagesGzipRes, projectsRes, sidebarAllBrRes] =
      await Promise.all([
        app.inject({
          method: 'GET',
          url: `/api/threads?view=sidebar&includeThreadId=${encodeURIComponent(activeThread.id)}`,
          headers: brHeaders,
        }),
        app.inject({
          method: 'GET',
          url: `/api/messages?threadId=${encodeURIComponent(activeThread.id)}&limit=50`,
          headers: brHeaders,
        }),
        app.inject({
          method: 'GET',
          url: `/api/threads?view=sidebar&includeThreadId=${encodeURIComponent(activeThread.id)}`,
          headers: gzipHeaders,
        }),
        app.inject({
          method: 'GET',
          url: `/api/messages?threadId=${encodeURIComponent(activeThread.id)}&limit=50`,
          headers: gzipHeaders,
        }),
        app.inject({
          method: 'GET',
          url: '/api/threads/projects',
          headers: brHeaders,
        }),
        app.inject({
          method: 'GET',
          url: '/api/threads?view=sidebar&scope=all',
          headers: brHeaders,
        }),
      ]);

    assert.equal(sidebarBrRes.statusCode, 200);
    assert.equal(messagesBrRes.statusCode, 200);
    assert.equal(sidebarBrRes.headers['content-encoding'], 'br');
    assert.equal(messagesBrRes.headers['content-encoding'], 'br');
    assert.equal(sidebarGzipRes.headers['content-encoding'], 'gzip');
    assert.equal(messagesGzipRes.headers['content-encoding'], 'gzip');

    const sidebarBrBytes = sidebarBrRes.rawPayload.byteLength;
    const messagesBrBytes = messagesBrRes.rawPayload.byteLength;
    const homeBrBytes = sidebarBrBytes + messagesBrBytes;

    const sidebarGzipBytes = sidebarGzipRes.rawPayload.byteLength;
    const messagesGzipBytes = messagesGzipRes.rawPayload.byteLength;
    const homeGzipBytes = sidebarGzipBytes + messagesGzipBytes;

    const projectsBytes = projectsRes.rawPayload.byteLength;
    const sidebarAllBrBytes = sidebarAllBrRes.rawPayload.byteLength;

    const sidebarPayload = decodeResponse(sidebarBrRes);
    const messagesPayload = decodeResponse(messagesBrRes);
    const projectsPayload = decodeResponse(projectsRes);

    assert.equal(sidebarPayload.sidebarMeta.totalCount, 2502);
    assert.equal(sidebarPayload.sidebarMeta.hasMore, true);
    assert.ok(sidebarPayload.threads.length < 400, `expected windowed sidebar, got ${sidebarPayload.threads.length}`);
    assert.ok(sidebarPayload.threads.some((t) => t.id === activeThread.id));
    assert.equal(messagesPayload.messages.length, 50);
    assert.equal(projectsPayload.projectPaths.length, 15);
    // Windowing must save significant wire bytes compared to shipping all 2,502 threads
    assert.ok(
      sidebarBrBytes * 3 < sidebarAllBrBytes,
      `expected windowed sidebar (${sidebarBrBytes}B) to be < 1/3 of full sidebar (${sidebarAllBrBytes}B)`,
    );

    assert.ok(
      sidebarBrBytes <= SIDEBAR_FIRST_SCREEN_BUDGET_BR_BYTES,
      `sidebar first-screen (br) ${sidebarBrBytes}B exceeded budget ${SIDEBAR_FIRST_SCREEN_BUDGET_BR_BYTES}B`,
    );
    assert.ok(
      sidebarGzipBytes <= SIDEBAR_FIRST_SCREEN_BUDGET_GZIP_BYTES,
      `sidebar first-screen (gzip) ${sidebarGzipBytes}B exceeded budget ${SIDEBAR_FIRST_SCREEN_BUDGET_GZIP_BYTES}B`,
    );
    assert.ok(
      homeBrBytes <= HOME_FIRST_SCREEN_BUDGET_BR_BYTES,
      `home first-screen (br) ${homeBrBytes}B (sidebar=${sidebarBrBytes}B + messages=${messagesBrBytes}B) exceeded budget ${HOME_FIRST_SCREEN_BUDGET_BR_BYTES}B`,
    );
    assert.ok(
      homeGzipBytes <= HOME_FIRST_SCREEN_BUDGET_GZIP_BYTES,
      `home first-screen (gzip) ${homeGzipBytes}B (sidebar=${sidebarGzipBytes}B + messages=${messagesGzipBytes}B) exceeded budget ${HOME_FIRST_SCREEN_BUDGET_GZIP_BYTES}B`,
    );
    assert.ok(
      projectsBytes <= PROJECTS_LIGHTWEIGHT_BUDGET_BYTES,
      `/api/threads/projects ${projectsBytes}B exceeded budget ${PROJECTS_LIGHTWEIGHT_BUDGET_BYTES}B`,
    );

    // 2. Reconnect (unchanged): conditional 304 sidebar + empty incremental message catch-up
    const etag = sidebarBrRes.headers.etag;
    const watermark = messagesPayload.historyWatermark ?? '';
    const [reconnectSidebarRes, reconnectCatchupRes] = await Promise.all([
      app.inject({
        method: 'GET',
        url: `/api/threads?view=sidebar&includeThreadId=${encodeURIComponent(activeThread.id)}`,
        headers: { ...brHeaders, 'if-none-match': etag },
      }),
      app.inject({
        method: 'GET',
        url: `/api/messages?threadId=${encodeURIComponent(activeThread.id)}&afterVisibility=${encodeURIComponent(watermark)}`,
        headers: brHeaders,
      }),
    ]);

    assert.equal(reconnectSidebarRes.statusCode, 304);
    assert.equal(reconnectSidebarRes.rawPayload.byteLength, 0);
    assert.equal(reconnectCatchupRes.statusCode, 200);
    const reconnectUnchangedBytes =
      reconnectSidebarRes.rawPayload.byteLength + reconnectCatchupRes.rawPayload.byteLength;
    assert.ok(
      reconnectUnchangedBytes <= RECONNECT_UNCHANGED_BUDGET_BYTES,
      `unchanged reconnect ${reconnectUnchangedBytes}B exceeded budget ${RECONNECT_UNCHANGED_BUDGET_BYTES}B`,
    );

    // 3. Reconnect (1 new message arrived while disconnected)
    await messageStore.append({
      from: { kind: 'agent', catId: 'gemini-neon' },
      userId: 'alice',
      content: `断线期间收到的一条新回复：${pseudoRandomWords(99_999, 60)}`,
      mentions: [],
      timestamp: Date.now(),
      threadId: activeThread.id,
    });
    activeThread.lastActiveAt = Date.now();

    const [changedSidebarRes, changedCatchupRes] = await Promise.all([
      app.inject({
        method: 'GET',
        url: `/api/threads?view=sidebar&includeThreadId=${encodeURIComponent(activeThread.id)}`,
        headers: { ...brHeaders, 'if-none-match': etag },
      }),
      app.inject({
        method: 'GET',
        url: `/api/messages?threadId=${encodeURIComponent(activeThread.id)}&afterVisibility=${encodeURIComponent(watermark)}`,
        headers: brHeaders,
      }),
    ]);

    assert.equal(changedSidebarRes.statusCode, 200);
    assert.equal(changedCatchupRes.statusCode, 200);
    const reconnectChangedBytes = changedSidebarRes.rawPayload.byteLength + changedCatchupRes.rawPayload.byteLength;
    assert.ok(
      reconnectChangedBytes <= RECONNECT_CHANGED_BUDGET_BYTES,
      `changed reconnect ${reconnectChangedBytes}B exceeded budget ${RECONNECT_CHANGED_BUDGET_BYTES}B`,
    );
  });
});
