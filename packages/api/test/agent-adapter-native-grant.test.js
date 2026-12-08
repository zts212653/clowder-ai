import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { writeCatalogAccount } from '../dist/config/catalog-accounts.js';
import { resolveKimiQuotaExecutionOwner } from '../dist/config/kimi-quota-identity.js';
import { SessionImplementationRegistry } from '../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { createAgentAdapterAccess } from '../dist/domains/plugin/declared/agent-adapter-access.js';
import { grantAgentAdapterNativeRuntime } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-native-grant.js';
import { verifyOfficialNativeSession } from '../dist/domains/plugin/declared/agent-adapter-native/verified-native-session-behavior.js';
import { queryKimiAccountQuota } from '../dist/routes/accounts-kimi-quota.js';
import { declaration } from './helpers/agent-adapter-archive.js';
import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';

function nativeRequest(pluginId, contributionId, action = 'detect') {
  const { admission, declaration } = officialAgentArchiveFixture(pluginId, contributionId);
  admission.packageRecord.packageState = 'installed';
  const officialNativeSessionProof = verifyOfficialNativeSession(admission, declaration);
  assert.ok(officialNativeSessionProof, 'the shipped official V2 archive must have verifiable authority');
  return {
    pluginId,
    contributionId,
    pluginInstanceId: admission.instance.pluginInstanceId,
    packageDigest: admission.instance.packageDigest,
    packageProvenance: admission.packageRecord.provenance,
    officialNativeSessionProof,
    activationSignal: new AbortController().signal,
    action,
  };
}

for (const [pluginId, contributionId] of [
  ['official.agent-kimi', 'kimi'],
  ['official.agent-dsh', 'dsh'],
  ['official.agent-codex', 'codex'],
  ['official.agent-claude-code', 'claude-code'],
  ['official.agent-agy', 'agy'],
]) {
  test(pluginId + ' only grants native inspection to the current official V2 archive', () => {
    const request = nativeRequest(pluginId, contributionId);
    const source = request.packageProvenance;
    assert.deepEqual(Object.keys(grantAgentAdapterNativeRuntime(request) ?? {}), ['inspect']);
    for (const mismatch of [
      { pluginId: 'local.untrusted-agent' },
      { contributionId: 'other' },
      { pluginInstanceId: 'different-worker' },
      { packageDigest: 'different-archive' },
      { packageProvenance: { ...source, catalogId: 'untrusted-catalog' } },
      { packageProvenance: { ...source, packageName: '@untrusted/agent' } },
      { packageProvenance: { kind: 'local-archive', packageName: source.packageName } },
      { packageProvenance: { kind: 'local-directory', packageName: source.packageName } },
      { packageProvenance: { kind: 'git', url: 'https://example.invalid/agent', packageName: source.packageName } },
      { packageProvenance: undefined },
      { action: 'quota' },
      { action: 'openSession' },
    ]) {
      assert.equal(grantAgentAdapterNativeRuntime({ ...request, ...mismatch }), undefined);
    }
  });
}

test('quota authorization requires the selected account generation and fixed terminal input', async (t) => {
  const request = nativeRequest('official.agent-kimi', 'kimi', 'quota');
  assert.equal(grantAgentAdapterNativeRuntime(request), undefined);
  const parent = resolve(tmpdir());
  const projectRoot = await mkdtemp(join(parent, 'agent-quota-grant-'));
  const oldRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = projectRoot;
  t.after(async () => {
    if (oldRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = oldRoot;
    assert.equal(dirname(projectRoot), parent);
    await rm(projectRoot, { recursive: true, force: true });
  });
  const accountHome = join(projectRoot, 'isolated-account');
  const credential = join(accountHome, 'credentials', 'fixture.json');
  await mkdir(dirname(credential), { recursive: true });
  await writeFile(
    join(accountHome, 'config.toml'),
    '[providers.fixture]\ntype = "kimi"\n[providers.fixture.oauth]\nstorage = "file"\nkey = "oauth/fixture"\n',
  );
  await writeFile(credential, '{"access_token":"fake-initial"}');
  writeCatalogAccount(projectRoot, 'fixture-kimi', {
    authType: 'oauth',
    clientId: 'kimi',
    envVars: { KIMI_CODE_HOME: accountHome },
  });
  const owner = resolveKimiQuotaExecutionOwner(projectRoot, 'fixture-kimi');
  assert.ok(owner?.snapshot.credentialVersion);
  const account = {
    projectRoot,
    accountRef: owner.snapshot.accountRef,
    credentialVersion: owner.snapshot.credentialVersion,
    accountRevision: owner.snapshot.accountRevision,
  };
  assert.equal(
    grantAgentAdapterNativeRuntime({ ...request, account, packageProvenance: { kind: 'local-archive' } }),
    undefined,
  );
  const ref = { pluginId: 'official.agent-kimi', contributionId: 'kimi' };
  await assert.rejects(
    queryKimiAccountQuota(
      projectRoot,
      account.accountRef,
      async () => {
        assert.fail('host fallback must not run during an approved adapter quota call');
      },
      {
        ref,
        async quota(_ref, { account: scoped }) {
          const signal = new AbortController().signal;
          assert.equal(scoped.credentialVersion, account.credentialVersion);
          await assert.rejects(
            scoped.quotaTerminal.capture({ submit: '/login' }, signal),
            /Terminal input is not authorized/,
          );
          await assert.rejects(
            scoped.quotaTerminal.capture({ submit: '/usage' }, AbortSignal.abort(new Error('fixture cancellation'))),
            /fixture cancellation/,
          );
          await writeFile(credential, '{"access_token":"fake-rotated"}');
          await assert.rejects(
            scoped.quotaTerminal.capture({ submit: '/usage' }, signal),
            /kimi_quota_credential_changed/,
          );
          throw new Error('fixture quota assertions completed');
        },
      },
    ),
    /fixture quota assertions completed/,
  );
});

test('an installed official catalog package cannot register or dispatch V1 Agent actions', async () => {
  const ref = { pluginId: 'official.agent-agy', contributionId: 'agy' };
  const packageDigest = 'fixture-official-catalog-digest';
  const instance = {
    pluginId: ref.pluginId,
    pluginInstanceId: 'fixture-retired-official-v1',
    packageDigest,
    activationState: 'enabled',
    runtimeState: 'healthy',
    lifecycleState: 'installed',
  };
  const packageRecord = {
    pluginId: ref.pluginId,
    packageDigest,
    provenance: {
      kind: 'catalog',
      catalogId: ref.pluginId,
      packageName: '@clowder-ai/agent-agy',
    },
  };
  const admission = { instance, packageRecord };
  const registry = new SessionImplementationRegistry();
  const lifetime = new AbortController().signal;
  const access = createAgentAdapterAccess(
    { readCurrentAuthority: async () => admission, snapshot: async () => ({ instances: [instance] }) },
    {
      agentAdapter: () => declaration(ref.contributionId),
      operationActivationSignal: () => lifetime,
      invoke: () => assert.fail('reserved V1 must not reach a Worker'),
    },
  );

  assert.equal(access.registerSession(admission, registry), undefined);
  assert.equal(registry.has(ref), false);
  assert.deepEqual(await access.list(), []);
  await assert.rejects(access.describe(ref), { code: 'INSTANCE_NOT_RUNNABLE' });
});
