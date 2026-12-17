import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCodexAppServerTransport } from '../../../dist/config/native-accounts/codex-app-server-session.js';
import { SessionImplementationRegistry } from '../../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { createRuntimeModelCatalog } from '../../../dist/domains/plugin/declared/agent-adapter/agent-model-catalog.js';
import {
  codexAdapter,
  officialAgentBindings,
  resolveRuntimeMemberSessionRef,
} from '../../../dist/domains/plugin/declared/agent-adapter-official-clients.js';
import {
  OFFICIAL_BUNDLED_CATALOG_ENTRIES,
  OFFICIAL_BUNDLED_MANIFESTS,
} from '../../../dist/domains/plugin/official-catalog.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../../../dist/domains/plugin/runtime-composition.js';
import { invalidateCliCommand, resolveCliCommand } from '../../../dist/utils/cli-resolve.js';

async function codexFixture(t, resolveAgentAdapterV2Transport) {
  const temp = resolve(tmpdir());
  const projectRoot = await mkdtemp(join(temp, 'official-codex-login-'));
  const registry = new SessionImplementationRegistry();
  const runtime = createDormantPluginRuntimeComposition({
    projectRoot,
    messageStore: new MessageStore(),
    agentSessionImplementations: registry,
    resolveAgentAdapterV2Transport,
  });
  t.after(async () => {
    await runtime.shutdown('test');
    assert.equal(dirname(projectRoot), temp);
    await rm(projectRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 400 });
  });
  const entry = OFFICIAL_BUNDLED_CATALOG_ENTRIES.find((candidate) => candidate.catalogId === codexAdapter.catalogId);
  assert.ok(entry);
  const { manager } = createPluginManagerRuntimeComposition({
    runtime,
    catalogManifests: OFFICIAL_BUNDLED_MANIFESTS,
    catalogProvider: { snapshot: async () => ({ entries: [entry], status: 'fresh', checkedAt: 0 }) },
  });
  return { manager, runtime, registry, entry, projectRoot };
}

