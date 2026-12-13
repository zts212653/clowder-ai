/**
 * Workspace listing, file contents, git history and edits are the owner's, on this machine (F063).
 *
 * Every route the three plugins register under /api/workspace is collected from Fastify itself, so a
 * route added later is covered without editing this file.
 */

import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';

const { sessionAuthPlugin, sessionRoute } = await import('../dist/infrastructure/session-auth.js');
const { workspaceRoutes } = await import('../dist/routes/workspace.js');
const { workspaceEditRoutes } = await import('../dist/routes/workspace-edit.js');
const { workspaceGitRoutes } = await import('../dist/routes/workspace-git.js');
const { projectsRoutes, setPickDirectoryImpl } = await import('../dist/routes/projects.js');
const { mkdirRoute } = await import('../dist/routes/projects-mkdir.js');
const { projectsBootstrapRoutes } = await import('../dist/routes/projects-bootstrap.js');
// pick-directory opens a native dialog; no test may ever reach it.
setPickDirectoryImpl(async () => ({ status: 'cancelled' }));

// The one route whose credential travels in the URL: a sandboxed preview frame sends no cookie.
const CAPABILITY_ROUTE = '/api/workspace/html-preview/:id/*';
const PROXIED = { 'x-forwarded-for': '203.0.113.9' };
const OWNER_HEADER = { 'x-cat-cafe-user': 'default-user' };

