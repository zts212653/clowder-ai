import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { finalizeCodexAccountEnvironment } from '../src/config/codex-account-environment.js';
import { resolveCodexAccountLaunch } from '../src/config/codex-account-launch.js';
import { validateCodexNativeAccount } from '../src/config/codex-account-native-validation.js';
import { installAmbientCodexAccount } from './helpers/f320-auth-environment.js';

async function fixture(t: TestContext) {
  installAmbientCodexAccount(t);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'f320-api-overrides-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const account = { id: 'selected-b', authType: 'api_key' as const, apiKey: 'selected-key-b', envVars: { HOME: root } };
  const descriptor = resolveCodexAccountLaunch(account, { cwd: root, env: { HOME: root } });
  return { root, account, descriptor };
}

test('API rejects whole tables, credential/header/routing subfields and accepted CLI spellings', async (t) => {
  const f = await fixture(t);
  for (const expression of [
    'model_provider="other"',
    'model_providers={custom={env_key="F320_MCP_TOKEN"}}',
    'model_providers.custom={auth={command="false"}}',
    'model_providers.custom.auth.command="false"',
    'model_providers.custom.experimental_bearer_token="fixture"',
    'model_providers.custom.requires_openai_auth=true',
    'model_providers.custom.base_url="http://127.0.0.1:1"',
    'model_providers.custom.env_http_headers.OpenAI-Organization="F320_MCP_TOKEN"',
    'model_providers.custom.http_headers.Authorization="fixture"',
    'chatgpt_base_url="http://127.0.0.1:1"',
    'sqlite_home="/tmp/unselected-state"',
    'cli_auth_credentials_store="keyring"',
  ])
    for (const memberConfigArgs of [
      ['--config', expression],
      ['-c', expression],
      [`--config=${expression}`],
      [`-c=${expression}`],
      [`-c${expression}`],
    ])
      assert.throws(
        () =>
          finalizeCodexAccountEnvironment(f.descriptor, {
            cwd: f.root,
            env: {},
            selectedApiEnv: { OPENAI_API_KEY: f.account.apiKey },
            args: [],
            memberConfigArgs,
          }),
        /codex_api_account_configuration_conflict/,
      );
});

test('API RPC overlays cannot change the owned provider, but ordinary API preferences and auto remain usable', async (t) => {
  const f = await fixture(t);
  for (const memberConfigArgs of [['--oss'], ['--profile', 'work'], ['-pwork'], ['--local-provider=ollama']])
    assert.throws(
      () =>
        finalizeCodexAccountEnvironment(f.descriptor, {
          cwd: f.root,
          env: {},
          args: [],
          memberConfigArgs,
        }),
      /codex_api_account_configuration_conflict/,
    );
  for (const rpcConfig of [
    { model_provider: 'openai' },
    { 'model_providers.custom.env_key': 'F320_MCP_TOKEN' },
    { model_providers: { custom: { env_http_headers: { 'OpenAI-Project': 'F320_MCP_TOKEN' } } } },
  ]) {
    const requests: string[] = [];
    await assert.rejects(
      () =>
        validateCodexNativeAccount(
          async (method) => {
            requests.push(method);
            if (method === 'config/read') return { config: {} };
            if (method === 'configRequirements/read') return { requirements: null };
            return { account: null };
          },
          { authMode: 'api_key', sqliteHome: f.root, cwd: f.root },
          rpcConfig,
        ),
      /codex_api_account_configuration_conflict/,
    );
    assert.ok(requests.every((method) => !method.startsWith('thread/')));
  }
  assert.doesNotThrow(() =>
    finalizeCodexAccountEnvironment(f.descriptor, {
      cwd: f.root,
      env: {},
      selectedApiEnv: { OPENAI_API_KEY: f.account.apiKey },
      args: [],
      memberConfigArgs: ['-c', 'model_reasoning_effort="low"', '-c', 'model_providers.custom.request_max_retries=2'],
      rpcConfig: { model: 'fixture-model', mcp_servers: { fixture: { enabled: false } } },
    }),
  );
  const auto = resolveCodexAccountLaunch(f.account, { cwd: f.root, authMode: 'auto' });
  assert.doesNotThrow(() =>
    finalizeCodexAccountEnvironment(auto, {
      cwd: f.root,
      env: {},
      args: [],
      memberConfigArgs: ['-c', 'model_provider="openai"'],
    }),
  );
});
