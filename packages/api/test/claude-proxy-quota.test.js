import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { resolveByAccountRef } from '../dist/config/account-resolver.js';
import { readClaudeQuota, readClaudeQuotaView, recordClaudeQuota } from '../dist/config/claude-quota-store.js';
import { readClaudeRoutingAccount } from '../dist/config/claude-routing-capacity.js';
import { claudeExecutionAccountSnapshot } from '../dist/config/claude-token-account.js';
import { registerClaudeQuotaRoutes } from '../dist/routes/accounts-claude-quota.js';

test('Magpie ambient endpoint leaves normal Claude identity intact but declines native quota and hides prior readings', async (t) => {
  assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1');
  const root = await mkdtemp(join(process.env.HOME, 'claude-proxy-quota-'));
  const config = join(root, '.cat-cafe');
  await mkdir(config);
  await writeFile(
    join(config, 'accounts.json'),
    JSON.stringify({ managed: { clientId: 'anthropic', authType: 'oauth', claude: { kind: 'long_lived_token' } } }),
  );
  await writeFile(
    join(config, 'credentials.json'),
    JSON.stringify({ managed: { accessToken: 'sk-ant-oat01-managed-test-placeholder' } }),
  );
  const names = ['CAT_CAFE_GLOBAL_CONFIG_ROOT', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];
  const previous = names.map((key) => [key, process.env[key]]);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'sk-ant-oat01-native-test-placeholder';
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_BASE_URL;

  const nativeProfile = resolveByAccountRef(root, 'claude');
  const owner = claudeExecutionAccountSnapshot(nativeProfile);
  assert.ok(owner.credentialVersion);
  const observedAt = Date.now();
  const record = (account, utilization, at = observedAt) =>
    recordClaudeQuota({
      root,
      account,
      model: 'claude-fable-5',
      windows: { seven_day: { utilization } },
      observedAt: at,
    });
  assert.equal(record(owner, 0.86), true);
  assert.ok(readClaudeQuotaView(root, 'claude'));

  process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:1/magpie-fixture-never-contacted';
  const proxyProfile = resolveByAccountRef(root, 'claude');
  assert.deepEqual(claudeExecutionAccountSnapshot(proxyProfile), owner, 'ordinary execution binding is unaffected');
  let selected = 0;
  const app = Fastify();
  t.after(() => app.close());
  registerClaudeQuotaRoutes(app, {
    async quotaAdapter() {
      selected += 1;
      throw new Error('proxy-only quota must not select an official Worker');
    },
  });

  const response = await app.inject({
    method: 'POST',
    url: '/api/accounts/claude/claude/quota',
    headers: { 'x-cat-cafe-user': 'fixture' },
    payload: { projectPath: root },
  });
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.json(), { error: 'claude_quota_account_required' });
  assert.equal(selected, 0);
  assert.equal(readClaudeQuotaView(root, 'claude'), undefined);
  const { capacity } = readClaudeRoutingAccount(proxyProfile, root, observedAt);
  assert.equal(capacity.state, 'unknown');
  assert.deepEqual(capacity.windows, []);
  assert.equal(record(owner, 0, observedAt + 1), false);
  assert.equal(
    readClaudeQuota(root, 'claude', owner.credentialVersion).samples['claude-fable-5'].windows.seven_day.utilization,
    0.86,
    'the prior official reading remains stored',
  );
  const managed = claudeExecutionAccountSnapshot(resolveByAccountRef(root, 'managed'));
  assert.equal(record(managed, 0.6), true);
  assert.ok(readClaudeQuotaView(root, 'managed'), 'an explicitly managed account remains eligible');
});