describe('workspace and project-directory routes answer only the local owner', () => {
  let app;
  let foreignRoot;
  let fingerprintReads = 0;
  const routes = [];

  before(async () => {
    foreignRoot = await mkdtemp(join(tmpdir(), 'workspace-owner-gate-'));
    app = Fastify();
    app.addHook('onRoute', (route) => {
      if (!/^\/api\/(workspace|projects)\//.test(route.url)) return;
      for (const method of [route.method].flat()) routes.push({ method, url: route.url });
    });
    await app.register(cookie);
    await app.register(sessionAuthPlugin);
    await app.register(sessionRoute);
    await app.register(workspaceRoutes);
    await app.register(workspaceEditRoutes);
    await app.register(workspaceGitRoutes);
    await app.register(projectsRoutes);
    await app.register(mkdirRoute);
    await app.register(projectsBootstrapRoutes, {
      stateManager: { getState: (projectPath, fingerprint) => ({ projectPath, fingerprint }), snooze: () => {} },
      async getFingerprint() {
        fingerprintReads++;
        return 'current-sha';
      },
      bootstrapService: { bootstrap: async () => ({}) },
      socketManager: { broadcastToRoom: () => {} },
    });
    await app.ready();
  });

  after(async () => {
    await app?.close();
    await rm(foreignRoot, { recursive: true, force: true });
  });

  const gated = () => routes.filter((route) => route.url !== CAPABILITY_ROUTE);
  // These keep their own, stricter check and answer every other caller with their own 401.
  const OWN_401 = new Set(['/api/workspace/navigate', '/api/projects/bootstrap']);

  const call = ({ method, url }, headers) =>
    app.inject({
      method,
      url: url.replace(/:[A-Za-z]+/g, 'x').replace(/\*$/, 'x'),
      headers,
      ...(['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ? { payload: {} } : {}),
    });

  async function notRefusedWith(status, headers) {
    const open = [];
    for (const route of gated()) {
      const expected = OWN_401.has(route.url) ? 401 : status;
      const res = await call(route, headers);
      if (res.statusCode !== expected) open.push(`${route.method} ${route.url} -> ${res.statusCode}`);
    }
    return open;
  }

  async function sessionCookie(headers) {
    const res = await app.inject({ method: 'GET', url: '/api/session', headers });
    const [first] = res.cookies;
    return { userId: res.json().userId, cookie: `${first.name}=${first.value}` };
  }

  it('sees the read, discovery, git and edit routes it is meant to cover', () => {
    const seen = new Set(routes.map((route) => `${route.method} ${route.url}`));
    for (const expected of [
      'GET /api/workspace/worktrees',
      'GET /api/workspace/tree',
      'GET /api/workspace/file',
      'GET /api/workspace/file/raw',
      'POST /api/workspace/search',
      'GET /api/workspace/diff',
      'GET /api/workspace/git-show',
      'POST /api/workspace/edit-session',
      'PUT /api/workspace/file',
      'DELETE /api/workspace/file',
      'POST /api/workspace/upload',
      // directory discovery outside /api/workspace
      'GET /api/projects/browse',
      'GET /api/projects/complete',
      'GET /api/projects/cwd',
      'POST /api/projects/pick-directory',
      'POST /api/projects/mkdir',
    ]) {
      assert.ok(seen.has(expected), expected);
    }
  });

  it('refuses a caller with no identity, including registering a new root', async () => {
    assert.deepEqual(await notRefusedWith(401, {}), []);
    const res = await app.inject({
      method: 'GET',
      url: `/api/workspace/worktrees?repoRoot=${encodeURIComponent(foreignRoot)}`,
    });
    assert.equal(res.statusCode, 401);
  });

  it('refuses the unpaired session a proxied request can mint', async () => {
    const remote = await sessionCookie(PROXIED);
    assert.equal(remote.userId, 'unpaired-user');
    // 403, not 401: renewing the session would only mint another unpaired one.
    assert.deepEqual(await notRefusedWith(403, { cookie: remote.cookie, ...PROXIED }), []);
    // Replaying that cookie directly on loopback does not turn it into the owner.
    assert.deepEqual(await notRefusedWith(403, { cookie: remote.cookie }), []);
  });

  it('refuses a proxied request even when it names the owner', async () => {
    assert.deepEqual(await notRefusedWith(401, { ...OWNER_HEADER, ...PROXIED }), []);
  });

  it('still serves the local owner: browser session or explicit local identity', async () => {
    const local = await sessionCookie({});
    assert.equal(local.userId, 'default-user');
    for (const headers of [{ cookie: local.cookie, origin: 'http://localhost:3001' }, OWNER_HEADER]) {
      const listed = await app.inject({ method: 'GET', url: '/api/workspace/worktrees', headers });
      assert.equal(listed.statusCode, 200);
      const edit = await app.inject({ method: 'POST', url: '/api/workspace/edit-session', headers, payload: {} });
      assert.equal(edit.statusCode, 400);
    }
  });

  it('refuses anything forwarded, even with the owner session, so writes stay direct-local', async () => {
    const local = await sessionCookie({});
    const forwarded = { cookie: local.cookie, 'x-forwarded-for': '127.0.0.1', 'x-forwarded-host': 'localhost:3001' };
    assert.deepEqual(await notRefusedWith(403, forwarded), []);
    const browse = await app.inject({ method: 'GET', url: '/api/projects/browse', headers: OWNER_HEADER });
    assert.equal(browse.statusCode, 200);
  });

  it('refuses the header shape a same-origin Next.js rewrite adds, so a proxied page cannot reach the owner', async () => {
    const local = await sessionCookie({});
    // Next's rewrite proxy (next/dist/server/lib/router-utils/proxy-request.js) forwards the original
    // page host as x-forwarded-host. Treating that header as absent would make every browser behind a
    // web proxy look like a direct loopback peer.
    const rewritten = { cookie: local.cookie, 'x-forwarded-host': 'localhost:3000' };
    assert.deepEqual(await notRefusedWith(403, rewritten), []);
    assert.deepEqual(await notRefusedWith(401, { ...OWNER_HEADER, 'x-forwarded-host': 'localhost:3000' }), []);
  });

  it('awaits the project fingerprint only when the index-state request omits one', async () => {
    const projectPath = await realpath(foreignRoot);
    const url = '/api/projects/index-state?projectPath=' + encodeURIComponent(projectPath);
    const response = await app.inject({ url, headers: OWNER_HEADER });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { projectPath, fingerprint: 'current-sha' });
    const explicit = await app.inject({ url: url + '&fingerprint=explicit-sha', headers: OWNER_HEADER });
    assert.equal(explicit.statusCode, 200);
    assert.deepEqual(explicit.json(), { projectPath, fingerprint: 'explicit-sha' });
    assert.equal(fingerprintReads, 1);
  });

  it('leaves the preview file route to its capability URL', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/workspace/html-preview/unknown/index.html' });
    assert.notEqual(res.statusCode, 401);
  });
});
