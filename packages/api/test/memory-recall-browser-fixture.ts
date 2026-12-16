/** Browser samples from the mounted Recall page with deterministic Plugin responses. */
import assert from 'node:assert/strict';
import { RECALL_RESOLVER_FAMILIES } from '@cat-cafe/shared';
import { type CueRecallPageResult, cueRecallPageDispatchSchema } from '@clowder-ai/plugin-memory-contract/cue';
import Fastify from 'fastify';
import { ThreadStore } from '../src/domains/cats/services/stores/ports/ThreadStore.js';
import { memoryPageReadRoutes } from '../../../../integrations/test/api/routes/memory-page-read.mjs';

type SampleKind = 'ready' | 'empty' | 'error' | 'partial' | 'pagination';
type Routes = Record<string, { status: number; body: unknown }>;
type Fixture = Awaited<ReturnType<typeof fixture>>;
type RecallRecord = CueRecallPageResult['records'][number];
const owner = 'owner';
const headers = { 'x-test-session': owner };

async function fixture(kind: SampleKind) {
  const app = Fastify();
  const now = Date.now();
  const threadStore = new ThreadStore();
  const own = threadStore.create(owner, '记忆页的共创');
  const system = threadStore.create(owner, '搜索入口的讨论');
  const records: RecallRecord[] = [];
  const replies: CueRecallPageResult['replies'] = [];
  function pull(id: string, query: string, timestamp: number, thread = own, catId = 'codex61-sol') {
    records.push({
      threadId: thread.id,
      threadTitle: thread.title,
      event: {
        id,
        catId,
        invocationId: 'inv-' + id,
        query,
        timestamp,
        source: 'pull',
        toolName: 'search_evidence',
        results: [],
      },
    });
  }
  if (kind === 'pagination') {
    for (let index = 0; index < 55; index++) pull('page-' + index, '分页检索 ' + (index + 1), now - 1000 - index);
  } else if (kind === 'ready' || kind === 'partial') {
    pull('pull-visible', '记忆页的窄屏规则', now - 1000);
    pull('pull-other-thread', '召回窗口与来源的关系', now - 8000, system, 'sonnet');
    pull('older', '上周的召回口径', now - 9 * 86400000);
    pull('oldest', '更早的布局讨论', now - 24 * 86400000);
    const first = records[0]!.event;
    first.results.push({ anchor: 'thread-system', title: system.title, href: '/thread/' + system.id, consumed: true });
    first.resultStatus = 'counted';
    first.resultCount = 1;
    const graph = records[1]!.event;
    graph.toolName = 'graph_resolve';
    graph.results.push({ anchor: 'thread-system', title: system.title, href: '/thread/' + system.id, consumed: true });
    graph.results.push({ anchor: 'thread-own', title: own.title, href: '/thread/' + own.id, consumed: false });
    graph.resultStatus = 'counted';
    graph.resultCount = 2;
    records.push({
      threadId: own.id,
      threadTitle: own.title,
      event: { id: 'generic-context', query: '通用上下文递送', timestamp: now - 10000, source: 'push', results: [] },
    });
    for (const family of RECALL_RESOLVER_FAMILIES.filter((candidate) => candidate !== 'matter')) {
      const cueId = 'cue-' + family;
      records.push({
        threadId: own.id,
        threadTitle: own.title,
        event: {
          id: cueId,
          cueId,
          query: '一起核对召回的显示规则',
          invocationId: 'cue-parent',
          catId: 'sonnet',
          resolverFamily: family,
          source: 'push',
          sourceRevision: 'revision-1',
          timestamp: now - 200,
          cueStatus: family === 'taste' ? 'applied' : 'presented_unreported',
          results: [
            kind === 'partial'
              ? { anchor: 'source-' + family, href: null, titleStatus: 'unavailable' }
              : {
                  anchor: 'source-' + family,
                  href: '/thread/' + own.id,
                  title: family === 'taste' ? '先看真实页面，再讨论布局' : '一起核对召回的显示规则',
                },
          ],
        },
      });
    }
    replies.push(
      { threadId: own.id, messageId: 'reply-cue', catId: 'sonnet', timestamp: now - 50, invocationId: 'cue-parent' },
      {
        threadId: own.id,
        messageId: 'reply-pull',
        catId: 'codex61-sol',
        timestamp: now - 500,
        invocationId: 'inv-pull-visible',
      },
      {
        threadId: system.id,
        messageId: 'reply-graph',
        catId: 'sonnet',
        timestamp: now - 7900,
        invocationId: 'inv-pull-other-thread',
      },
    );
  }
  records.sort((a, b) => b.event.timestamp - a.event.timestamp || b.event.id.localeCompare(a.event.id));
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = request.headers['x-test-session'] as string | undefined;
  });
  await app.register(memoryPageReadRoutes, {
    ownerUserId: owner,
    recallSources: kind === 'error' ? undefined : { threadStore },
    readRecallStats: async ({ from }) => {
      const recent = records.filter(({ event }) => event.timestamp >= from);
      return recent.length
        ? [
            {
              source: 'pull',
              surface: 'search_evidence',
              presented: recent.filter(({ event }) => event.source === 'pull').length,
              inspected: 2,
              used: 2,
            },
          ]
        : [];
    },
    recallProvider: {
      async attempt(value, scope) {
        assert.equal(scope.userId, owner);
        await scope.assertCurrent();
        if (kind === 'error') return { status: 'failed', effect: 'not_started', error: new Error('disabled') };
        const { input } = cueRecallPageDispatchSchema.parse(value);
        const days = Number(input.days) as CueRecallPageResult['days'];
        const to = input.cursor?.to ?? now;
        const from = days ? to - days * 86400000 : 0;
        const filtered = records.filter(
          ({ threadId, event }) =>
            event.timestamp >= from &&
            event.timestamp <= to &&
            (!input.threadId || input.threadId === threadId) &&
            (!input.catId || input.catId === event.catId) &&
            (input.source === 'all' || input.source === event.source),
        );
        const start = input.cursor ? filtered.findIndex(({ event }) => event.id === input.cursor!.key) + 1 : 0;
        const page = filtered.slice(start, start + input.limit);
        const last = page.at(-1)?.event;
        return {
          status: 'returned',
          value: {
            days,
            from,
            to,
            readStatus: kind === 'partial' ? 'partial' : 'ready',
            records: page,
            replies,
            replyCursors: { [own.id]: null, [system.id]: null },
            next: last && start + input.limit < filtered.length ? { to, at: last.timestamp, key: last.id } : null,
          } satisfies CueRecallPageResult,
        };
      },
    },
  });
  return {
    app,
    get: (query: string) => app.inject({ url: '/api/plugins/official.memory/recall' + query, headers }),
    close: () => app.close(),
  };
}

