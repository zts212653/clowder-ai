import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateManifest } from '@clowder-ai/plugin-contract';
import Fastify from 'fastify';
import { writeCatalogAccount } from '../dist/config/catalog-accounts.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../dist/domains/plugin/index.js';
import { accountsRoutes } from '../dist/routes/accounts.js';
import { createAccountAdapterQuotaDispatch } from '../dist/routes/accounts-kimi-quota.js';

const archive = process.env.CLOWDER_KIMI_APPROVED_LOCAL_ARCHIVE;
const digest = 'sha512-CrAXkXE/aGzFsPKwKeiFtAXU5otQytJfbzTXveMBMrmceuhUHmpNQNbfnPGscgAINdsTlicroCBtSJSfrqm6Ug==';
const ref = { pluginId: 'official.agent-kimi', contributionId: 'kimi' };

test(
  'active Kimi quota uses the exact installed Worker and scoped terminal without fallback',
  { skip: !archive },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'kimi-adapter-quota-'));
    for (const key of ['CAT_CAFE_CONFIG_ROOT', 'CAT_CAFE_GLOBAL_CONFIG_ROOT']) {
      const prior = process.env[key];
      process.env[key] = root;
      t.after(() => {
        if (prior === undefined) delete process.env[key];
        else process.env[key] = prior;
      });
    }
    const accountHome = join(root, 'isolated-account');
    await mkdir(join(accountHome, 'credentials'), { recursive: true });
    await writeFile(
      join(accountHome, 'config.toml'),
      '[providers.fixture]\ntype = "kimi"\n[providers.fixture.oauth]\nstorage = "file"\nkey = "fixture"\n',
    );
    await writeFile(
      join(accountHome, 'credentials', 'fixture.json'),
      JSON.stringify({ access_token: 'synthetic-account-fixture' }),
    );
    writeCatalogAccount(root, 'fixture-kimi', {
      clientId: 'kimi',
      authType: 'oauth',
      envVars: { KIMI_CODE_HOME: accountHome },
    });
    const observedAt = Date.now() + 5000;
    const terminalCalls = [];
    const legacyCalls = [];
    const runtime = createDormantPluginRuntimeComposition({
      projectRoot: root,
      messageStore: new MessageStore(),
      contract: { manifestContractRange: '0.4.0-candidate.0', validateManifest },
      captureKimiQuotaTerminal: async ({ command, args, cwd, env, submit, signal }) => {
        assert.ok(command);
        assert.deepEqual(args, []);
        assert.equal(cwd, root);
        assert.equal(env.KIMI_CODE_HOME, accountHome);
        assert.equal(submit, '/usage');
        assert.equal(signal.aborted, false);
        terminalCalls.push(submit);
        return { output: '5h limit 25% used\r\nweekly limit 90% left', observedAt };
      },
    });
    t.after(() => runtime.shutdown('quota-fixture-finished'));
    const version = '0.1.0-alpha.4';
    const packageName = '@clowder-ai/agent-kimi';
    const archiveBytes = await readFile(archive);
    assert.equal('sha512-' + createHash('sha512').update(archiveBytes).digest('base64'), digest);
    const distribution = {
      catalogId: ref.pluginId,
      packageName,
      pluginId: ref.pluginId,
      archiveUrl: 'https://registry.npmjs.org/@clowder-ai/agent-kimi/-/agent-kimi-0.1.0-alpha.4.tgz',
      packageDigest: digest,
      distribution: 'registry',
      version,
    };
    const { manager } = createPluginManagerRuntimeComposition({
      runtime,
      catalogManifests: [
        {
          pluginId: ref.pluginId,
          version,
          contractVersion: '0.4.0-candidate.0',
          name: 'Kimi Code',
          features: [{ id: 'kimi', name: 'Kimi Code', resources: [] }],
          runtime: { transport: 'builtin', entrypoint: 'src/index.mjs', dataDirectory: 'agent-kimi' },
        },
      ],
      catalogProvider: { snapshot: async () => ({ entries: [distribution], status: 'fresh', checkedAt: 0 }) },
      fetchOfficialArchive: async () => archiveBytes,
    });
    await manager.install({
      source: { kind: 'catalog', catalogId: distribution.catalogId },
      expectedVersion: version,
      expectedDigest: digest,
    });
    const { plugin } = await manager.get(ref.pluginId);
    await manager.setEnabled(ref.pluginId, { enabled: true, expectedRevision: plugin.lifecycleRevision });
    const app = Fastify();
    t.after(() => app.close());
    await app.register(accountsRoutes, {
      kimiQuotaSampler: async () => {
        legacyCalls.push('quota');
        return {
          observedAt: observedAt - 120000,
          items: [{ poolId: 'kimi-rate-limit', label: 'legacy quota', usedPercent: 11 }],
        };
      },
      kimiQuotaDispatch: createAccountAdapterQuotaDispatch(root, 'kimi', runtime.kimiAdapterQuota),
    });
    const readQuota = () =>
      app.inject({
        method: 'POST',
        url: '/api/accounts/fixture-kimi/kimi/quota',
        headers: { 'x-cat-cafe-user': 'fixture' },
        payload: { projectPath: root },
      });
    const selectionPath = join(root, 'agent-adapter-cutover.json');
    const selection = {
      ...ref,
      catalogId: ref.pluginId,
      packageName,
      validatedPackageDigest: digest,
      evidence: 'fixture:exact-p258-catalog-replay',
    };
    const select = (state, overrides = {}) =>
      writeFile(
        selectionPath,
        JSON.stringify({ version: 1, clients: { kimi: { ...selection, ...overrides, state } } }),
      );
    assert.equal((await readQuota()).json().adapterOrigin, undefined);
    await select('validated');
    assert.equal((await readQuota()).json().adapterOrigin, undefined);
    await select('active');
    const quotaResponse = await readQuota();
    assert.equal(quotaResponse.statusCode, 200, quotaResponse.body);
    const quota = quotaResponse.json();
    assert.equal(quota.kimiQuota.observedAt, observedAt);
    assert.deepEqual(
      quota.kimiQuota.items.map(({ poolId, usedPercent }) => [poolId, usedPercent]),
      [
        ['kimi-rate-limit', 25],
        ['kimi-weekly', 10],
      ],
    );
    assert.equal(quota.adapterOrigin.packageDigest, digest);
    assert.equal(quota.adapterOrigin.cutoverState, 'active');
    assert.doesNotMatch(quotaResponse.body, /synthetic-account-fixture|isolated-account/);
    await select('active', { catalogId: 'untrusted.kimi' });
    assert.equal((await readQuota()).statusCode, 503);
    await select('active', { validatedPackageDigest: 'sha512-' + 'A'.repeat(86) + '==' });
    assert.equal((await readQuota()).statusCode, 503);
    await select('active');
    const { plugin: active } = await manager.get(ref.pluginId);
    await manager.setEnabled(ref.pluginId, { enabled: false, expectedRevision: active.lifecycleRevision });
    assert.equal((await readQuota()).statusCode, 503);
    await writeFile(selectionPath, 'invalid');
    assert.deepEqual((await readQuota()).json(), { error: 'agent_adapter_cutover_unavailable' });
    assert.deepEqual(terminalCalls, ['/usage']);
    assert.deepEqual(legacyCalls, ['quota', 'quota']);
  },
);