test('the official bundled Codex supplies managed login and models without legacy Agent Access', async (t) => {
  const resolveNative = createCodexAppServerTransport();
  const { manager, runtime, registry, entry, projectRoot } = await codexFixture(t, (...args) => {
    const native = resolveNative(...args);
    if (!native) return;
    return Object.assign((action, ...input) => {
      assert.notEqual(action, 'catalog', 'catalog entered the native session transport');
      return native(action, ...input);
    }, native);
  });
  await manager.install({
    source: { kind: 'catalog', catalogId: entry.catalogId },
    expectedVersion: entry.version,
    expectedDigest: entry.packageDigest,
  });
  const { pluginId } = codexAdapter;
  const { plugin } = await manager.get(pluginId);
  await manager.setEnabled(pluginId, { enabled: true, expectedRevision: plugin.lifecycleRevision });
  const authority = await runtime.inventoryStore.readCurrentAuthority(pluginId);
  assert.equal(authority.packageRecord.provenance.kind, 'catalog');
  assert.equal(authority.instance.packageDigest, entry.packageDigest);
  const legacyOfficialRef = 'plugin:official.agent-codex/codex-app-server';
  const appServer = { pluginId, contributionId: codexAdapter.contributionId };
  const legacyEntry = officialAgentBindings.metadata(legacyOfficialRef);
  assert.ok(legacyEntry);
  assert.deepEqual(legacyEntry.ref, appServer);
  assert.deepEqual([...legacyEntry.memberCarriers].sort(), ['app_server', 'cli']);
  assert.deepEqual(
    resolveRuntimeMemberSessionRef({ clientId: 'openai', carrier: 'app_server', agentProvider: legacyOfficialRef }),
    appServer,
  );
  assert.deepEqual(
    resolveRuntimeMemberSessionRef({ clientId: 'openai', carrier: 'cli', agentProvider: legacyOfficialRef }),
    appServer,
  );
  assert.deepEqual(
    resolveRuntimeMemberSessionRef({ clientId: 'openai', carrier: 'sdk', agentProvider: legacyOfficialRef }),
    { pluginId: '!invalid', contributionId: '!invalid' },
  );
  assert.equal(registry.has(codexAdapter), true);
  assert.equal(registry.has(appServer), true);
  assert.equal(await runtime.inventoryStore.readCurrentAuthority('official.agent-access'), undefined);

  const caller = new AbortController();
  const plan = await runtime.agentAdaptersV2.loginPlan(codexAdapter, { catalog: codexAdapter, signal: caller.signal });
  assert.deepEqual(plan.args, ['-c', 'cli_auth_credentials_store="file"', 'login']);
  assert.equal(plan.signal.aborted, false);

  const program = join(projectRoot, 'catalog-fixture.cjs');
  const transcript = join(projectRoot, 'argv.json');
  const command = join(projectRoot, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  await writeFile(
    program,
    `const fs = require('node:fs');
const argv = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(transcript)}, JSON.stringify({ argv, cwd: process.cwd() }));
if (argv.length !== 2 || argv[0] !== 'debug' || argv[1] !== 'models') process.exit(1);
console.error('private native stderr');
console.log(JSON.stringify({ models: [
  { slug:'fixture', visibility:'list', supported_reasoning_levels:[{effort:'low'}], base_instructions:'private native instructions' },
  { slug:'hidden', visibility:'hide' },
] }));`,
  );
  await writeFile(
    command,
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${program}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${program}" "$@"\n`,
    { mode: 0o755 },
  );
  const previousPath = process.env.PATH;
  process.env.PATH = [projectRoot, previousPath ?? ''].filter(Boolean).join(delimiter);
  invalidateCliCommand('codex');
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    invalidateCliCommand('codex');
  });
  const resolvedFixture = resolveCliCommand('codex');
  assert.ok(resolvedFixture);
  assert.equal(await realpath(resolvedFixture), await realpath(command));
  const modelCatalog = createRuntimeModelCatalog(runtime.agentAdaptersV2);
  const target = {
    kind: 'codex',
    command,
    args: ['not-a-native-argument'],
    cwd: projectRoot,
    model: 'fixture',
  };
  const expectedCatalog = {
    status: 'live',
    models: [{ value: 'fixture', label: 'fixture', efforts: [{ value: 'low', label: 'low' }] }],
    defaultServiceTier: 'standard',
    defaultServiceTierLabel: '标准',
  };
  const generation = await modelCatalog.modelCatalogGeneration({ clientId: 'openai' }, projectRoot);
  const appServerGeneration = await modelCatalog.modelCatalogGeneration(appServer, projectRoot);
  assert.ok(generation);
  assert.ok(appServerGeneration);
  for (const ref of [codexAdapter, appServer]) {
    assert.equal(await runtime.agentAdaptersV2.catalogGeneration(ref, projectRoot, true), undefined);
    await rm(transcript, { force: true });
    const defaultCatalog = await runtime.agentAdaptersV2.catalog(ref, { cwd: projectRoot });
    assert.deepEqual(defaultCatalog, expectedCatalog);
    assert.deepEqual(JSON.parse(await readFile(transcript, 'utf8')), {
      argv: ['debug', 'models'],
      cwd: projectRoot,
    });
    assert.equal(await runtime.agentAdaptersV2.catalog(ref, { cwd: projectRoot, command: '' }), undefined);
  }
  for (const selection of [
    { catalogClient: 'openai', generation },
    { adapterRef: appServer, generation: appServerGeneration },
  ]) {
    await rm(transcript, { force: true });
    const catalog = await modelCatalog.discoverModelCatalog({ ...target, ...selection });
    assert.deepEqual(catalog, expectedCatalog);
    assert.deepEqual(JSON.parse(await readFile(transcript, 'utf8')), { argv: ['debug', 'models'], cwd: projectRoot });
  }

  const enabled = (await manager.get(pluginId)).plugin;
  await manager.setEnabled(pluginId, { enabled: false, expectedRevision: enabled.lifecycleRevision });
  assert.equal(plan.signal.aborted, true);
  assert.equal(await modelCatalog.modelCatalogGeneration({ clientId: 'openai' }, projectRoot), undefined);
  assert.equal(await modelCatalog.modelCatalogGeneration(appServer, projectRoot), undefined);
  await rm(transcript);
  assert.equal(
    await modelCatalog.discoverModelCatalog({ ...target, adapterRef: appServer, generation: appServerGeneration }),
    undefined,
  );
  assert.equal(await modelCatalog.discoverModelCatalog({ ...target, catalogClient: 'openai', generation }), undefined);
  await assert.rejects(readFile(transcript), { code: 'ENOENT' });
});

test('the same catalog archive installed from a local file receives no native grants', async (t) => {
  const { manager, runtime, registry, entry, projectRoot } = await codexFixture(t, createCodexAppServerTransport());
  const { pluginId } = codexAdapter;
  const archive = fileURLToPath(
    new URL(`../../../dist/domains/plugin/bundled-packages/${pluginId}/${entry.version}/package.tgz`, import.meta.url),
  );
  await manager.install({ source: { kind: 'local-archive', path: archive }, expectedDigest: entry.packageDigest });
  const { plugin } = await manager.get(pluginId);
  await manager.setEnabled(pluginId, { enabled: true, expectedRevision: plugin.lifecycleRevision });
  const authority = await runtime.inventoryStore.readCurrentAuthority(pluginId);
  assert.equal(authority.instance.packageDigest, entry.packageDigest);
  assert.equal(authority.packageRecord.provenance.kind, 'local-archive');
  assert.equal(authority.instance.runtimeState, 'healthy');
  for (const ref of [codexAdapter, { pluginId, contributionId: 'codex-app-server' }]) {
    assert.equal(registry.has(ref), false);
    assert.equal(await runtime.agentAdaptersV2.catalogGeneration(ref, projectRoot), undefined);
    assert.equal(
      await runtime.agentAdaptersV2.catalog(ref, { cwd: projectRoot, command: 'never-execute-catalog' }),
      undefined,
    );
  }
  await assert.rejects(runtime.agentAdaptersV2.loginPlan(codexAdapter, { catalog: codexAdapter, signal: t.signal }), {
    code: 'INSTANCE_NOT_RUNNABLE',
  });
});
