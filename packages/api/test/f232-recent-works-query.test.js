import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import Fastify from 'fastify';
import { resolveWorksPanelPolicy } from '../../shared/src/deployment-defaults.ts';

const { threadsRoutes } = await import('../dist/routes/threads.js');
const { MessageStore } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');
const { registerWorktrees } = await import('../dist/domains/workspace/workspace-security.js');
const { workspaceRoutes } = await import('../dist/routes/workspace.js');
const AUTH = { 'x-cat-cafe-user': 'alice' };
const T1 = { id: 'T1', title: 'Recent works', createdBy: 'alice' };
const T2 = { id: 'T2', title: 'More works', createdBy: 'alice' };

function fileMessage(id, timestamp, fileName, catId = 'codex') {
  return {
    id,
    catId,
    timestamp,
    contentBlocks: [{ type: 'file', url: `/uploads/${fileName}`, fileName, mimeType: 'application/pdf' }],
  };
}

function imageMessage(id, timestamp, fileName, catId = 'opus') {
  return {
    id,
    catId,
    timestamp,
    extra: {
      rich: {
        blocks: [
          {
            kind: 'media_gallery',
            v: 1,
            id: `gallery-${id}`,
            items: [{ url: `/uploads/${fileName}`, alt: fileName }],
          },
        ],
      },
    },
  };
}

function nonWorks(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `text-${String(index).padStart(4, '0')}`,
    catId: 'opus',
    timestamp: index + 1,
    extra: {
      rich: { blocks: [{ kind: 'diff', v: 1, id: `diff-${index}`, filePath: `src/${index}.ts`, hunks: [] }] },
    },
  }));
}

async function makeApp({
  threads = [],
  threadMessages = {},
  messageReadLog = [],
  artifactWorkLineage,
  withMessageStore = true,
  store,
  workspace = false,
} = {}) {
  const globalMessages = Object.entries(threadMessages)
    .flatMap(([threadId, messages]) =>
      messages.map((message) => ({ userId: 'alice', threadId, mentions: [], ...message })),
    )
    .sort((left, right) => left.timestamp - right.timestamp || left.id.localeCompare(right.id));
  const readPage = (eligible, budget) => {
    const raw = eligible.slice(0, budget);
    const lookahead = eligible[raw.length];
    const oldest = raw.at(-1);
    return {
      messages: [...raw].reverse(),
      scannedCount: raw.length,
      storageRoundTrips: 0,
      exhausted: lookahead === undefined,
      oldestTimelineGroupComplete: !oldest || !lookahead || lookahead.timestamp !== oldest.timestamp,
      ...(oldest ? { nextCursor: { timestamp: oldest.timestamp, id: oldest.id } } : {}),
    };
  };
  const messageStore = store ?? {
    getById: async (id) => globalMessages.find((message) => message.id === id),
    getByThread: async (threadId) => {
      messageReadLog.push({ kind: 'thread', threadId });
      return globalMessages.filter((message) => message.threadId === threadId);
    },
    getByThreadBefore: async () => {
      messageReadLog.push({ kind: 'thread-before' });
      return [];
    },
    getOwnerBeforeBounded: async (userId, timestamp, limit, beforeId, scanLimit) => {
      messageReadLog.push({ kind: 'global-before', timestamp, limit, userId, beforeId, scanLimit });
      const eligible = globalMessages
        .filter(
          (message) =>
            message.timestamp < timestamp ||
            (message.timestamp === timestamp && beforeId !== undefined && message.id < beforeId),
        )
        .sort((left, right) => right.timestamp - left.timestamp || right.id.localeCompare(left.id));
      return readPage(eligible, Math.min(limit, scanLimit));
    },
    getByThreadBeforeBounded: async (threadId, timestamp, limit, _beforeId, userId, scanLimit) => {
      messageReadLog.push({ kind: 'thread-bounded', threadId, userId, limit: scanLimit });
      return readPage(
        globalMessages.filter((message) => message.threadId === threadId && message.timestamp < timestamp).reverse(),
        Math.min(limit, scanLimit),
      );
    },
  };
  const app = Fastify();
  if (workspace) await app.register(workspaceRoutes, {});
  await app.register(threadsRoutes, {
    threadStore: {
      get: async (id) => threads.find((thread) => thread.id === id) ?? null,
      list: async () => threads,
      getThreadMemory: async () => null,
    },
    ...(withMessageStore ? { messageStore } : {}),
    taskStore: { listByThread: async () => [], listByThreadPage: async () => ({ tasks: [] }) },
    artifactWorkLineage: {
      current: artifactWorkLineage ?? { resolve: async ({ artifacts }) => artifacts.map(() => undefined) },
      independent: {
        readRecent: async () => ({ artifacts: [], complete: true }),
        readThread: async () => ({ artifacts: [], snapshot: 'empty' }),
      },
    },
  });
  return app;
}

