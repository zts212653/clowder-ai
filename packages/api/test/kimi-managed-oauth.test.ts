import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { resolveByAccountRef } from '../src/config/account-resolver.js';
import { writeCatalogAccount } from '../src/config/catalog-accounts.js';
import { acquireKimiOAuthRefreshLease, kimiManagedOAuthHome } from '../src/config/kimi-managed-oauth.js';
import { providerProfileAccountSnapshot } from '../src/domains/cats/services/agents/invocation/execution-account-binding.js';
import {
  computeKimiL0Fingerprint,
  recordKimiL0Fingerprint,
} from '../src/domains/cats/services/agents/providers/kimi-l0-session-fingerprint.js';
import { grantAgentAdapterKimiPrint } from '../src/domains/plugin/declared/agent-adapter-native/agent-adapter-kimi-native-grant.js';
import { queryKimiAccountQuota } from '../src/routes/accounts-kimi-quota.js';

test('OAuth print can prepare only the selected native account directory', async (t) => {
  const parent = resolve(tmpdir());
  const root = await mkdtemp(join(parent, 'kimi-managed-oauth-'));
  const before = { ...process.env };
  t.after(async () => {
    process.env = before;
    assert.equal(dirname(root), parent);
    await rm(root, { recursive: true, force: true });
  });
  const data = join(root, 'data');
  const workspace = join(root, 'workspace');
  const ref = 'managed-kimi';
  const key = createHash('sha256')
    .update(JSON.stringify([root, ref]))
    .digest('hex');
  const accountHome = join(data, 'kimi-oauth-accounts', key);
  Object.assign(process.env, {
    CAT_CAFE_GLOBAL_CONFIG_ROOT: root,
    CAT_CAFE_DATA_DIR: data,
    KIMI_CODE_HOME: join(root, 'ambient'),
  });
  await Promise.all([mkdir(join(accountHome, 'credentials'), { recursive: true }), mkdir(workspace)]);
  assert.equal(kimiManagedOAuthHome(workspace, ref), accountHome);
  const credentials = join(accountHome, 'credentials', 'kimi-code.json');
  const fake = '{"access_token":"fixture","refresh_token":"only-fixture","expires_at":1999999999}';
  await writeFile(credentials, fake, { mode: 0o600 });
  const config = [
    'default_model = "fixture-model"',
    '[models.fixture-model]',
    'provider = "kimi-code"',
    'model = "fixture-model"',
    '[providers.kimi-code]',
    'type = "kimi"',
    'base_url = "https://api.kimi.com/coding/v1"',
    '[providers.kimi-code.oauth]',
    'storage = "file"',
    'key = "oauth/kimi-code"',
    '',
  ].join('\n');
  await writeFile(join(accountHome, 'config.toml'), config);
  writeCatalogAccount(root, ref, { clientId: 'kimi', authType: 'oauth', envVars: { KIMI_CODE_HOME: accountHome } });
  writeCatalogAccount(root, 'other-kimi', {
    clientId: 'kimi',
    authType: 'oauth',
    envVars: { KIMI_CODE_HOME: accountHome },
  });
  const profile = resolveByAccountRef(root, ref);
  assert.ok(profile);
  const mock = {
    pluginId: 'official.agent-kimi',
    contributionId: 'kimi',
    pluginInstanceId: 'pi_kimi',
    packageDigest: 'reviewed-fixture',
    packageProvenance: {
      kind: 'catalog' as const,
      catalogId: 'official.agent-kimi',
      packageName: '@clowder-ai/agent-kimi',
    },
    catId: 'kimi-qa',
    action: 'openSession' as const,
    activationSignal: t.signal,
    hostSession: {
      sessionId: 'qa-host',
      cwd: workspace,
      model: 'fixture-model',
      instructions: 'Keep the isolated role',
      executionAccount: providerProfileAccountSnapshot('acp', profile),
      hostOptions: { executionAccountProjectRoot: root },
    },
  };
  const grant = grantAgentAdapterKimiPrint(mock);
  assert.ok(grant?.prepare);
  const input = { hostSessionId: 'qa-host', instructions: 'Keep the isolated role' };
  const session = await grant.prepare(input, t.signal);
  assert.ok(session.agentFile);
  const executionHome = dirname(dirname(session.agentFile));
  assert.notEqual(executionHome, accountHome);
  assert.equal(await realpath(join(executionHome, 'credentials')), await realpath(dirname(credentials)));
  assert.match(await readFile(join(executionHome, 'config.toml'), 'utf8'), /\[providers\.kimi-code\.oauth\]/);
  assert.equal(await readFile(credentials, 'utf8'), fake);
  assert.equal(await readFile(join(accountHome, 'config.toml'), 'utf8'), config);

  await t.test('OAuth resume requires the same credential version as the saved session', async () => {
    const nativeSessionId = 'session_2ec33efb-7fd3-4c97-8f19-dcf57ca5c756';
    const fingerprint = computeKimiL0Fingerprint(input.instructions);
    recordKimiL0Fingerprint(executionHome, mock.catId, nativeSessionId, fingerprint);
    const versions = join(executionHome, 'oauth-session-versions');
    await mkdir(versions);
    const versionFile = join(versions, nativeSessionId);
    const version = createHash('sha256').update(fake).digest('hex');
    const resumeInput = { ...input, hostSessionId: 'qa-resume', resumeNativeSessionId: nativeSessionId };
    const resumeGrant = grantAgentAdapterKimiPrint({
      ...mock,
      hostSession: {
        ...mock.hostSession,
        sessionId: resumeInput.hostSessionId,
        resumeNativeSessionId: nativeSessionId,
      },
    });
    assert.ok(resumeGrant?.prepare);
    await writeFile(versionFile, version, { mode: 0o600 });
    assert.deepEqual(await resumeGrant.prepare(resumeInput, t.signal), {
      nativeSessionId,
      sessionFingerprint: fingerprint,
    });
    await writeFile(credentials, JSON.stringify({ access_token: 'fixture-new', refresh_token: 'fixture-new-refresh' }));
    assert.deepEqual(await resumeGrant.prepare(resumeInput, t.signal), {});
    assert.equal(await readFile(versionFile, 'utf8'), version);
    await writeFile(credentials, fake);
    await rm(versionFile);
    assert.deepEqual(await resumeGrant.prepare(resumeInput, t.signal), {});
  });

  const other = resolveByAccountRef(root, 'other-kimi');
  assert.ok(other);
  const otherGrant = grantAgentAdapterKimiPrint({
    ...mock,
    hostSession: { ...mock.hostSession, executionAccount: providerProfileAccountSnapshot('acp', other) },
  });
  assert.ok(otherGrant?.prepare);
  await assert.rejects(otherGrant.prepare(input, t.signal), /kimi_managed_oauth_home_required/);
  await assert.rejects(
    queryKimiAccountQuota(root, other.id, async () => assert.fail('An alias must not use the dedicated home')),
    /kimi_managed_oauth_home_required/,
  );

  const release = await acquireKimiOAuthRefreshLease(accountHome, t.signal);
  const child = join(root, 'lock-probe.mjs');
  const spawnLockProbe = promisify(execFile);
  try {
    const turn = grantAgentAdapterKimiPrint({
      ...mock,
      action: 'startTurn',
      hostSession: { ...mock.hostSession, prompt: 'test' },
    });
    assert.ok(turn?.run);
    const stream = await turn.run({ hostSessionId: 'qa-host', args: [] }, t.signal);
    await assert.rejects(Array.fromAsync(stream), /kimi_managed_oauth_busy/);
    await assert.rejects(
      queryKimiAccountQuota(root, ref, async () => assert.fail('Quota must wait for the current OAuth holder')),
      /kimi_managed_oauth_busy/,
    );
    await writeFile(
      child,
      `
import { acquireKimiOAuthRefreshLease } from ${JSON.stringify(new URL('../src/config/kimi-managed-oauth.ts', import.meta.url).href)};
const release = await acquireKimiOAuthRefreshLease(process.argv[2], new AbortController().signal);
if (process.argv[3] !== 'leave-lock') await release();
`,
    );
    await assert.rejects(
      spawnLockProbe(process.execPath, ['--import', 'tsx', child, accountHome]),
      /kimi_managed_oauth_busy/,
    );
  } finally {
    await release();
  }
  const next = await acquireKimiOAuthRefreshLease(accountHome, t.signal);
  await next();

  await t.test('an exited lease owner requires offline lock recovery', async () => {
    await spawnLockProbe(process.execPath, ['--import', 'tsx', child, accountHome, 'leave-lock']);
    await assert.rejects(acquireKimiOAuthRefreshLease(accountHome, t.signal), /kimi_managed_oauth_busy/);
    const lock = join(accountHome, '.clowder-oauth-refresh.lock');
    await rename(lock, join(accountHome, '.clowder-oauth-refresh.recovered'));
    const recovered = await acquireKimiOAuthRefreshLease(accountHome, t.signal);
    await recovered();
  });

  await writeFile(credentials, '{"refresh_token":"fixture-private",');
  await assert.rejects(grant.prepare(input, t.signal), { message: 'kimi_managed_oauth_login_required' });
});
