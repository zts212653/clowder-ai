import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createCatId } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { EventAuditLog } from '../../dist/domains/cats/services/orchestration/EventAuditLog.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { TaskStore } from '../../dist/domains/cats/services/stores/ports/TaskStore.js';
import { ThreadStore } from '../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { threadsRoutes } from '../../dist/routes/threads.js';
import { workspaceRoutes } from '../../dist/routes/workspace.js';
import { asLocalOwner } from '../helpers/workspace-owner.js';

test('workspace deliveries keep one readable source across the file tree, thread and paged Works after reopening', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'work-deliveries-')));
  const previous = process.env.CAT_CAFE_WORKSPACE_ROOT;
  process.env.CAT_CAFE_WORKSPACE_ROOT = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CAT_CAFE_WORKSPACE_ROOT;
    else process.env.CAT_CAFE_WORKSPACE_ROOT = previous;
  });
  const owner = 'operator';
  const headers = { 'x-cat-cafe-user': owner };
  const threadStore = new ThreadStore();
  const messageStore = new MessageStore();
  const thread = threadStore.create(owner, 'Deliveries', root);
  const expected = new Map();
  const files = {
    html: '<!doctype html><title>Test</title>',
    md: '# Test',
    docx: await readFile(
      new URL('../../../web/test/browser/fixtures/f309-complex-chinese-chart.docx', import.meta.url),
    ),
    png: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2FoAAAAASUVORK5CYII=',
      'base64',
    ),
  };
  for (const origin of ['chat', 'tool', 'command', 'handoff']) {
    for (const [extension, content] of Object.entries(files)) {
      const name = `${origin} sample.${extension}`;
      expected.set(name, Buffer.from(content));
      await writeFile(join(root, name), content);
    }
  }

  const triggers = new Map();
  function requestId(origin, handoff) {
    if ((handoff || origin === 'command') && !triggers.has(origin)) {
      triggers.set(
        origin,
        messageStore.append({
          userId: owner,
          threadId: thread.id,
          from: handoff ? { kind: 'agent', catId: createCatId('codex') } : { kind: 'user', userId: owner },
          timestamp: Date.now(),
          content: handoff ? '@opus Please publish these files' : '/publish',
          mentions: [createCatId(handoff ? 'opus' : 'codex')],
        }).id,
      );
    }
    return triggers.get(origin);
  }

  function deliver(name, worktreeId) {
    const [origin] = name.split(' ');
    const url = `/api/workspace/file/download?${new URLSearchParams({ worktreeId, path: name })}`;
    const href = origin === 'chat' ? pathToFileURL(join(root, name)).href : url;
    const handoff = origin === 'handoff';
    messageStore.append({
      userId: owner,
      threadId: thread.id,
      from: { kind: 'agent', catId: createCatId(handoff ? 'opus' : 'codex') },
      timestamp: Date.now(),
      mentions: handoff ? [createCatId('codex')] : [],
      replyTo: requestId(origin, handoff),
      content: origin === 'tool' ? '' : `[${name}](${href})`,
      ...(origin === 'tool' && {
        extra: { rich: { v: 1, blocks: [{ kind: 'file', v: 1, id: 'result', fileName: name, url }] } },
      }),
    });
  }

  async function verifyCatalogue(route, get, worktreeId) {
    const { artifacts } = (await get(route)).json();
    assert.deepEqual(artifacts.map((entry) => entry.name).sort(), [...expected.keys()].sort(), route);
    for (const item of artifacts) {
      assert.ok(item.sourceMessageId);
      const original = await messageStore.getById(item.sourceMessageId);
      assert.ok(original);
      const [origin] = item.name.split(' ');
      if (origin === 'handoff' || origin === 'command') assert.ok(original.replyTo);
      if (origin === 'tool') assert.equal(original.extra.rich.blocks[0].url, item.url);
      const source = new URLSearchParams(item.url.split('?')[1]);
      assert.equal(source.get('worktreeId'), worktreeId);
      assert.equal(source.get('path'), item.name);
      const file = await get(item.url);
      assert.deepEqual(file.rawPayload, expected.get(item.name), item.name);
    }
  }

  for (const reopening of [false, true]) {
    const app = asLocalOwner(Fastify());
    await app.register(workspaceRoutes, { auditLog: new EventAuditLog({ auditDir: join(root, 'audit') }) });
    await app.register(threadsRoutes, { threadStore, messageStore, taskStore: new TaskStore() });
    await app.ready();
    const get = async (url) => {
      const reply = await app.inject({ method: 'GET', url, headers });
      assert.equal(reply.statusCode, 200, `${url} ${reply.statusCode}`);
      return reply;
    };
    const resolved = await app.inject({
      method: 'POST',
      url: '/api/workspace/resolve-file-source',
      headers,
      payload: { selectedRoot: root, path: 'chat sample.html' },
    });
    assert.equal(resolved.statusCode, 200, resolved.body);
    const { worktreeId } = resolved.json();
    const tree = (await get(`/api/workspace/tree?${new URLSearchParams({ worktreeId })}`)).json().tree;
    for (const name of expected.keys()) {
      assert.ok(
        tree.some((node) => node.name === name),
        name,
      );
      const absolute = await app.inject({
        method: 'POST',
        url: '/api/workspace/resolve-file-source',
        headers,
        payload: { path: join(root, name) },
      });
      assert.equal(absolute.statusCode, 200, absolute.body);
      assert.equal(absolute.json().worktreeId, worktreeId);
      assert.equal(absolute.json().path, name);
      if (reopening) continue;
      deliver(name, worktreeId);
    }
    for (const route of [`/api/threads/${thread.id}/artifacts?view=works`, '/api/artifacts?view=works&read=pages']) {
      await verifyCatalogue(route, get, worktreeId);
    }
    await app.close();
  }
});