describe('GET /api/artifacts bounded recent works view (F232 KD-9)', () => {
  let app;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('keeps structured deliveries and human attachments while ignoring body references', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'recent-works-links-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    registerWorktrees([{ id: 'work-delivery', root, branch: 'test', head: 'test' }]);
    const files = [
      ['cited.pdf', '%PDF-1.7'],
      ['report.md', '# Published report'],
      ['example.ts', 'export const result = 42;'],
    ];
    await Promise.all(files.map(([name, body]) => writeFile(join(root, name), body)));
    const workspaceUrl = (name) =>
      '/api/workspace/file/download?' + new URLSearchParams({ worktreeId: 'work-delivery', path: name });
    const delivery = {
      id: 'historical-delivery',
      catId: 'codex',
      timestamp: 2,
      content: [
        `[PDF source](${workspaceUrl('cited.pdf')})`,
        `[broken citation](<${join(root, 'x'.repeat(300) + '.pdf').replaceAll('\\', '/')}>)`,
      ].join('\n\n'),
      extra: {
        rich: {
          blocks: [{ kind: 'file', v: 1, id: 'report', fileName: 'report.md', url: workspaceUrl('report.md') }],
        },
      },
      contentBlocks: [{ type: 'file', fileName: 'example.ts', url: workspaceUrl('example.ts') }],
    };
    app = await makeApp({
      threads: [{ ...T1, projectPath: 'default' }],
      threadMessages: {
        T1: [
          delivery,
          fileMessage('human-material', 3, 'notes.pdf', null),
          imageMessage('human-image', 4, 'screenshot.png', null),
        ],
      },
      workspace: true,
    });
    /* Home is the cat-delivery surface. The works view still lists human attachments, on the material shelf. */
    for (const path of ['/api/artifacts?view=recent-works', '/api/artifacts?view=recent-works&projectId=default']) {
      const response = await app.inject({ url: path, headers: AUTH });
      assert.equal(response.statusCode, 200, response.body);
      const works = response.json().artifacts;
      assert.deepEqual(works.map((work) => work.name).sort(), ['example.ts', 'report.md']);
      assert.ok(works.every((work) => work.sourceMessageId === delivery.id));
      assert.ok(!works.some((work) => work.name === 'cited.pdf'));
    }
    for (const path of [
      '/api/artifacts?view=works&read=pages',
      '/api/artifacts?view=works',
      '/api/threads/T1/artifacts?view=works',
    ]) {
      const response = await app.inject({ url: path, headers: AUTH });
      assert.equal(response.statusCode, 200, response.body);
      const works = response.json().artifacts;
      assert.deepEqual(works.map((work) => work.name).sort(), [
        'example.ts',
        'notes.pdf',
        'report.md',
        'screenshot.png',
      ]);
      assert.deepEqual([...new Set(works.map((work) => work.sourceMessageId))].sort(), [
        'historical-delivery',
        'human-image',
        'human-material',
      ]);
      assert.ok(!works.some((work) => work.name === 'cited.pdf'));
      // Home keeps its works/materials split: cats' deliveries are works, human attachments are materials.
      for (const work of works) {
        assert.equal(work.shelf, work.sourceMessageId === delivery.id ? 'work' : 'material', work.name);
      }
      for (const work of works.filter((candidate) => candidate.sourceMessageId === delivery.id)) {
        const opened = await app.inject({ url: work.url, headers: AUTH });
        assert.equal(opened.statusCode, 200, opened.body);
        assert.equal(opened.body, files.find(([name]) => name === work.name)[1]);
      }
    }
    const classic = await app.inject({ url: '/api/threads/T1/artifacts', headers: AUTH });
    assert.equal(classic.statusCode, 200, classic.body);
    for (const sourceMessageId of ['human-material', 'human-image']) {
      assert.ok(classic.json().artifacts.some((artifact) => artifact.sourceMessageId === sourceMessageId));
    }
  });

  it('admits a delivered HTML page like a file or image and skips approval widgets', async () => {
    app = await makeApp({
      threads: [T1],
      threadMessages: {
        T1: [
          fileMessage('document', 1, 'report.pdf'),
          imageMessage('image', 2, 'chart.png'),
          {
            id: 'page',
            catId: 'codex',
            timestamp: 3,
            extra: {
              rich: {
                blocks: [
                  { kind: 'html_widget', v: 1, id: 'report-page', title: 'Report page', html: '<p>Report</p>' },
                  { kind: 'interactive', v: 1, id: 'approval', title: 'Approval' },
                ],
              },
            },
          },
        ],
      },
    });

    const response = await app.inject({ url: '/api/artifacts?view=recent-works&limit=3', headers: AUTH });
    assert.equal(response.statusCode, 200);
    const { artifacts } = response.json();
    assert.deepEqual(
      artifacts.map(({ type, name }) => [type, name]),
      [
        ['widget', 'Report page'],
        ['image', 'chart.png'],
        ['file', 'report.pdf'],
      ],
    );
    assert.equal(artifacts[0].widgetBlockId, 'report-page');
    assert.equal(artifacts[0].sourceMessageId, 'page');
    const widget = await app.inject({ url: '/api/threads/T1/artifacts/page/blocks/report-page', headers: AUTH });
    assert.equal(widget.statusCode, 200);
    assert.equal(widget.json().block.html, '<p>Report</p>');
  });

  it('bounds home to one scan and finds older deliveries through the catalogue cursor after activity changes', async () => {
    const messageReadLog = [];
    const reactivated = { ...T1, projectPath: 'default', lastActiveAt: 1 };
    app = await makeApp({
      threads: [
        reactivated,
        { ...T2, projectPath: '/other', lastActiveAt: 800 },
        ...Array.from({ length: 32 }, (_, index) => ({
          id: `thread-${index}`,
          createdBy: 'alice',
          projectPath: 'default',
          lastActiveAt: 620 - index,
        })),
      ],
      threadMessages: {
        T1: [fileMessage('old-work', 0, 'delivered.pdf')],
        'thread-0': nonWorks(600),
      },
      messageReadLog,
    });

    for (const scope of ['', '&projectId=default']) {
      messageReadLog.length = 0;
      const url = '/api/artifacts?view=recent-works' + scope;
      const response = await app.inject({ url, headers: AUTH });
      assert.equal(response.statusCode, 200, response.body);
      const first = response.json();
      assert.deepEqual(first.artifacts, []);
      assert.equal(first.complete, false);
      assert.equal(first.nextCursor, undefined);
      assert.equal((await app.inject({ url: url + '&cursor=older', headers: AUTH })).statusCode, 400);
      if (scope) {
        assert.equal(messageReadLog.length, 32);
        assert.equal(
          messageReadLog.reduce((total, read) => total + read.limit, 0),
          512,
        );
        assert.ok(
          messageReadLog.every(
            (read) => read.kind === 'thread-bounded' && [T1.id, T2.id].every((id) => read.threadId !== id),
          ),
        );
      } else {
        assert.equal(
          messageReadLog.reduce((total, read) => total + read.scanLimit, 0),
          512,
        );
      }
    }

    const directory = '/api/artifacts?view=works&read=pages';
    let page = (await app.inject({ url: directory, headers: AUTH })).json();
    assert.equal(page.complete, false);
    assert.ok(page.nextCursor);
    assert.deepEqual(page.artifacts, []);
    reactivated.lastActiveAt = 900;
    const found = [];
    for (let reads = 0; page.nextCursor && reads < 20; reads += 1) {
      const response = await app.inject({
        url: directory + '&cursor=' + encodeURIComponent(page.nextCursor),
        headers: AUTH,
      });
      assert.equal(response.statusCode, 200, response.body);
      page = response.json();
      found.push(...page.artifacts);
    }
    assert.equal(page.complete, true);
    // The works shelf holds only the old delivery; the 600 diff cards stay in the catalogue as materials.
    assert.deepEqual(
      found.filter((item) => item.shelf === 'work').map(({ name, sourceMessageId }) => [name, sourceMessageId]),
      [['delivered.pdf', 'old-work']],
    );
    assert.equal(
      found.filter((item) => item.shelf === 'material').length,
      resolveWorksPanelPolicy() === 'include-human-attachments' ? 0 : 600,
    );
  });

  it('reads the owner-global timeline instead of every thread history and applies the server limit', async () => {
    const messageReadLog = [];
    app = await makeApp({
      threads: [T1, T2],
      threadMessages: {
        T1: [imageMessage('newest', 300, 'screenshot.png')],
        T2: [fileMessage('second', 250, 'report.pdf'), imageMessage('oldest', 200, 'old.png')],
      },
      messageReadLog,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/artifacts?view=recent-works&limit=2',
      headers: AUTH,
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = JSON.parse(res.body);
    assert.deepEqual(
      body.artifacts.map((candidate) => candidate.name),
      ['screenshot.png', 'report.pdf'],
    );
    assert.equal(body.complete, true);
    assert.ok(messageReadLog.some((read) => read.kind === 'global-before'));
    assert.ok(messageReadLog.every((read) => !read.kind.startsWith('thread')));
  });

  it('trims recent works by project before the limit and keeps material out of both queries', async () => {
    const messageReadLog = [];
    app = await makeApp({
      threads: [
        { ...T1, projectPath: '/target' },
        { ...T2, projectPath: 'default' },
      ],
      threadMessages: {
        T1: [
          imageMessage('a', 1, 'target-a.png'),
          imageMessage('b', 2, 'target-b.png'),
          imageMessage('c', 90, 'target-c.png'),
          fileMessage('human-material', 110, 'human-attachment.pdf', null),
        ],
        T2: [
          imageMessage('x', 40, 'other-a.png'),
          imageMessage('y', 101, 'other-b.png'),
          imageMessage('z', 102, 'other-c.png'),
        ],
      },
      messageReadLog,
    });
    const read = (project) => {
      const query = new URLSearchParams({ view: 'recent-works', limit: '3' });
      if (project !== undefined) query.set('projectId', project);
      return app.inject({ method: 'GET', url: `/api/artifacts?${query}`, headers: AUTH });
    };
    const scoped = await read('/target');
    assert.equal(scoped.statusCode, 200, scoped.body);
    assert.deepEqual(
      scoped.json().artifacts.map(({ name, shelf }) => [name, shelf]),
      [
        ['target-c.png', 'work'],
        ['target-b.png', 'work'],
        ['target-a.png', 'work'],
      ],
    );
    assert.equal(scoped.json().total, 3);
    assert.deepEqual(
      (await read('default')).json().artifacts.map((work) => work.name),
      ['other-c.png', 'other-b.png', 'other-a.png'],
    );
    const global = await read();
    assert.equal(global.statusCode, 200, global.body);
    assert.deepEqual(
      global.json().artifacts.map((work) => work.name),
      ['other-c.png', 'other-b.png', 'target-c.png'],
    );
    messageReadLog.length = 0;
    assert.deepEqual((await read('/empty')).json(), {
      artifacts: [],
      total: 0,
      workLineage: 'resolved',
      complete: true,
    });
    assert.deepEqual(messageReadLog, []);
    assert.equal((await read('')).statusCode, 400);
  });

  it('finds a project image behind 600 newer messages in another project using the in-memory store', async () => {
    const store = new MessageStore({ maxMessages: 1024 });
    const append = (threadId, timestamp, extra) =>
      store.append({
        threadId,
        userId: 'alice',
        from: { kind: 'agent', catId: 'opus' },
        timestamp,
        content: 'fixture',
        mentions: [],
        ...(extra ? { extra } : {}),
      });
    append(T1.id, 1, imageMessage('target', 1, 'target.png').extra);
    nonWorks(600).forEach(({ timestamp }) => append(T2.id, timestamp + 1));
    app = await makeApp({
      threads: [
        { ...T1, projectPath: '/target' },
        { ...T2, projectPath: '/other' },
      ],
      store,
    });
    const response = await app.inject({
      method: 'GET',
      url: '/api/artifacts?view=recent-works&projectId=%2Ftarget',
      headers: AUTH,
    });
    const body = response.json();
    assert.equal(response.statusCode, 200);
    assert.deepEqual(
      body.artifacts.map((work) => work.name),
      ['target.png'],
    );
    assert.equal(body.complete, true);
  });

  it('retains a known newer project work and withholds a timestamp group cut by the read budget', async () => {
    const messageReadLog = [];
    app = await makeApp({
      threads: [
        { ...T1, projectPath: '/target' },
        { ...T2, projectPath: '/target' },
      ],
      threadMessages: {
        T1: [
          imageMessage('newer', 101, 'newer.png'),
          imageMessage('tie-work', 100, 'tie-cut.png'),
          ...nonWorks(256).map((message) => ({ ...message, timestamp: 100 })),
        ],
        T2: [imageMessage('other-thread-tie', 100, 'same-time.png')],
      },
      messageReadLog,
    });
    const response = await app.inject({
      method: 'GET',
      url: '/api/artifacts?view=recent-works&projectId=%2Ftarget',
      headers: AUTH,
    });
    const body = response.json();
    assert.equal(response.statusCode, 200);
    assert.deepEqual(
      body.artifacts.map((work) => work.name),
      ['newer.png'],
    );
    assert.equal(body.complete, false);
    assert.equal(messageReadLog.length, 2);
    assert.ok(messageReadLog.every((read) => read.kind === 'thread-bounded' && read.userId === 'alice'));
    assert.equal(
      messageReadLog.reduce((sum, read) => sum + read.limit, 0),
      512,
    );
  });

  it('caps project thread reads, keeps a found work, and reports the result as partial', async () => {
    const messageReadLog = [];
    const threads = Array.from({ length: 33 }, (_, index) => ({
      ...T1,
      id: String(index),
      lastActiveAt: index,
      projectPath: '/target',
    }));
    app = await makeApp({
      threads,
      threadMessages: { 32: [imageMessage('active', 100, 'active.png')] },
      messageReadLog,
    });
    const response = await app.inject({
      method: 'GET',
      url: '/api/artifacts?view=recent-works&projectId=%2Ftarget',
      headers: AUTH,
    });
    const body = response.json();
    assert.equal(response.statusCode, 200);
    assert.equal(body.artifacts[0]?.name, 'active.png');
    assert.equal(body.complete, false);
    assert.deepEqual(
      messageReadLog.map((read) => read.threadId),
      threads
        .slice(1)
        .reverse()
        .map((thread) => thread.id),
    );
  });

  it('caps an artifact-free history and reports unknown rather than verified empty', async () => {
    const messageReadLog = [];
    app = await makeApp({ threads: [T1], threadMessages: { T1: nonWorks(700) }, messageReadLog });

    const res = await app.inject({
      method: 'GET',
      url: '/api/artifacts?view=recent-works&limit=3',
      headers: AUTH,
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = JSON.parse(res.body);
    assert.deepEqual(body.artifacts, []);
    assert.equal(body.complete, false);
    assert.ok(messageReadLog.length > 1);
    assert.ok(messageReadLog.reduce((sum, read) => sum + (read.kind === 'global-before' ? read.limit : 0), 0) < 700);
    assert.ok(messageReadLog.every((read) => !read.kind.startsWith('thread')));
  });

  it('returns found works with complete=false and resolves lineage once for the bounded batch', async () => {
    let lineageCalls = 0;
    app = await makeApp({
      threads: [T1],
      threadMessages: {
        T1: [...nonWorks(700), fileMessage('second', 1_001, 'second.pdf'), imageMessage('newest', 1_002, 'newest.png')],
      },
      artifactWorkLineage: {
        resolve: async ({ artifacts }) => {
          lineageCalls += 1;
          return artifacts.map(() => undefined);
        },
      },
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/artifacts?view=recent-works&limit=3',
      headers: AUTH,
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = JSON.parse(res.body);
    assert.deepEqual(
      body.artifacts.map((candidate) => candidate.name),
      ['newest.png', 'second.pdf'],
    );
    assert.equal(body.complete, false);
    assert.equal(lineageCalls, 1);
  });

  it('distinguishes verified empty history and rejects invalid limits', async () => {
    app = await makeApp({ threads: [T1], threadMessages: { T1: nonWorks(1) } });
    const empty = await app.inject({
      method: 'GET',
      url: '/api/artifacts?view=recent-works&limit=3',
      headers: AUTH,
    });
    assert.equal(empty.statusCode, 200, empty.body);
    assert.equal(JSON.parse(empty.body).complete, true);
    assert.deepEqual(JSON.parse(empty.body).artifacts, []);

    for (const limit of ['0', '13', 'oops']) {
      const invalid = await app.inject({
        method: 'GET',
        url: `/api/artifacts?view=recent-works&limit=${limit}`,
        headers: AUTH,
      });
      assert.equal(invalid.statusCode, 400, `${limit}: ${invalid.body}`);
    }
  });

  it('defaults to three works and rejects unsupported bounded-view query shapes', async () => {
    app = await makeApp({
      threads: [T1],
      threadMessages: {
        T1: Array.from({ length: 5 }, (_, index) => fileMessage(`work-${index}`, index + 1, `work-${index}.pdf`)),
      },
    });
    const defaulted = await app.inject({
      method: 'GET',
      url: '/api/artifacts?view=recent-works',
      headers: AUTH,
    });
    assert.equal(defaulted.statusCode, 200, defaulted.body);
    assert.equal(JSON.parse(defaulted.body).artifacts.length, 3);

    for (const query of ['view=unknown', 'view=recent-works&type=file']) {
      const invalid = await app.inject({ method: 'GET', url: `/api/artifacts?${query}`, headers: AUTH });
      assert.equal(invalid.statusCode, 400, `${query}: ${invalid.body}`);
    }
  });

  it('reports an unavailable message source as incomplete instead of a genuine empty café', async () => {
    app = await makeApp({ threads: [T1], withMessageStore: false });
    const res = await app.inject({
      method: 'GET',
      url: '/api/artifacts?view=recent-works&limit=3',
      headers: AUTH,
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(JSON.parse(res.body).artifacts, []);
    assert.equal(JSON.parse(res.body).complete, false);
  });
});
