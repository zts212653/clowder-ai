import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { SessionImplementationRegistry } from '../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import {
  claudeV2CatalogRef,
  createClaudeV2CanaryTransport,
} from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-claude-v2-canary.js';
import { claudeNativeProfileArchiveDigest } from '../dist/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-native-profile-transport.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../dist/domains/plugin/index.js';

import { registerRuntimeCatalogRoute } from '../dist/routes/runtime-catalog-route.js';

const archive = process.env.CLOWDER_FIXTURE_CLAUDE_ALPHA9_ARCHIVE;
const command = process.env.CLOWDER_FIXTURE_PINNED_CLAUDE;

test(
  'the exact Claude alpha.9 installation exposes its private model catalog through the Worker',
  { skip: process.platform !== 'win32' || !archive || !command, timeout: 90_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'claude-alpha9-runtime-'));
    const registry = new SessionImplementationRegistry();
    const runtime = createDormantPluginRuntimeComposition({
      projectRoot: root,
      messageStore: new MessageStore(),
      agentSessionImplementations: registry,
      resolveAgentAdapterV2Transport: createClaudeV2CanaryTransport('', {
        owner: 'owned-fixture',
        mcpServerPath: join(root, 'never-used.js'),
      }),
    });
    t.after(() => runtime.shutdown('claude-alpha9-fixture'));
    const { manager } = createPluginManagerRuntimeComposition({
      runtime,
      catalogManifests: [],
      catalogProvider: { snapshot: async () => ({ entries: [], status: 'fresh', checkedAt: 0 }) },
    });
    const digest =
      'sha512-' +
      createHash('sha512')
        .update(await readFile(archive))
        .digest('base64');
    assert.equal(digest, claudeNativeProfileArchiveDigest);
    await manager.install({ source: { kind: 'local-archive', path: archive } });
    const { plugin } = await manager.get(claudeV2CatalogRef.pluginId);
    assert.equal(plugin.packageDigest, digest);
    await manager.setEnabled(claudeV2CatalogRef.pluginId, {
      enabled: true,
      expectedRevision: plugin.lifecycleRevision,
    });
    assert.ok(registry.has(claudeV2CatalogRef));
    assert.match(await runtime.agentAdapters.catalogGeneration(claudeV2CatalogRef), /sha512-/);
    const app = Fastify();
    t.after(() => app.close());
    registerRuntimeCatalogRoute(app, () => runtime.agentAdapters);
    const response = await app.inject({
      method: 'POST',
      url: '/api/cats/runtime-models',
      headers: { 'x-cat-cafe-user': 'owned-fixture' },
      payload: { runtimeId: 'claude', refresh: true },
    });
    assert.equal(response.statusCode, 200, response.body);
    const catalog = response.json();
    assert.equal(catalog.status, 'live', response.body);
    assert.ok(catalog.models.some(({ value }) => value.includes('opus')));
    assert.ok(catalog.models.some(({ value }) => value.includes('sonnet')));
    const current = await manager.get(claudeV2CatalogRef.pluginId);
    await manager.setEnabled(claudeV2CatalogRef.pluginId, {
      enabled: false,
      expectedRevision: current.plugin.lifecycleRevision,
    });
    assert.equal(await runtime.agentAdapters.catalogGeneration(claudeV2CatalogRef), undefined);
    assert.equal(await runtime.agentAdapters.catalog(claudeV2CatalogRef, { cwd: root, command }), undefined);
  },
);
