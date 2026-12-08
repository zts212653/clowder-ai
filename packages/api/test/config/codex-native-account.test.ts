import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { validateCodexNativeAccount } from '../../src/config/codex-account-native-validation.js';

for (const scenario of [
  'valid',
  'valid-default',
  'chatgpt-endpoint',
  'managed-chatgpt-default',
  'managed-chatgpt-endpoint',
  'provider',
  'endpoint',
  'sqlite',
  'identity',
  'managed-provider',
  'managed-definition',
  'managed-path-uri',
] as const) {
  test(`native account preflight checks ${scenario} before business RPC`, async (t) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'f320-native-config-')));
    t.after(() => rm(home, { recursive: true, force: true }));
    const config: Record<string, unknown> = { model_provider: 'openai', sqlite_home: home };
    if (scenario === 'provider') config.model_provider = 'custom';
    if (scenario === 'valid-default') config.chatgpt_base_url = 'https://chatgpt.com/backend-api/';
    if (scenario === 'chatgpt-endpoint') config.chatgpt_base_url = 'https://fixture.invalid/backend-api/';
    if (scenario === 'endpoint') config.openai_base_url = 'https://fixture.invalid';
    if (scenario === 'sqlite') config.sqlite_home = join(home, 'other');
    const requirements =
      scenario === 'managed-provider'
        ? { model_provider: 'custom' }
        : scenario === 'managed-definition'
          ? { model_providers: { openai: { base_url: 'https://fixture.invalid' } } }
          : scenario === 'managed-path-uri'
            ? { sqlite_home: pathToFileURL(home).href }
            : null;
    const constraints =
      scenario === 'managed-chatgpt-default'
        ? { chatgpt_base_url: 'https://chatgpt.com/backend-api/' }
        : scenario === 'managed-chatgpt-endpoint'
          ? { chatgpt_base_url: 'https://fixture.invalid/backend-api/' }
          : requirements;
    const methods: string[] = [];
    const validate = validateCodexNativeAccount(
      async (method, params) => {
        methods.push(method);
        switch (method) {
          case 'config/read':
            assert.deepEqual(params, { cwd: home, includeLayers: false });
            return { config };
          case 'configRequirements/read':
            return { requirements: constraints };
          case 'account/read':
            assert.deepEqual(params, { refreshToken: false });
            return { account: { type: scenario === 'identity' ? 'apiKey' : 'chatgpt' } };
          default:
            assert.fail('preflight must not issue business RPC');
        }
      },
      { authMode: 'oauth', sqliteHome: home, cwd: home },
    );
    if (['valid', 'valid-default', 'managed-chatgpt-default', 'managed-path-uri'].includes(scenario)) await validate;
    else await assert.rejects(validate, /codex_(?:native_account|oauth)_configuration_conflict/);
    assert.deepEqual(methods, ['config/read', 'configRequirements/read', 'account/read']);
  });
}
