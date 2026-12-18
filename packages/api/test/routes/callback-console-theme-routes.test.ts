import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { readConsoleThemes } from '../../src/config/user-preferences-console-themes.js';
import { InvocationRegistry } from '../../src/domains/cats/services/agents/invocation/InvocationRegistry.js';
import type { SocketManager } from '../../src/infrastructure/websocket/index.js';
import { registerCallbackAuthHook } from '../../src/routes/callback-auth-prehandler.js';
import { configConsoleThemeRoutes } from '../../src/routes/config-console-themes.js';
import { registerCallbackConsoleThemeRoutes } from '../../src/routes/console-themes/callback-console-theme-routes.js';

const baseline = {
  v: 4,
  pack: 'default',
  readOnly: [{ id: 'sys:1', name: 'System 1', skin: 'default', palette: 'cream' }],
  tabs: ['panel'],
  popups: [],
  tree: {
    key: 'window',
    kids: [
      { key: 'rail', slots: ['rail.top', 'rail.bottom'] },
      { key: 'main', pages: true },
    ],
  },
  slots: {
    'rail.top': { accepts: '*', kids: [] },
    'rail.bottom': { accepts: '*', kids: [{ id: 'docs', title: 'Docs', open: { page: 'docs' } }] },
  },
};

describe('member console theme callbacks', () => {
  const owner = 'theme-owner';
  let app: FastifyInstance;
  let root: string;
  let headers: Record<string, string>;
  const pushed: { user: string; event: string; data: unknown }[] = [];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'callback-console-theme-'));
    process.env.DEFAULT_OWNER_USER_ID = owner;
    const registry = new InvocationRegistry();
    const auth = await registry.create(owner, 'opus', 'thread-1');
    headers = { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken };
    pushed.length = 0;
    const socketManager = {
      emitToUser: (user: string, event: string, data: unknown) => pushed.push({ user, event, data }),
    } as unknown as SocketManager;
    app = Fastify();
    await app.register(configConsoleThemeRoutes, { projectRoot: root });
    await app.register(async (scoped) => {
      registerCallbackAuthHook(scoped, registry);
      registerCallbackConsoleThemeRoutes(scoped, { registry, socketManager, projectRoot: root });
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    delete process.env.DEFAULT_OWNER_USER_ID;
    await rm(root, { recursive: true, force: true });
  });
  const publish = () =>
    app.inject({
      method: 'POST',
      url: '/api/config/console-themes/baseline',
      headers: { 'x-cat-cafe-user': owner },
      payload: { baseline },
    });
  const editDocs = (toSlot: string) =>
    app.inject({
      method: 'POST',
      url: '/api/callbacks/console-theme/edit',
      headers,
      payload: { entryOps: [{ op: 'move', id: 'docs', toSlot }] },
    });

  it('asks for the console first, then edits on the published baseline and pushes the change', async () => {
    const early = await editDocs('rail.top');
    assert.equal(early.statusCode, 409);
    assert.match(early.json().error, /open the console/);

    assert.deepEqual((await publish()).json(), { saved: true });
    assert.deepEqual((await publish()).json(), { saved: false }, 'an unchanged baseline is not rewritten');

    const inspect = await app.inject({ method: 'GET', url: '/api/callbacks/console-theme?section=structure', headers });
    assert.equal(inspect.statusCode, 200, inspect.payload);
    assert.deepEqual(inspect.json().readOnly, [{ id: 'sys:1', name: 'System 1' }]);
    assert.deepEqual(inspect.json().openTargets, ['float', 'rail', 'main']);

    const edit = await editDocs('rail.top');
    assert.equal(edit.statusCode, 200, edit.payload);
    assert.equal(edit.json().created, true);
    const saved = readConsoleThemes(root, owner) as {
      active: string;
      customs: { full: { slots: Record<string, { kids: { id: string }[] }> }; base: { slots: unknown } }[];
    };
    assert.equal(saved.active, edit.json().active);
    assert.deepEqual(
      saved.customs[0].full.slots['rail.top'].kids.map((k) => k.id),
      ['docs'],
    );
    assert.deepEqual(saved.customs[0].base.slots, baseline.slots);
    assert.deepEqual(pushed, [{ user: owner, event: 'console_theme_changed', data: { active: saved.active } }]);

    const back = await app.inject({
      method: 'POST',
      url: '/api/callbacks/console-theme/activate',
      headers,
      payload: { id: 'sys:1' },
    });
    assert.equal(back.statusCode, 200, back.payload);
    assert.equal((readConsoleThemes(root, owner) as { active: string }).active, 'sys:1');
  });

  it('lists and activates a theme package the console published after its catalog arrived late', async () => {
    assert.deepEqual((await publish()).json(), { saved: true });
    const activateLate = () =>
      app.inject({
        method: 'POST',
        url: '/api/callbacks/console-theme/activate',
        headers,
        payload: { id: 'pkg:late' },
      });
    assert.equal((await activateLate()).statusCode, 404);
    const late = { id: 'pkg:late', name: 'Late', skin: 'default', palette: 'cream', theme: 'late' };
    const republished = await app.inject({
      method: 'POST',
      url: '/api/config/console-themes/baseline',
      headers: { 'x-cat-cafe-user': owner },
      payload: { baseline: { ...baseline, readOnly: [...baseline.readOnly, late] } },
    });
    assert.deepEqual(republished.json(), { saved: true });
    const inspect = await app.inject({ method: 'GET', url: '/api/callbacks/console-theme?section=structure', headers });
    assert.ok(
      inspect.json().readOnly.some((t: { id: string }) => t.id === 'pkg:late'),
      inspect.payload,
    );
    const activated = await activateLate();
    assert.equal(activated.statusCode, 200, activated.payload);
    assert.equal((readConsoleThemes(root, owner) as { active: string }).active, 'pkg:late');
  });

  it('does not offer a package that only an older baseline of another package still lists', async () => {
    const gone = { id: 'pkg:gone', name: 'Gone', skin: 'default', palette: 'cream', theme: 'gone' };
    const publishPack = (pack: string, readOnly: unknown[]) =>
      app.inject({
        method: 'POST',
        url: '/api/config/console-themes/baseline',
        headers: { 'x-cat-cafe-user': owner },
        payload: { baseline: { ...baseline, pack, readOnly } },
      });
    // Stored while another package was open, before 'gone' was removed; the current package's baseline is newer.
    assert.equal((await publishPack('other', [...baseline.readOnly, gone])).statusCode, 200);
    assert.equal((await publishPack('default', baseline.readOnly)).statusCode, 200);
    const inspect = await app.inject({ method: 'GET', url: '/api/callbacks/console-theme', headers });
    assert.deepEqual(inspect.json().readOnly, [{ id: 'sys:1', name: 'System 1' }]);
    const activate = await app.inject({
      method: 'POST',
      url: '/api/callbacks/console-theme/activate',
      headers,
      payload: { id: 'pkg:gone' },
    });
    assert.equal(activate.statusCode, 404, activate.payload);
  });

  it('keeps concurrent member edits and switches', async () => {
    await publish();
    const [edit, activate] = await Promise.all([
      editDocs('rail.top'),
      app.inject({ method: 'POST', url: '/api/callbacks/console-theme/activate', headers, payload: { id: 'sys:1' } }),
    ]);
    assert.equal(edit.statusCode, 200, edit.payload);
    assert.equal(activate.statusCode, 200, activate.payload);
    assert.equal((readConsoleThemes(root, owner) as { customs: unknown[] }).customs.length, 1);
  });

  it('reports refusals and rejects unauthenticated calls', async () => {
    await publish();
    const bad = await app.inject({
      method: 'POST',
      url: '/api/callbacks/console-theme/edit',
      headers,
      payload: { entryOps: [{ op: 'open', id: 'docs', target: 'nowhere' }] },
    });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().error, /not a container/);
    assert.equal(readConsoleThemes(root, owner), null);
    const anon = await app.inject({
      method: 'POST',
      url: '/api/callbacks/console-theme/activate',
      payload: { id: 'sys:1' },
    });
    assert.equal(anon.statusCode, 401);
    assert.equal(pushed.length, 0);
  });

  it('accepts a full-size document from the console', async () => {
    const big = { active: 'c1', customs: [{ id: 'c1', name: 'big', full: { note: 'x'.repeat(1_100_000) }, base: {} }] };
    const res = await app.inject({
      method: 'POST',
      url: '/api/config/console-themes',
      headers: { 'x-cat-cafe-user': owner },
      payload: { themes: big },
    });
    assert.equal(res.statusCode, 200);
  });
});
