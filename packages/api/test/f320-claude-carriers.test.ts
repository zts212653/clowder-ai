import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCatId } from '@cat-cafe/shared';
import { accountToRuntimeProfile } from '../src/config/account-resolver.js';
import { applyClaudeTokenAccountEnv, claudeExecutionAccountSnapshot } from '../src/config/claude-token-account.js';
import { prepareClaudeSdkLaunch } from '../src/domains/cats/services/agents/providers/claude-sdk-launch.js';
import { claudeSdkRuntimeFixture } from './helpers/claude-sdk-runtime-fixture.js';
import { fakeL0Compiler } from './helpers/fake-l0-compiler.js';

const tokenA = 'sk-ant-oat01-fixture-account-A';
const tokenB = 'sk-ant-oat01-fixture-account-B';
const callbackEnv = { CAT_CAFE_ANTHROPIC_PROFILE_MODE: 'subscription' };
const options = {
  callbackEnv,
  accountEnv: { CLAUDE_CODE_OAUTH_TOKEN: tokenA },
  claudeTokenAccount: true,
  sessionId: '11111111-1111-4111-8111-111111111111',
};
test('SDK launch preserves host/session and freezes the selected token over alternate auth', async (t) => {
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
  });
  const host = process.env.HOME;
  for (const k of [
    'ANTHROPIC_UNIX_SOCKET',
    'ANTHROPIC_API_KEY',
    'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
    'CLAUDE_CODE_USE_BEDROCK',
  ])
    process.env[k] = 'ambient-account';
  const prepare = () =>
    prepareClaudeSdkLaunch({
      runtime: claudeSdkRuntimeFixture(),
      catId: createCatId('opus'),
      model: 'claude-opus-4-6',
      prompt: 'fixture',
      l0CompilerFn: fakeL0Compiler,
      abortController: new AbortController(),
      options,
    });
  const a = await prepare();
  options.accountEnv.CLAUDE_CODE_OAUTH_TOKEN = tokenB;
  const b = await prepare();
  assert.equal(a.sdkOptions.env?.CLAUDE_CODE_OAUTH_TOKEN, tokenA);
  assert.equal(b.sdkOptions.env?.CLAUDE_CODE_OAUTH_TOKEN, tokenB);
  assert.equal(a.sdkOptions.env?.HOME, host);
  assert.equal(a.sdkOptions.resume, b.sdkOptions.resume);
  for (const k of [
    'ANTHROPIC_UNIX_SOCKET',
    'ANTHROPIC_API_KEY',
    'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
    'CLAUDE_CODE_USE_BEDROCK',
  ])
    assert.equal(a.sdkOptions.env?.[k], undefined);
  const env: Record<string, string | null> = {
    CLAUDE_CODE_OAUTH_TOKEN: tokenA,
    ANTHROPIC_BASE_URL: 'http://foreign',
    CLAUDE_CONFIG_DIR: '/shared',
  };
  applyClaudeTokenAccountEnv(env, true);
  assert.equal(env.CLAUDE_CONFIG_DIR, '/shared');
  assert.equal(env.ANTHROPIC_BASE_URL, null);
  const profile = accountToRuntimeProfile(
    'a',
    { authType: 'oauth', clientId: 'anthropic', claude: { kind: 'long_lived_token' } },
    { accessToken: tokenA },
  );
  const snapshot = claudeExecutionAccountSnapshot(profile);
  assert.equal(snapshot.accountRef, 'a');
  assert.ok(!JSON.stringify(snapshot).includes(tokenA));
  assert.throws(
    () =>
      accountToRuntimeProfile('missing', {
        authType: 'oauth',
        clientId: 'anthropic',
        claude: { kind: 'long_lived_token' },
      }),
    /missing_or_expired/,
  );
});
test('token settings retain normal settings, override helper/key auth, and reject competing token sources', async () => {
  const { composeClaudeTokenSettingsDocument } = await import('../src/config/claude-token-settings.js');
  const root = mkdtempSync(join(tmpdir(), 'f320-settings-'));
  const saved = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = root;
  try {
    writeFileSync(
      join(root, 'settings.json'),
      JSON.stringify({ env: { ANTHROPIC_API_KEY: 'other' }, apiKeyHelper: 'echo other' }),
    );
    const before = JSON.parse(
      await import('node:fs').then((fs) => fs.readFileSync(join(root, 'settings.json'), 'utf8')),
    );
    const overlay = JSON.parse(
      await composeClaudeTokenSettingsDocument(
        JSON.stringify({
          model: 'kept',
          hooks: { Stop: [] },
          env: { MY_SETTING: 'kept', ANTHROPIC_API_KEY: 'operator-other' },
        }),
        root,
      ),
    );
    assert.equal(overlay.env.ANTHROPIC_API_KEY, '');
    assert.equal(overlay.apiKeyHelper, '');
    assert.equal(overlay.env.MY_SETTING, 'kept');
    assert.equal(overlay.model, 'kept');
    assert.deepEqual(overlay.hooks, { Stop: [] });
    assert.deepEqual(
      JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(join(root, 'settings.json'), 'utf8'))),
      before,
    );
    writeFileSync(join(root, 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: tokenB } }));
    await assert.rejects(composeClaudeTokenSettingsDocument(undefined, root), /claude_token_settings_conflict/);
    await assert.doesNotReject(composeClaudeTokenSettingsDocument(undefined, root, []));
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(root, { recursive: true, force: true });
  }
});
