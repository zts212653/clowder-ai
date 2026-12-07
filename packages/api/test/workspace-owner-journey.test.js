import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { EventAuditLog } from '../dist/domains/cats/services/orchestration/EventAuditLog.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { ConciergeThreadService } from '../dist/domains/concierge/ConciergeThreadService.js';
import { sessionAuthPlugin, sessionRoute } from '../dist/infrastructure/session-auth.js';
import { projectsRoutes, setPickDirectoryImpl } from '../dist/routes/projects.js';
import { threadsRoutes } from '../dist/routes/threads.js';
import { workspaceRoutes } from '../dist/routes/workspace.js';
import { workspaceEditRoutes } from '../dist/routes/workspace-edit.js';
import { workspaceGitRoutes } from '../dist/routes/workspace-git.js';

const { createDesktopWebGateway } = createRequire(import.meta.url)('../../../desktop/runtime-web-server.js');

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workspace-owner-journey-')));
  const prior = process.env.CAT_CAFE_WORKSPACE_ROOT;
  process.env.CAT_CAFE_WORKSPACE_ROOT = root;
  const app = Fastify();
  t.after(async () => {
    await app.close();
    if (prior === undefined) delete process.env.CAT_CAFE_WORKSPACE_ROOT;
    else process.env.CAT_CAFE_WORKSPACE_ROOT = prior;
    await rm(root, { recursive: true, force: true });
  });
  execFileSync('git', ['init', '--quiet', root]);
  await writeFile(join(root, 'notes.md'), 'workspace fixture original\n');
  await writeFile(
    join(root, 'image.png'),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
      'base64',
    ),
  );
  execFileSync('git', ['-C', root, 'add', 'notes.md', 'image.png']);
  execFileSync('git', [
    '-C',
    root,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '-qm',
    'Synthetic fixture',
  ]);
  const threadStore = new ThreadStore();
  setPickDirectoryImpl(async () => ({ status: 'cancelled' }));
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute);
  await app.register(workspaceRoutes, { auditLog: new EventAuditLog({ auditDir: join(root, 'audit') }), threadStore });
  await app.register(workspaceEditRoutes);
  await app.register(workspaceGitRoutes);
  await app.register(projectsRoutes);
  await app.register(threadsRoutes, {
    threadStore,
    conciergeThreadService: new ConciergeThreadService({ threadStore }),
  });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const request = async (path, headers = {}, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(address + path, {
      method,
      headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return response;
  };
  return { app, root, address, request };
}

async function ownerHeaders(request) {
  const response = await request('/api/session');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).userId, 'default-user');
  return { cookie: response.headers.get('set-cookie').split(';')[0], origin: 'http://localhost:3133' };
}

test('the local owner can browse, preview, search and save through real HTTP while remote chat remains available', async (t) => {
  const { root, request } = await fixture(t);
  const headers = await ownerHeaders(request);
  const listing = await request(`/api/workspace/worktrees?repoRoot=${encodeURIComponent(root)}`, headers);
  assert.equal(listing.status, 200);
  const entries = (await listing.json()).worktrees;
  const worktree = entries.find((entry) => entry.resolvedRoot === root || entry.root === root);
  assert.ok(worktree);
  const query = new URLSearchParams({ worktreeId: worktree.id, path: 'notes.md' });
  const tree = await request(`/api/workspace/tree?worktreeId=${encodeURIComponent(worktree.id)}`, headers);
  assert.equal(tree.status, 200);
  assert.ok((await tree.json()).tree.some((file) => file.path === 'notes.md'));
  const preview = await request(`/api/workspace/file?${query}`, headers);
  assert.equal(preview.status, 200);
  const original = await preview.json();
  assert.equal(original.content, 'workspace fixture original\n');
  const image = await request(
    `/api/workspace/file/raw?${new URLSearchParams({ worktreeId: worktree.id, path: 'image.png' })}`,
    headers,
  );
  assert.equal(image.status, 200);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), await readFile(join(root, 'image.png')));
  const search = await request('/api/workspace/search', headers, {
    worktreeId: worktree.id,
    query: 'workspace fixture',
  });
  assert.equal(search.status, 200);
  assert.ok((await search.json()).results.some((result) => result.path === 'notes.md'));
  const edit = await request('/api/workspace/edit-session', headers, { worktreeId: worktree.id });
  assert.equal(edit.status, 200);
  const saved = await request(
    '/api/workspace/file',
    headers,
    {
      worktreeId: worktree.id,
      path: 'notes.md',
      content: 'workspace fixture saved\n',
      baseSha256: original.sha256,
      editSessionToken: (await edit.json()).token,
    },
    'PUT',
  );
  assert.equal(saved.status, 200);
  const reopened = await request(`/api/workspace/file?${query}`, headers);
  assert.equal((await reopened.json()).content, 'workspace fixture saved\n');
  assert.equal(await readFile(join(root, 'notes.md'), 'utf8'), 'workspace fixture saved\n');
  const diff = await request(`/api/workspace/diff?worktreeId=${encodeURIComponent(worktree.id)}`, headers);
  assert.equal(diff.status, 200);
  assert.match((await diff.json()).diff, /workspace fixture saved/);
  assert.equal((await request(`/api/projects/browse?path=${encodeURIComponent(root)}`, headers)).status, 200);
  assert.equal((await request('/api/projects/pick-directory', headers, {})).status, 204);
  const forwarded = { 'x-forwarded-for': '192.0.2.50' };
  const remote = await request('/api/session', forwarded);
  assert.equal((await remote.json()).userId, 'unpaired-user');
  const remoteHeaders = { ...forwarded, cookie: remote.headers.get('set-cookie').split(';')[0] };
  assert.equal((await request(`/api/workspace/file?${query}`, remoteHeaders)).status, 403);
  assert.equal((await request(`/api/workspace/file?${query}`, { ...headers, ...forwarded })).status, 403);
  const chat = await request('/api/threads', remoteHeaders, { title: 'Synthetic remote chat', projectPath: root });
  assert.equal(chat.status, 201);
  const thread = await chat.json();
  assert.equal(thread.createdBy, 'unpaired-user');
  const readback = await request(`/api/threads/${thread.id}`, remoteHeaders);
  assert.equal(readback.status, 200);
  assert.equal((await readback.json()).title, 'Synthetic remote chat');
});

test('the actual desktop gateway keeps a remote peer non-owner without changing local chat/session access', async (t) => {
  const { app } = await fixture(t);
  const gateway = createDesktopWebGateway((_request, response) => response.end('page'), app.server.address().port);
  gateway.on('connection', (socket) => Object.defineProperty(socket, 'remoteAddress', { value: '192.0.2.51' }));
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => gateway.close(resolve)));
  const address = `http://127.0.0.1:${gateway.address().port}`;
  const remote = await fetch(`${address}/api/session`);
  assert.equal(remote.status, 200);
  assert.equal((await remote.json()).userId, 'unpaired-user');
  const response = await fetch(`${address}/api/workspace/worktrees`, {
    headers: { cookie: remote.headers.get('set-cookie').split(';')[0] },
  });
  assert.equal(response.status, 403);
});
