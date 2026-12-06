import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createCatId } from '@cat-cafe/shared';
import { accountToRuntimeProfile, validateRuntimeProviderBinding } from '../src/config/account-resolver.js';
import { prepareClaudeSdkLaunch } from '../src/domains/cats/services/agents/providers/claude-sdk-launch.js';
import { claudeSdkRuntimeFixture } from './helpers/claude-sdk-runtime-fixture.js';
import { fakeL0Compiler } from './helpers/fake-l0-compiler.js';

const savedModel = process.env.CAT_OPUS_MODEL;
before(() => {
  process.env.CAT_OPUS_MODEL = 'claude-opus-4-6';
});
after(() => {
  if (savedModel === undefined) delete process.env.CAT_OPUS_MODEL;
  else process.env.CAT_OPUS_MODEL = savedModel;
});
const token = 'sk-ant-oat01-fixture-selected-A';
const selected = { claudeTokenAccount: true, accountEnv: { CLAUDE_CODE_OAUTH_TOKEN: token } };
test('managed Claude secrets are admitted only to the native anthropic client', () => {
  const profile = accountToRuntimeProfile(
    'fixture',
    {
      authType: 'oauth',
      clientId: 'anthropic',
      claude: { kind: 'long_lived_token' },
    },
    { accessToken: token },
  );
  assert.equal(validateRuntimeProviderBinding('anthropic', profile), null);
  for (const client of ['acp', 'catagent', 'openai', 'google', 'kimi', 'opencode'] as const)
    assert.ok(validateRuntimeProviderBinding(client, profile), `${client} must not receive the private token`);
});

test('SDK checks exactly the sources it passes, including its empty read-only source list', async () => {
  const root = mkdtempSync(join(tmpdir(), 'f320-sdk-sources-'));
  const saved = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = root;
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'other' } }));
  const prepare = (readOnly: boolean) =>
    prepareClaudeSdkLaunch({
      runtime: claudeSdkRuntimeFixture(),
      catId: createCatId('opus'),
      model: 'claude-opus-4-6',
      prompt: 'fixture',
      l0CompilerFn: fakeL0Compiler,
      abortController: new AbortController(),
      options: {
        ...selected,
        workingDirectory: root,
        ...(readOnly ? { toolExecutionPolicy: { mode: 'read_only' as const } } : {}),
      },
    });
  try {
    await assert.rejects(prepare(false), /claude_token_settings_conflict/);
    const readOnly = await prepare(true);
    assert.deepEqual(readOnly.sdkOptions.settingSources, []);
    assert.equal(readOnly.sdkOptions.env?.CLAUDE_CODE_OAUTH_TOKEN, token);
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(root, { recursive: true, force: true });
  }
});