async function readPages(f: Fixture, routes: Routes, query: string) {
  let suffix = query;
  let pages = 0;
  while (true) {
    if (++pages > 3) throw new Error('Fixture cursor failed to advance');
    const response = await f.get(suffix);
    const body = response.json();
    routes[`/api/plugins/official.memory/recall${suffix}`] = { status: response.statusCode, body };
    if (response.statusCode !== 200 || !body.nextCursor) return;
    suffix = `${query}&cursor=${encodeURIComponent(body.nextCursor)}`;
  }
}
async function readRoutes(f: Fixture): Promise<Routes> {
  const routes: Routes = {};
  for (const days of [7, 14, 30]) {
    const stats = await f.app.inject({
      url: `/api/plugins/official.memory/recall/stats?days=${days}`,
      headers: { 'x-test-session': 'owner' },
    });
    routes[`/api/plugins/official.memory/recall/stats?days=${days}`] = { status: stats.statusCode, body: stats.json() };
    for (const source of ['all', 'pull', 'push'])
      for (const catId of ['', 'sonnet', 'codex61-sol'])
        await readPages(f, routes, `?days=${days}&source=${source}${catId ? `&catId=${catId}` : ''}`);
  }
  return routes;
}
async function sample(kind: SampleKind) {
  const f = await fixture(kind);
  try {
    return await readRoutes(f);
  } finally {
    await f.close();
  }
}
const kinds: SampleKind[] = ['ready', 'empty', 'error', 'partial', 'pagination'];
const samples = Object.fromEntries(await Promise.all(kinds.map(async (kind) => [kind, await sample(kind)])));
console.log('F321_FIXTURE_JSON=' + JSON.stringify(samples));
