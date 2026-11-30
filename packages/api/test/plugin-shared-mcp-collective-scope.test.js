import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertSharedPluginMcpAccess } from '../dist/routes/plugin-shared-mcp-access.js';

const PLUGIN_ID = 'official.collective-connector';
const CAPABILITY_ID = `plugin:${PLUGIN_ID}:collective-native`;
const THREAD_ID = 'thread-bound';

const capability = (withPolicy = false) => ({
  id: CAPABILITY_ID,
  type: 'mcp',
  source: 'plugin',
  pluginId: PLUGIN_ID,
  enabled: true,
  mcpServer: { command: 'node', args: ['/collective.mjs'] },
  ...(withPolicy
    ? {
        installationPolicy: {
          id: CAPABILITY_ID,
          type: 'mcp',
          source: 'plugin',
          pluginId: PLUGIN_ID,
          enabled: true,
        },
        policySourceRef: 'plugin-activation:instance:1',
      }
    : {}),
});

async function rootFixture(t, { persistDeclaration }) {
  const root = await mkdtemp(join(tmpdir(), 'shared-collective-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.cat-cafe'), { recursive: true });
  await writeFile(
    join(root, '.cat-cafe/capabilities.json'),
    JSON.stringify({
      version: 2,
      capabilities: persistDeclaration ? [capability()] : [],
    }),
  );
  return root;
}

function depsFor(root, bindings) {
  return {
    threadStore: {
      get: async (id) => ({ id, createdBy: 'user', projectPath: root }),
    },
    supervisor: {
      resolveMemberMcpView: async () => ({
        localCapabilityRoot: root,
        entries: [
          {
            capabilityId: CAPABILITY_ID,
            pluginId: PLUGIN_ID,
            installationPolicy: capability(true).installationPolicy,
            policySourceRef: 'plugin-activation:instance:1',
            server: { command: 'node', args: ['/collective.mjs'], env: {}, transport: 'stdio', workingDir: '/' },
            isCurrent: () => true,
          },
        ],
        ...(bindings === undefined ? {} : { threadBindings: bindings }),
      }),
    },
    readCollectiveThreadBindings: async () => bindings,
  };
}

function record(root) {
  return {
    invocationId: 'inv-1',
    catId: 'codex',
    userId: 'user',
    threadId: THREAD_ID,
    sharedMcpContext: { capabilityRoot: root, workspaceRoot: root, deploymentId: 'test' },
  };
}

const target = { capabilityId: CAPABILITY_ID, pluginId: PLUGIN_ID };

test('shared HTTP gate honors a persisted declaration but still requires the thread binding', async (t) => {
  const root = await rootFixture(t, { persistDeclaration: true });

  const bound = await assertSharedPluginMcpAccess(
    record(root),
    target,
    depsFor(root, [{ catId: 'codex', threadId: THREAD_ID }]),
  );
  assert.equal(bound, root);

  await assert.rejects(
    assertSharedPluginMcpAccess(record(root), target, depsFor(root, [])),
    (error) => /unavailable/i.test(error.message),
    'a persisted declaration must not bypass the thread gate',
  );
  await assert.rejects(
    assertSharedPluginMcpAccess(record(root), target, depsFor(root, undefined)),
    (error) => /unavailable/i.test(error.message),
    'unreadable bindings narrow by default',
  );
});

test('shared HTTP gate allows a bound thread when the target comes from the local activation projection', async (t) => {
  const root = await rootFixture(t, { persistDeclaration: false });

  const bound = await assertSharedPluginMcpAccess(
    record(root),
    target,
    depsFor(root, [{ catId: 'codex', threadId: THREAD_ID }]),
  );
  assert.equal(bound, root, 'a bound thread must not be rejected just because the declaration is local-only');

  await assert.rejects(assertSharedPluginMcpAccess(record(root), target, depsFor(root, [])), (error) =>
    /unavailable/i.test(error.message),
  );
});
