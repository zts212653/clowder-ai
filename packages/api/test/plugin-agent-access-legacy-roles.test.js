import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AGENT_ACCESS_PLUGIN_ID, agentAccessRoleCardsSchema } from '@clowder-ai/agent-contract';
import { validateManifest } from '@clowder-ai/plugin-contract';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import {
  withPluginOwnerRequest,
  withPluginOwnerWebhook,
} from '../dist/domains/plugin/carrier/plugin-owner-request-context.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../dist/domains/plugin/index.js';
import {
  OFFICIAL_BUNDLED_CATALOG_ENTRIES,
  OFFICIAL_BUNDLED_MANIFESTS,
} from '../dist/domains/plugin/official-catalog.js';

test('the verified bundled Agent Access Worker edits roles only in the active owner request', async (t) => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'legacy-role-worker-'));
  const template = join(projectRoot, 'cat-template.json');
  const catalog = join(projectRoot, '.cat-cafe', 'cat-catalog.json');
  await writeFile(template, JSON.stringify({ version: 1, breeds: [], roleTemplates: [] }));
  const beforeRoot = process.env.CAT_CAFE_CONFIG_ROOT;
  const beforeTemplate = process.env.CAT_TEMPLATE_PATH;
  process.env.CAT_CAFE_CONFIG_ROOT = projectRoot;
  process.env.CAT_TEMPLATE_PATH = template;
  const runtime = createDormantPluginRuntimeComposition({
    projectRoot,
    messageStore: new MessageStore(),
    contract: { manifestContractRange: '0.4.0-candidate.0', validateManifest },
  });
  t.after(async () => {
    await runtime.shutdown();
    if (beforeRoot === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
    else process.env.CAT_CAFE_CONFIG_ROOT = beforeRoot;
    if (beforeTemplate === undefined) delete process.env.CAT_TEMPLATE_PATH;
    else process.env.CAT_TEMPLATE_PATH = beforeTemplate;
  });
  const entry = OFFICIAL_BUNDLED_CATALOG_ENTRIES.find(({ pluginId }) => pluginId === AGENT_ACCESS_PLUGIN_ID);
  assert.ok(entry);
  const { manager } = createPluginManagerRuntimeComposition({
    runtime,
    catalogManifests: OFFICIAL_BUNDLED_MANIFESTS,
    catalogProvider: { snapshot: async () => ({ entries: [entry], status: 'fresh', checkedAt: Date.now() }) },
  });
  const authority = () => runtime.inventoryStore.readCurrentAuthority(AGENT_ACCESS_PLUGIN_ID);
  const setEnabled = async (enabled) => {
    const { instance } = await authority();
    await manager.setEnabled(AGENT_ACCESS_PLUGIN_ID, { enabled, expectedRevision: instance.lifecycleRevision });
  };
  const invoke = (id, method, params, operation = 'read', signal = t.signal) =>
    withPluginOwnerRequest(
      { pluginId: AGENT_ACCESS_PLUGIN_ID, contributionId: method, userId: 'fixture-owner', operation, signal },
      () =>
        withPluginOwnerWebhook(
          AGENT_ACCESS_PLUGIN_ID,
          method,
          id,
          false,
          () => {},
          () => runtime.supervisor.attemptInvoke(id, method, params),
        ),
    );
  const value = async (...args) => {
    const outcome = await invoke(...args);
    if (outcome.status !== 'returned') throw outcome.error;
    return outcome.value;
  };
  const readRoles = async (id) => agentAccessRoleCardsSchema.parse(await value(id, 'readRoles', {}));
  await manager.install({
    source: { kind: 'catalog', catalogId: 'agent-access' },
    expectedVersion: entry.version,
    expectedDigest: entry.packageDigest,
  });
  const { instance: installed, packageRecord } = await authority();
  assert.equal(packageRecord.packageDigest, entry.packageDigest);
  assert.equal(packageRecord.provenance.kind, 'catalog');
  const id = installed.pluginInstanceId;
  assert.equal((await invoke(id, 'readRoles', {})).status, 'failed');
  await setEnabled(true);
  assert.equal((await authority()).instance.runtimeState, 'healthy');
  assert.equal((await runtime.supervisor.attemptInvoke(id, 'readRoles', {})).status, 'failed');
  assert.deepEqual(await readRoles(id), []);
  await assert.rejects(readFile(catalog), { code: 'ENOENT' });

  const create = {
    kind: 'create',
    input: {
      catId: 'legacy-role-fixture',
      name: 'Legacy role',
      avatar: '/avatars/default.png',
      mcpSupport: false,
      displayName: 'Legacy role',
      color: { primary: '#123456', secondary: '#abcdef' },
      mentionPatterns: ['@legacy-role-fixture'],
      roleDescription: 'Keep original restrictions',
      restrictions: ['fixture-restricted'],
      clientId: 'kimi',
      defaultModel: '',
      configurationSource: 'native_tool',
    },
  };
  assert.equal((await invoke(id, 'writeRole', create)).status, 'failed');
  await assert.rejects(readFile(catalog), { code: 'ENOENT' });
  assert.deepEqual(await value(id, 'writeRole', create, 'write'), { status: 'committed', catId: create.input.catId });
  const [original] = await readRoles(id);
  const update = {
    kind: 'update',
    catId: original.id,
    expectedRevision: original.configurationRevision,
    patch: { displayName: 'Retained role' },
  };
  const outcomes = await Promise.all([
    value(id, 'writeRole', update, 'write'),
    value(id, 'writeRole', { ...update, patch: { displayName: 'Another draft' } }, 'write'),
  ]);
  assert.deepEqual(outcomes.map(({ status }) => status).sort(), ['committed', 'conflict']);
  const beforeDisable = await readFile(catalog);
  await setEnabled(false);
  assert.equal((await invoke(id, 'writeRole', update, 'write')).status, 'failed');
  assert.deepEqual(await readFile(catalog), beforeDisable);
  await setEnabled(true);
  const { instance: enabled } = await authority();
  assert.equal(enabled.pluginInstanceId, id);
  const [current] = await readRoles(id);
  assert.notEqual(current.configurationRevision, original.configurationRevision);
  assert.equal(current.roleDescription, original.roleDescription);
  assert.deepEqual(current.restrictions, original.restrictions);

  const aborted = AbortSignal.abort();
  const deletion = { kind: 'delete', catId: current.id, expectedRevision: current.configurationRevision };
  await assert.rejects(invoke(id, 'writeRole', deletion, 'write', aborted), /no longer current/);
  assert.deepEqual(await readFile(catalog), beforeDisable);
  assert.deepEqual(await value(id, 'writeRole', deletion, 'write'), { status: 'committed', catId: current.id });
  assert.deepEqual(await readRoles(id), []);
});
