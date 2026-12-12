import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { c } from 'tar';
import { createRuntime } from '../src/plugins/index.mjs';
import { digest } from '../src/plugins/package.mjs';
import { readPanels } from '../src/plugins/panels.mjs';

// Synthetic, deliberately unrelated names. Real package admission belongs to the post-freeze run.
const routes = [
  { type: 'webhook', path: 'page', methods: ['GET'], action: { method: 'open' } },
  { type: 'webhook', path: 'badge', methods: ['GET'], action: { method: 'open' } },
  { type: 'webhook', path: 'note/update', methods: ['POST'], action: { method: 'update' } },
];
function declaration() {
  return {
    ns: 'workroom',
    inserts: [
      { id: 'left', anchor: 'chat.composer.tools', at: 'inside',
        node: { title: 't:workroom.work', open: { node: 'workroom.page', as: 'beside', anchor: 'panel' } } },
      { id: 'top', anchor: 'inbox', at: 'before',
        node: { title: 't:workroom.form.title', open: { node: 'workroom.modal', as: 'float' },
          activity: '@incoming.badge', sources: { incoming: 'unread' } } },
    ],
    views: {
      'workroom.page': { page: 'full', blocks: [{ type: 'view', id: 'workroom.frame' }] },
      'workroom.frame': { type: 'frame', html: { request: 'screen' } },
      'workroom.modal': { type: 'frame', popup: 'dialog', html: { request: 'screen' } },
    },
    popups: { dialog: { at: 'center', focus: true } },
    requests: {
      screen: { path: 'page', query: { threadId: 'host:currentThread.id' } },
      unread: { path: 'badge', refreshMs: 5000 },
    },
  };
}

function bundle(folder, doc) {
  const root = join(folder, 'console');
  mkdirSync(join(root, 'i18n'), { recursive: true });
  writeFileSync(join(root, 'pdl.yaml'), JSON.stringify(doc));
  writeFileSync(join(root, 'i18n/zh.yaml'), 'work: 工作\nform: { title: 清单 }');
  writeFileSync(join(root, 'i18n/en.yaml'), 'work: Work\nform: { title: Items }');
}

test('C07 PDL namespace, translations, placement, declared routes and bindings fail closed', () => {
  const folder = mkdtempSync(join(tmpdir(), 'pdl-boundary-'));
  assert.deepEqual(readPanels(folder, routes), []);
  bundle(folder, declaration());
  const [side, dialog] = readPanels(folder, routes);
  assert.deepEqual(side.labels, { zh: '工作', en: 'Work' });
  assert.deepEqual(dialog.labels, { zh: '清单', en: 'Items' });
  assert.equal(side.placement, 'beside');
  assert.equal(side.query.threadId, 'host:currentThread.id');
  assert.equal(dialog.placement, 'center');
  assert.equal(dialog.activity.refreshMs, 5000);
  for (const [issue, mutate] of [
    ['open', d => d.inserts[0].node = null],
    ['anchor', d => d.inserts[1].anchor = 'admin'],
    ['insert ID', d => d.inserts[1].id = 'left'],
    ['translation', d => d.inserts[1].node.title = 't:workroom.form.other'],
    ['view namespace', d => d.inserts[0].node.open.node = 'foreign.panel'],
    ['page blocks', d => d.views['workroom.page'].blocks = []],
    ['frame', d => d.views['workroom.frame'].html.src = 'external'],
    ['placement', d => d.popups.dialog.at = 'trigger'],
    ['route', d => d.requests.screen.path = 'admin'],
    ['query', d => d.requests.screen.query.threadId = 'foreign'],
    ['refresh', d => d.requests.unread.refreshMs = 1],
  ]) {
    const doc = declaration();
    mutate(doc);
    bundle(folder, doc);
    assert.throws(() => readPanels(folder, routes), { status: 422, message: new RegExp(issue) });
  }
  writeFileSync(join(folder, 'console/pdl.yaml'), 'ns: [incomplete');
  assert.throws(() => readPanels(folder, routes), { status: 422, message: /YAML/ });
});

