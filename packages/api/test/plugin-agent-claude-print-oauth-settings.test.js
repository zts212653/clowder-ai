import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { resolveByAccountRef } from '../dist/config/account-resolver.js';
import { writeCatalogAccount } from '../dist/config/catalog-accounts.js';
import { CLAUDE_TOKEN_AUTH_KEYS, claudeExecutionAccountSnapshot } from '../dist/config/claude-token-account.js';
import { writeCredential } from '../dist/config/credentials.js';
import { grantAgentAdapterClaudePrint } from '../dist/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-native-grant.js';
import { buildClaudePrintAccountEnv } from '../dist/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-print-account.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';

const token = 'sk-ant-oat01-isolated-selected-token';
const competing = 'synthetic-competitor';
const injected = { ANTHROPIC_API_KEY: 'synthetic-api-key', CLAUDE_CODE_OAUTH_TOKEN: 'synthetic-wrong-token' };

test('the official print environment preserves only the selected OAuth token', () => {
  const env = buildClaudePrintAccountEnv(
    { accountEnv: injected },
    'isolated-test-home',
    false,
    {
      CLAUDE_CODE_OAUTH_TOKEN: token,
    },
    false,
  );
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, token);
  assert.equal(env.USER, undefined);
  for (const key of CLAUDE_TOKEN_AUTH_KEYS) assert.equal(env[key], null, key);
  assert.doesNotMatch(JSON.stringify(env), /synthetic-(api-key|wrong-token)/);
});

test('the macOS native subscription print environment forwards USER for Keychain lookup', (t) => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const previousUser = process.env.USER;
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  process.env.USER = 'fixture-macos-user';
  t.after(() => {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    if (previousUser === undefined) delete process.env.USER;
    else process.env.USER = previousUser;
  });

  const nativeEnv = buildClaudePrintAccountEnv({}, 'isolated-native-home', true, {}, false);
  assert.equal(nativeEnv.USER, 'fixture-macos-user');

  const managedEnv = buildClaudePrintAccountEnv({}, 'isolated-managed-home', false, {}, false);
  assert.equal(managedEnv.USER, undefined);
});

for (const source of ['project', 'local', 'user', 'clean']) {
  test(`the ordinary official print grant checks managed OAuth ${source} settings before launch`, async (t) => {
    assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1');
    const parent = resolve(tmpdir());
    const root = await mkdtemp(join(parent, 'claude-print-oauth-settings-'));
    const activation = new AbortController();
    const previous = process.env;
    process.env = {
      ...previous,
      CAT_CAFE_CONFIG_ROOT: root,
      CAT_CAFE_GLOBAL_CONFIG_ROOT: root,
      CAT_CAFE_DATA_DIR: join(root, 'data'),
      PATH: `${root}${delimiter}${previous.PATH ?? ''}`,
    };
    t.after(async () => {
      activation.abort();
      process.env = previous;
      invalidateCliCommand('claude');
      assert.equal(dirname(root), parent);
      await rm(root, { recursive: true, force: true, maxRetries: 4 });
    });
    const windows = process.platform === 'win32';
    const command = join(root, windows ? 'claude.cmd' : 'claude');
    await writeFile(command, windows ? '@exit /b 1\r\n' : '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    invalidateCliCommand('claude');
    const resolved = resolveCliCommand('claude');
    assert.equal(windows ? resolved?.toLowerCase() : resolved, windows ? command.toLowerCase() : command);
    const ref = 'fixture-subscription';
    writeCatalogAccount(root, ref, { clientId: 'anthropic', authType: 'oauth', claude: { kind: 'long_lived_token' } });
    writeCredential(ref, { accessToken: token }, root);
    const profile = resolveByAccountRef(root, ref);
    assert.ok(profile);
    const account = claudeExecutionAccountSnapshot(profile);
    let recorderCalls = 0;
    const scope = { sessionId: 'host-test', cwd: root, instructions: 'test instructions', prompt: 'test prompt' };
    const request = {
      pluginId: 'official.agent-claude-code',
      contributionId: 'claude-code',
      packageDigest: 'fixture-digest',
      pluginInstanceId: 'fixture-instance',
      catId: 'opus',
      activationSignal: activation.signal,
      hostSession: {
        ...scope,
        executionAccount: account,
        hostOptions: {
          executionAccountProjectRoot: root,
          executionPreferences: {
            clientId: 'anthropic',
            carrier: 'cli',
            configurationSource: 'managed_account',
            model: '',
            effort: '',
            nativeAuthentication: false,
          },
          async beforeProviderLaunch() {
            recorderCalls += 1;
            throw new Error('fixture stops before launch');
          },
        },
      },
    };
    const prepare = grantAgentAdapterClaudePrint({ ...request, action: 'openSession' })?.prepare;
    assert.ok(prepare);
    const { agentFile } = await prepare(
      { hostSessionId: scope.sessionId, instructions: scope.instructions },
      activation.signal,
    );
    assert.ok(agentFile);
    if (source !== 'clean') {
      const settings =
        source === 'user'
          ? join(dirname(dirname(agentFile)), 'settings.json')
          : join(root, '.claude', source === 'project' ? 'settings.json' : 'settings.local.json');
      await mkdir(dirname(settings), { recursive: true });
      await writeFile(settings, JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: competing } }));
    }
    const run = grantAgentAdapterClaudePrint({ ...request, action: 'startTurn' })?.run;
    assert.ok(run);
    const result = run(
      {
        hostSessionId: scope.sessionId,
        stdin: scope.prompt,
        args: [
          '--print',
          '--verbose',
          '--output-format',
          'stream-json',
          '--system-prompt-file',
          agentFile,
          '--tools',
          '',
          '--strict-mcp-config',
          '--setting-sources',
          '',
        ],
      },
      activation.signal,
    );
    if (source === 'clean') {
      await assert.rejects(result, /fixture stops before launch/);
      assert.equal(recorderCalls, 1);
      const document = await readFile(join(dirname(agentFile), 'token-settings.json'), 'utf8');
      assert.equal(JSON.parse(document).apiKeyHelper, '');
      assert.equal(JSON.parse(document).env.ANTHROPIC_API_KEY, '');
      assert.ok(!document.includes(token));
    } else {
      await assert.rejects(result, { message: 'claude_token_settings_conflict' });
      assert.equal(recorderCalls, 0);
    }
  });
}
