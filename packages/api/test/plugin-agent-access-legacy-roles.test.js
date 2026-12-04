import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { AGENT_ACCESS_PLUGIN_ID, agentAccessRoleCardsSchema } from '@clowder-ai/agent-contract';
import { validateManifest } from '@clowder-ai/plugin-contract';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { createAgentAccessCodexAppServerNotificationProjection } from '../dist/domains/plugin/agent-access/codex-appserver.js';
import {
  withPluginOwnerRequest,
  withPluginOwnerWebhook,
} from '../dist/domains/plugin/carrier/plugin-owner-request-context.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../dist/domains/plugin/index.js';
import { prepareHostInitialPlugins } from '../dist/domains/plugin/manager/initial-plugin-installation.js';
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
  const catalogProvider = { snapshot: async () => ({ entries: [entry], status: 'fresh', checkedAt: Date.now() }) };
  const managerRuntime = createPluginManagerRuntimeComposition({
    runtime,
    catalogManifests: OFFICIAL_BUNDLED_MANIFESTS,
    catalogProvider,
  });
  const { manager } = managerRuntime;
  const prepareDefault = () =>
    prepareHostInitialPlugins({
      hostListening: Promise.resolve(),
      signal: t.signal,
      runtime,
      managerRuntime,
      catalog: {
        snapshot: async () => {
          throw new Error('fixture is offline');
        },
      },
      bundledDefault: entry,
      loadSelection: async () => {
        throw new Error('fixture is offline');
      },
      onFailure(pluginId, error) {
        assert.equal(pluginId, 'initial-plugins', String(error));
      },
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
  const prepared = await prepareDefault();
  const { instance: installed, packageRecord } = await authority();
  assert.equal(packageRecord.packageDigest, entry.packageDigest);
  assert.equal(packageRecord.provenance.kind, 'catalog');
  const id = installed.pluginInstanceId;
  assert.equal((await invoke(id, 'readRoles', {})).status, 'failed');
  await prepared.activate();
  assert.equal((await authority()).instance.runtimeState, 'healthy');
  const loadProjection = createAgentAccessCodexAppServerNotificationProjection(
    runtime.inventoryStore,
    runtime.supervisor,
  );
  const projection = await loadProjection();
  assert.equal(projection?.aliases.get('item/agent_message_delta'), 'item/agentMessage/delta');
  assert.equal(await loadProjection(), projection);
  await projection.assertCurrent();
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
  await assert.rejects(() => projection.assertCurrent(), /session_implementation_unavailable/);
  assert.equal(await loadProjection(), undefined);
  const beforeRestart = (await authority()).instance;
  await (await prepareDefault()).activate();
  assert.deepEqual((await authority()).instance, beforeRestart);
  assert.equal((await invoke(id, 'writeRole', update, 'write')).status, 'failed');
  assert.deepEqual(await readFile(catalog), beforeDisable);
  await setEnabled(true);
  const { instance: enabled } = await authority();
  assert.equal(enabled.pluginInstanceId, id);
  const reopenedProjection = await loadProjection();
  assert.equal(reopenedProjection?.aliases.get('item/agent_message_delta'), 'item/agentMessage/delta');
  assert.notEqual(reopenedProjection, projection);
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

const historicalArchivePath = process.env.CLOWDER_LEGACY_AGENT_ACCESS_ARCHIVE;
const historicalDigest =
  'sha512-uSVrNVYdcdaZ1hk/QnPO+3/sy8RUmDu7q/xDWVkxQTHFcsAfH8lirTUJNi3Shxqw4EXQg1WoddjcSnLEktfodw==';

for (const enabled of [true, false]) {
  test(
    'the historical bundled Agent Access keeps its digest and ' + (enabled ? 'enabled' : 'disabled') + ' state',
    { skip: !historicalArchivePath, timeout: 90_000 },
    async (t) => {
      const projectRoot = await mkdtemp(join(tmpdir(), 'legacy-role-history-'));
      const template = join(projectRoot, 'cat-template.json');
      await writeFile(template, JSON.stringify({ version: 1, breeds: [], roleTemplates: [] }));
      const archiveBytes = await readFile(historicalArchivePath);
      assert.equal('sha512-' + createHash('sha512').update(archiveBytes).digest('base64'), historicalDigest);

      const providerIndexUrl = new URL('../dist/domains/plugin/bundled-package-index.js', import.meta.url);
      const currentIndexUrl = new URL('../dist/domains/plugin/bundled-packages/index.json', import.meta.url);
      const oldIndex = JSON.parse(await readFile(currentIndexUrl, 'utf8'));
      const newDigest = oldIndex['agent-access'].packageDigest;
      assert.notEqual(newDigest, historicalDigest);
      oldIndex['agent-access'].packageDigest = historicalDigest;
      const indexFile = join(projectRoot, 'prior-bundle-index.mjs');
      const loader = join(projectRoot, 'prior-bundle-selection.mjs');
      await writeFile(indexFile, 'export const BUNDLED_PACKAGE_ARCHIVES = ' + JSON.stringify(oldIndex) + ';\n');
      await writeFile(
        loader,
        [
          "import { registerHooks } from 'node:module';",
          'registerHooks({resolve(id, context, resolve) {',
          '  const hit = resolve(id, context);',
          '  return hit.url === ' +
            JSON.stringify(providerIndexUrl.href) +
            ' ? {...hit, url:' +
            JSON.stringify(pathToFileURL(indexFile).href) +
            ', shortCircuit:true} : hit;',
          '}});',
        ].join('\n'),
      );
      const apiRelativeEntrypoint = new URL('..', import.meta.url);
      const seed = [
        "import { readFile } from 'node:fs/promises';",
        "import { validateManifest } from '@clowder-ai/plugin-contract';",
        "import { MessageStore } from './dist/domains/cats/services/stores/ports/MessageStore.js';",
        "import { createDormantPluginRuntimeComposition as createRuntime, createPluginManagerRuntimeComposition as createManager } from './dist/domains/plugin/index.js';",
        "import { OFFICIAL_BUNDLED_CATALOG_ENTRIES, OFFICIAL_BUNDLED_MANIFESTS } from './dist/domains/plugin/official-catalog.js';",
        'const [root, archive, enabled] = process.argv.slice(1);',
        "const runtime = createRuntime({projectRoot:root,messageStore:new MessageStore(),contract:{manifestContractRange:'0.4.0-candidate.0',validateManifest}});",
        "const entry = OFFICIAL_BUNDLED_CATALOG_ENTRIES.find(row=>row.catalogId==='agent-access');",
        "const {manager}=createManager({runtime,catalogManifests:OFFICIAL_BUNDLED_MANIFESTS,catalogProvider:{snapshot:async()=>({entries:[entry],status:'fresh',checkedAt:0})},fetchOfficialArchive:()=>readFile(archive)});",
        "await manager.install({source:{kind:'catalog',catalogId:'agent-access'},expectedVersion:entry.version,expectedDigest:entry.packageDigest});",
        'const {instance}=await runtime.inventoryStore.readCurrentAuthority(entry.pluginId);',
        "if(enabled==='true') await manager.setEnabled(entry.pluginId,{enabled:true,expectedRevision:instance.lifecycleRevision});",
        'await runtime.shutdown();',
      ].join('\n');
      const fixtureEnv = { ...process.env, CAT_CAFE_CONFIG_ROOT: projectRoot, CAT_TEMPLATE_PATH: template };
      await promisify(execFile)(
        process.execPath,
        [
          '--import',
          pathToFileURL(loader).href,
          '--input-type=module',
          '--eval',
          seed,
          projectRoot,
          historicalArchivePath,
          String(enabled),
        ],
        { cwd: apiRelativeEntrypoint, env: fixtureEnv, windowsHide: true, timeout: 40_000 },
      );

      const configRootBefore = process.env.CAT_CAFE_CONFIG_ROOT;
      const templateBefore = process.env.CAT_TEMPLATE_PATH;
      process.env.CAT_CAFE_CONFIG_ROOT = projectRoot;
      process.env.CAT_TEMPLATE_PATH = template;
      const runtime = createDormantPluginRuntimeComposition({
        projectRoot,
        messageStore: new MessageStore(),
        contract: { manifestContractRange: '0.4.0-candidate.0', validateManifest },
      });
      t.after(async () => {
        await runtime.shutdown();
        if (configRootBefore === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
        else process.env.CAT_CAFE_CONFIG_ROOT = configRootBefore;
        if (templateBefore === undefined) delete process.env.CAT_TEMPLATE_PATH;
        else process.env.CAT_TEMPLATE_PATH = templateBefore;
      });
      const entry = OFFICIAL_BUNDLED_CATALOG_ENTRIES.find(({ pluginId }) => pluginId === AGENT_ACCESS_PLUGIN_ID);
      assert.equal(entry.packageDigest, newDigest);
      const before = await runtime.inventoryStore.readCurrentAuthority(entry.pluginId);
      assert.equal(before.instance.packageDigest, historicalDigest);
      assert.equal(before.instance.activationState, enabled ? 'enabled' : 'disabled');
      assert.deepEqual(before.packageRecord.provenance, {
        kind: 'catalog',
        catalogId: 'agent-access',
        packageName: '@clowder-ai/agent-access',
        dependencyClosure: 'shipped',
      });
      const offline = {
        snapshot: async () => {
          throw new Error('fixture is offline');
        },
      };
      const managerRuntime = createPluginManagerRuntimeComposition({
        runtime,
        catalogManifests: OFFICIAL_BUNDLED_MANIFESTS,
        catalogProvider: offline,
      });
      const prepared = await prepareHostInitialPlugins({
        hostListening: Promise.resolve(),
        signal: t.signal,
        runtime,
        managerRuntime,
        catalog: offline,
        bundledDefault: entry,
        loadSelection: async () => assert.fail('an existing installation needs no remote selection'),
        onFailure: (pluginId, error) => assert.fail(pluginId + ': ' + String(error)),
      });
      await prepared.activate();
      assert.deepEqual(await runtime.inventoryStore.readCurrentAuthority(entry.pluginId), before);
      const recovery = await runtime.recoverAfterRestart();
      assert.equal(recovery.resumeRequested, enabled ? 1 : 0);
      await runtime.lifecycle.drainRestartRecovery();

      const after = await runtime.inventoryStore.readCurrentAuthority(entry.pluginId);
      const id = before.instance.pluginInstanceId;
      assert.equal(after.instance.pluginInstanceId, id);
      assert.equal(after.instance.packageDigest, historicalDigest);
      assert.equal(after.instance.activationState, enabled ? 'enabled' : 'disabled');
      assert.equal((await runtime.supervisor.attemptInvoke(id, 'readRoles', {})).status, 'failed');
      const result = await withPluginOwnerRequest(
        {
          pluginId: entry.pluginId,
          contributionId: 'readRoles',
          userId: 'fixture-owner',
          operation: 'read',
          signal: t.signal,
        },
        () =>
          withPluginOwnerWebhook(
            entry.pluginId,
            'readRoles',
            id,
            false,
            () => {},
            () => runtime.supervisor.attemptInvoke(id, 'readRoles', {}),
          ),
      );
      if (enabled) assert.deepEqual(result, { status: 'returned', value: [] });
      else assert.equal(result.status, 'failed');
      t.diagnostic('Existing official catalog archive identity remained ' + historicalDigest);
    },
  );
}