function pack(root, doc = declaration(), version = '1.0.0') {
  const dir = mkdtempSync(join(root, 'source-'));
  const folder = join(dir, 'package');
  bundle(folder, doc);
  const id = 'example.workroom';
  const body = { pluginId: id, version, name: 'Workroom', contractVersion: '0.4.0-candidate.0',
    runtime: { transport: 'builtin', entrypoint: 'entry.mjs' },
    contributions: [...routes, { type: 'tool', name: 'identify', action: { method: 'identify' } }] };
  writeFileSync(join(folder, 'plugin.yaml'), JSON.stringify(body));
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ version }));
  writeFileSync(join(folder, 'entry.mjs'), [
    "import { Readable } from 'node:stream';",
    'export default { create() { return { start(host) { return { actions: {',
    '  async open({ request }, _, owner) {',
    '    await owner.assertCurrent();',
    '    return { status: 200, body: JSON.stringify(await host.threads.list()) };',
    '  },',
    '  async update({ request }, _, owner) {',
    '    await owner.assertCurrent();',
    '    if (!owner.requestIdentity.requestId) throw Error("Missing identity");',
    '    const value = await host.storage.compareAndSet("key", null, request.body.payload);',
    '    return { status: 200, body: Readable.from([JSON.stringify(value)]) };',
    '  },',
    '  async identify(_, caller) {',
    '    await caller.assertCurrent();',
    '    return { member: caller.catId, trigger: await host.messaging.get(caller.originTriggerMessageId) };',
    '  },',
    '} }; } }; } };',
  ].join('\n'));
  const file = join(dir, 'fixture.tgz');
  c({ file, cwd: dir, sync: true, portable: true, gzip: true }, ['package']);
  return [file, { id, version, sha256: digest(readFileSync(file)) }];
}

test('C01/C07/C08 scoped requests, revocation during an action, named tools, failed upgrade and withdrawal', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bound-panels-'));
  const [file, expected] = pack(root);
  const { id, sha256 } = expected;
  let credits = Infinity;
  const snapshot = (user, thread, access) => {
    if (--credits < 0 || thread !== 'mine' || user !== 'owner' && (user !== 'reader' || access !== 'read')) {
      throw Object.assign(Error('Scope violation'), { status: 403 });
    }
    return {
      id: 'mine', name: 'Thread',
      members: [{ id: 'op', provider: 'local-tool', carrier: 'mcp' }, { id: 'ai', provider: 'assistant', carrier: 'cli' }],
      messages: [{ id: 'source', role: 'user', text: 'action', userId: 'owner' },
        { id: 'foreign', role: 'user', text: 'outside', userId: 'other' }],
    };
  };
  const runtime = await createRuntime({ root, snapshot });
  t.after(() => runtime.close());
  assert.equal((await runtime.install(file, expected)).state, 'running');
  const get = { method: 'GET', path: 'page', query: { threadId: 'mine' }, sha256 };
  const post = { method: 'POST', path: 'note/update', body: { threadId: 'mine', payload: 'new' }, sha256 };
  const call = (req, user = 'owner') => runtime.webhook(user, id, req);
  assert.deepEqual(runtime.panels().map(p => [p.insertId, p.path, p.placement]),
    [['left', 'page', 'beside'], ['top', 'page', 'center']]);
  assert.deepEqual(JSON.parse((await call(get, 'reader')).body), [{ id: 'mine', title: 'Thread' }]);
  await assert.rejects(call(post, 'reader'), { status: 403 });
  await assert.rejects(call({ ...get, query: { threadId: 'foreign' } }), { status: 403 });
  await assert.rejects(call({ ...get, query: {} }), { status: 403 });
  await assert.rejects(call({ ...get, sha256: 'stale' }), { status: 409 });
  await assert.rejects(call({ ...get, path: 'admin' }), { status: 404 });
  credits = 3;
  await assert.rejects(call(post), { status: 403 });
  credits = Infinity;
  assert.deepEqual(JSON.parse((await call(post)).body), { applied: true, revision: 1 });
  const command = { threadId: 'mine', memberId: 'op', originTriggerMessageId: 'source', name: 'identify' };
  const identify = overrides => runtime.callTool('owner', { ...command, ...overrides });
  assert.equal((await identify({ args: { userId: 'other' } })).trigger.userId, 'owner');
  await assert.rejects(identify({ memberId: 'ai' }), { status: 403 });
  await assert.rejects(identify({ originTriggerMessageId: 'foreign' }), { status: 403 });
  await assert.rejects(identify({ threadId: 'foreign' }), { status: 403 });
  await assert.rejects(identify({ name: 'unknown' }), { status: 404 });
  const broken = declaration();
  broken.requests.screen.path = 'missing';
  await assert.rejects(runtime.install(...pack(root, broken, '1.1.0')), { status: 422 });
  assert.equal((await call(get)).status, 200);
  await runtime.disable(id);
  assert.deepEqual([runtime.panels(), runtime.tools()], [[], []]);
  await assert.rejects(call(get), { status: 404 });
  await assert.rejects(identify({}), { status: 404 });
});
