import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { writeCatalogAccount } from '../dist/config/catalog-accounts.js';
import { resolveKimiQuotaExecutionOwner } from '../dist/config/kimi-quota-identity.js';
import { kimiAdapter } from '../dist/domains/plugin/declared/agent-adapter-official-clients.js';
import { accountsRoutes } from '../dist/routes/accounts.js';
import { setupBundledOfficialAgentRuntime } from './helpers/bundled-official-agent-runtime.js';
import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';

test('bundled Kimi V2 quota uses the installed Worker and scoped terminal across its activation', async (t) => {
  assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1', 'run through scripts/with-test-home.mjs');
  const { pluginId, contributionId } = kimiAdapter;
  const { admission } = officialAgentArchiveFixture(pluginId, contributionId);
  const { packageDigest, provenance, version } = admission.packageRecord;
  const wrongDigest = 'sha512-' + 'A'.repeat(86) + '==';
  const wrongCatalog = { catalogId: 'untrusted.kimi', packageName: provenance.packageName };
  const accountRef = 'fixture-kimi';
  const secret = 'synthetic-account-fixture';
  const observedAt = Date.now();
  const terminalCalls = [];
  const legacyCalls = [];
  const { manager, runtime, projectRoot, setEnabled } = await setupBundledOfficialAgentRuntime(t, [pluginId]);

  const accountHome = join(projectRoot, 'isolated-account');
  await mkdir(join(accountHome, 'credentials'), { recursive: true });
  await writeFile(
    join(accountHome, 'config.toml'),
    '[providers.fixture]\ntype = "kimi"\n[providers.fixture.oauth]\nstorage = "file"\nkey = "fixture"\n',
  );
  await writeFile(join(accountHome, 'credentials', 'fixture.json'), JSON.stringify({ access_token: secret }));
  writeCatalogAccount(projectRoot, accountRef, {
    clientId: 'kimi',
    authType: 'oauth',
    envVars: { KIMI_CODE_HOME: accountHome },
  });

  const app = Fastify();
  t.after(() => app.close());
  let catalogOverride;
  await app.register(accountsRoutes, {
    kimiQuotaSampler: async () => {
      legacyCalls.push('quota');
      throw new Error('the legacy sampler should never run');
    },
    kimiQuotaDispatch: {
      async resolve() {
        const selection = await runtime.agentAdaptersV2.quotaAdapter(kimiAdapter);
        if (!selection) throw new Error('kimi_quota_adapter_unavailable');
        return catalogOverride ? { ...selection, catalog: catalogOverride } : selection;
      },
      quota(ref, scope) {
        const { quotaTerminal, ...identity } = scope.account;
        const owner = resolveKimiQuotaExecutionOwner(identity.projectRoot, identity.accountRef);
        assert.ok(owner);
        assert.deepEqual(identity, {
          projectRoot,
          accountRef,
          accountRevision: owner.snapshot.accountRevision,
          credentialVersion: owner.snapshot.credentialVersion,
        });
        assert.equal(owner.launchEnv.KIMI_CODE_HOME, accountHome);
        assert.equal(typeof quotaTerminal.capture, 'function');
        return runtime.agentAdaptersV2.quota(ref, {
          ...scope,
          account: {
            ...identity,
            quotaTerminal: {
              async capture(input, signal) {
                assert.deepEqual(input, { submit: '/usage' });
                signal.throwIfAborted();
                terminalCalls.push(input.submit);
                return { output: '5h limit 25% used\r\nweekly limit 90% left', observedAt };
              },
            },
          },
        });
      },
    },
  });
  const readQuota = async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/accounts/' + accountRef + '/kimi/quota',
      headers: { 'x-cat-cafe-user': 'fixture' },
      payload: { projectPath: projectRoot },
    });
    for (const privateValue of [secret, accountHome, 'isolated-account']) {
      assert.equal(response.body.includes(privateValue), false);
    }
    return response;
  };

  const response = await readQuota();
  assert.equal(response.statusCode, 200, response.body);
  const quota = response.json();
  assert.equal(quota.kimiQuota.observedAt, observedAt);
  assert.deepEqual(
    quota.kimiQuota.items.map(({ poolId, usedPercent }) => [poolId, usedPercent]),
    [
      ['kimi-rate-limit', 25],
      ['kimi-weekly', 10],
    ],
  );
  assert.deepEqual(quota.adapterOrigin, {
    ref: 'plugin:official.agent-kimi/kimi',
    pluginInstanceId: (await manager.get(pluginId)).plugin.pluginInstanceId,
    lifecycleRevision: (await manager.get(pluginId)).plugin.lifecycleRevision,
    packageDigest,
    cutoverState: 'active',
  });
  await assert.rejects(
    manager.install({
      source: { kind: 'catalog', catalogId: pluginId },
      expectedVersion: version,
      expectedDigest: wrongDigest,
    }),
    { code: 'CATALOG_MISMATCH' },
  );

  catalogOverride = wrongCatalog;
  const wrongSource = await readQuota();
  assert.equal(wrongSource.statusCode, 503, wrongSource.body);
  assert.deepEqual(wrongSource.json(), { error: 'kimi_quota_reading_unavailable' });
  catalogOverride = undefined;

  await setEnabled(pluginId, false);
  const disabled = await readQuota();
  assert.equal(disabled.statusCode, 503, disabled.body);
  assert.deepEqual(disabled.json(), { error: 'kimi_quota_adapter_unavailable' });
  assert.deepEqual(terminalCalls, ['/usage']);
  assert.deepEqual(legacyCalls, []);
});
