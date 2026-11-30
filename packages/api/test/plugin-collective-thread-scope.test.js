import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveServersForCat } from '../dist/config/capabilities/capability-orchestrator.js';
import {
  invocationPluginMcpIssues,
  withInvocationPluginMcpView,
} from '../dist/config/capabilities/invocation-plugin-mcp-view.js';
import { createCollectiveThreadBindingReader } from '../dist/domains/plugin/host-surface/collective-thread-bindings.js';

const PLUGIN_ID = 'official.collective-connector';
const CAPABILITY_IDS = [
  `plugin:${PLUGIN_ID}:collective-native`,
  `plugin:${PLUGIN_ID}:collective-owner-native`,
  `plugin:${PLUGIN_ID}:collective-work-native`,
];

const config = () => ({ version: 2, capabilities: [] });

function entries() {
  return CAPABILITY_IDS.map((capabilityId) => ({
    capabilityId,
    pluginId: PLUGIN_ID,
    installationPolicy: { id: capabilityId, type: 'mcp', source: 'plugin', pluginId: PLUGIN_ID, enabled: true },
    policySourceRef: `plugin-activation:${PLUGIN_ID}-instance:1`,
    server: {
      command: 'node',
      args: ['/collective.mjs'],
      env: {},
      transport: 'stdio',
      workingDir: '/plugins',
    },
    isCurrent: () => true,
  }));
}

async function rootFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'collective-thread-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.cat-cafe'), { recursive: true });
  await writeFile(join(root, '.cat-cafe/capabilities.json'), JSON.stringify(config()));
  return root;
}

function readSurface(root, { threadId, bindings, bindingsPresent = true, catId = 'codex' } = {}) {
  const view = {
    localCapabilityRoot: root,
    entries: entries(),
    ...(bindingsPresent ? { threadBindings: bindings ?? [] } : {}),
  };
  return withInvocationPluginMcpView(
    () => ({
      servers: resolveServersForCat(config(), catId),
      issues: invocationPluginMcpIssues(),
    }),
    view,
    { kind: 'member', projectRoot: root, memberCatId: catId, ...(threadId === undefined ? {} : { threadId }) },
  );
}

const names = (surface) => surface.servers.map((server) => server.name).sort();
const encodedNames = CAPABILITY_IDS.map((id) => id.replaceAll(':', '__')).sort();

test('Collective MCP is exposed only in the thread bound to this member', async (t) => {
  const root = await rootFixture(t);
  const binding = [{ catId: 'codex', threadId: 'thread-bound' }];

  assert.deepEqual(names(readSurface(root, { threadId: 'thread-bound', bindings: binding })), encodedNames);
  const otherThread = readSurface(root, { threadId: 'thread-ordinary', bindings: binding });
  assert.deepEqual(names(otherThread), [], 'ordinary threads get zero Collective injection');
  assert.equal(otherThread.issues.filter((issue) => issue.reasonCode === 'plugin_thread_scope_unavailable').length, 3);

  // Different member in the same thread is not authorized by this binding.
  assert.deepEqual(names(readSurface(root, { threadId: 'thread-bound', bindings: binding, catId: 'opus' })), []);

  // No thread coordinate or no readable projection narrows by default.
  assert.deepEqual(names(readSurface(root, { bindings: binding })), []);
  assert.deepEqual(names(readSurface(root, { threadId: 'thread-bound' })), []);

  // Unbound after revocation.
  assert.deepEqual(names(readSurface(root, { threadId: 'thread-bound', bindings: [] })), []);
});

test('unreadable or malformed binding projections fail closed', async () => {
  const calls = [];
  const operations = {
    async runAction(...args) {
      calls.push(args);
      const result = this.result;
      if (result instanceof Error) throw result;
      return result;
    },
    result: { matched: true, status: 200, body: { data: { bindings: [{ catId: 'codex', threadId: 'T1' }] } } },
  };
  const reader = createCollectiveThreadBindingReader(operations);
  assert.deepEqual(await reader.read({ ownerUserId: 'user-1', catId: 'codex', threadId: 'T1' }), [
    { catId: 'codex', threadId: 'T1' },
  ]);
  assert.deepEqual(calls[0].slice(0, 3), [PLUGIN_ID, 'binding', 'threads']);

  operations.result = { matched: false };
  assert.equal(await reader.read({ ownerUserId: 'user-1', catId: 'codex', threadId: 'T1' }), undefined);
  operations.result = { matched: true, status: 503, body: { data: {} } };
  assert.equal(await reader.read({ ownerUserId: 'user-1', catId: 'codex', threadId: 'T1' }), undefined);
  operations.result = { matched: true, status: 200, body: { data: { bindings: 'nope' } } };
  assert.equal(await reader.read({ ownerUserId: 'user-1', catId: 'codex', threadId: 'T1' }), undefined);
  operations.result = new Error('owner read failed');
  assert.equal(await reader.read({ ownerUserId: 'user-1', catId: 'codex', threadId: 'T1' }), undefined);
});

test('non-Collective plugin MCP is unaffected by thread-scope gating', async (t) => {
  const root = await rootFixture(t);
  const capabilityId = 'plugin:dev.local-music:native';
  const view = {
    localCapabilityRoot: root,
    entries: [
      {
        capabilityId,
        pluginId: 'dev.local-music',
        installationPolicy: {
          id: capabilityId,
          type: 'mcp',
          source: 'plugin',
          pluginId: 'dev.local-music',
          enabled: true,
        },
        policySourceRef: 'plugin-activation:local:1',
        server: { command: 'node', args: ['/music.mjs'], env: {}, transport: 'stdio', workingDir: '/plugins' },
        isCurrent: () => true,
      },
    ],
  };
  const surface = withInvocationPluginMcpView(() => resolveServersForCat(config(), 'codex'), view, {
    kind: 'member',
    projectRoot: root,
    memberCatId: 'codex',
    threadId: 'ordinary',
  });
  assert.deepEqual(
    surface.map((server) => server.name),
    [capabilityId.replaceAll(':', '__')],
    'thread gating must not leak into unrelated plugins',
  );
});
