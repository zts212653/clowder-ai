import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { resolveCatRuntimeAccount } from '../src/config/cat-runtime-account.js';
import { resolveCurationBinding } from '../src/domains/memory/curation-provider.js';
import { randomUUID } from 'node:crypto';
import { grantAgentAdapterNativeRuntime } from '../src/domains/plugin/declared/agent-adapter-native/agent-adapter-native-grant.js';
import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';
import { installSyntheticCodex, nativeId } from './helpers/synthetic-native-codex-1654.js';

function fixture(t: TestContext, accountRef?: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'issue-1654-')));
  const home = join(root, '.codex');
  mkdirSync(home);
  writeFileSync(
    join(home, 'config.toml'),
    'model_provider="cc-switch"\nmodel="native-model"\n[model_providers.cc-switch]\n' +
      'name="Fixture"\nbase_url="https://fixture.invalid/v1"\nwire_api="responses"\n' +
      'requires_openai_auth=false\nexperimental_bearer_token="fixture-only"\n',
  );
  const values = {
    HOME: root,
    USERPROFILE: root,
    CODEX_HOME: home,
    CODEX_SQLITE_HOME: home,
    CAT_CAFE_GLOBAL_CONFIG_ROOT: root,
    OPENAI_API_KEY: 'native-env-fixture',
  };
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const id = `issue-1654-${basename(root)}`;
  const base = catRegistry.tryGet('codex');
  assert.ok(base);
  catRegistry.register(id, {
    ...base.config,
    id,
    configurationSource: 'native_tool',
    clientId: 'openai',
    carrier: 'app_server',
    agentProvider: 'plugin:official.agent-codex/codex-app-server',
    mcpSupport: false,
    defaultModel: '',
    ...(accountRef ? { accountRef } : { accountRef: undefined }),
    cli: { command: 'codex', outputFormat: 'json' },
  });
  return { root, home, id };
}

test('all native readers bypass an unrelated app default while explicit bindings still resolve', (t) => {
  const f = fixture(t);
  mkdirSync(join(f.root, '.cat-cafe'));
  writeFileSync(
    join(f.root, '.cat-cafe', 'accounts.json'),
    JSON.stringify({ codex: { authType: 'api_key', clientId: 'openai', baseUrl: 'https://other.invalid/v1' } }),
  );
  writeFileSync(join(f.root, '.cat-cafe', 'credentials.json'), JSON.stringify({ codex: { apiKey: 'other-key' } }));
  const config = catRegistry.tryGet(f.id)?.config;
  assert.ok(config);
  assert.equal(resolveCatRuntimeAccount(f.root, f.id, 'openai', config), null);
  const explicit = resolveCatRuntimeAccount(f.root, f.id, 'openai', { ...config, accountRef: 'codex' });
  assert.equal(explicit?.authType, 'api_key');
  assert.equal(explicit?.apiKey, 'other-key');
});

for (const accountRef of [undefined, '   ', 'curator-api']) {
  test(`curation respects native CLI authority with ${accountRef === 'curator-api' ? 'an explicit account' : 'no explicit account'}`, (t) => {
    const f = fixture(t, accountRef);
    mkdirSync(join(f.root, '.cat-cafe'));
    writeFileSync(
      join(f.root, '.cat-cafe', 'accounts.json'),
      JSON.stringify({
        codex: { authType: 'api_key', clientId: 'openai', baseUrl: 'https://unrelated.invalid/v1' },
        'curator-api': {
          authType: 'api_key',
          clientId: 'openai',
          baseUrl: 'https://selected.invalid/v1',
          envVars: { CODEX_HOME: join(f.root, 'selected-codex'), CURATOR_ONLY: 'selected-env' },
        },
      }),
    );
    writeFileSync(
      join(f.root, '.cat-cafe', 'credentials.json'),
      JSON.stringify({ codex: { apiKey: 'unrelated-key' }, 'curator-api': { apiKey: 'selected-key' } }),
    );
    const { options } = resolveCurationBinding(f.root, f.id);
    if (accountRef === 'curator-api') {
      assert.equal(options.callbackEnv?.CODEX_AUTH_MODE, 'api_key');
      assert.equal(options.callbackEnv?.OPENAI_API_KEY, 'selected-key');
      assert.equal(options.accountEnv?.CURATOR_ONLY, 'selected-env');
      assert.equal(options.codexAccountLaunch?.accountRef, accountRef);
      assert.equal(options.codexAccountLaunch?.authMode, 'api_key');
      assert.equal(options.codexAccountLaunch?.credentialHome, join(f.root, 'selected-codex'));
    } else {
      assert.equal(options.callbackEnv?.CODEX_AUTH_MODE, undefined);
      assert.equal(options.callbackEnv?.OPENAI_API_KEY, undefined);
      assert.equal(options.accountEnv, undefined);
      assert.equal(options.codexAccountLaunch, undefined);
    }
  });
}

const instructions = 'Synthetic #1654 instructions';
const prompt = 'Synthetic input that never reaches a provider';

async function nativeCli(f, signal, resume) {
  const { admission, declaration } = officialAgentArchiveFixture('official.agent-codex', 'codex');
  const invocation = randomUUID();
  const input = {
    pluginId: admission.instance.pluginId,
    packageDigest: admission.instance.packageDigest,
    pluginInstanceId: admission.instance.pluginInstanceId,
    packageProvenance: admission.packageRecord.provenance,
    contributionId: declaration.id,
    activationSignal: signal,
    catId: f.id,
    hostSession: {
      sessionId: invocation,
      cwd: f.root,
      instructions,
      prompt,
      nativeSessionId: resume,
      resumeNativeSessionId: resume,
      hostOptions: {
        invocationId: invocation,
        executionPreferences: {
          clientId: 'openai',
          carrier: 'cli',
          configurationSource: 'native_tool',
          nativeAuthentication: true,
        },
        callbackEnv: { CODEX_AUTH_MODE: 'oauth' },
        frozenCodexMcpInput: { available: false, resolved: false, allowedWorkspaceDirs: f.root, servers: [] },
      },
    },
  };
  const grant = (action) => grantAgentAdapterNativeRuntime({ ...input, action });
  assert.deepEqual(
    await grant('openSession').prepare(
      { hostSessionId: invocation, instructions, resumeNativeSessionId: resume },
      signal,
    ),
    { allowTools: true, ...(resume ? { nativeSessionId: resume } : {}) },
  );
  const args = [
    'exec',
    ...(resume ? ['resume', resume] : []),
    '--json',
    '-c',
    'developer_instructions=' + JSON.stringify(instructions),
    '--',
    '-',
  ];
  return Array.fromAsync(await grant('startTurn').run({ hostSessionId: invocation, args, stdin: prompt }, signal));
}

test('native Codex CLI keeps the selected config-file provider on first, resumed and recreated activation', async (t) => {
  const f = fixture(t);
  const child = await installSyntheticCodex(t, f.root);
  for (const resume of [undefined, nativeId, nativeId]) {
    const activation = new AbortController();
    const frames = await nativeCli(f, activation.signal, resume);
    assert.deepEqual(frames.at(-1), { kind: 'exit', code: 0 });
    assert.ok(frames.some((frame) => frame.value?.type === 'turn.completed'));
    activation.abort();
  }
  const receipts = await child.readReceipts();
  assert.deepEqual(
    receipts.map(({ resume }) => resume),
    [null, nativeId, nativeId],
  );
  for (const receipt of receipts) {
    assert.equal(receipt.provider, 'cc-switch');
    assert.equal(receipt.home, f.home);
    assert.equal(receipt.fileBearerPresent, true);
    assert.equal(receipt.apiKeyPresent, false);
    assert.equal(receipt.ignoredConfig, false);
    assert.equal(receipt.forcedProvider, undefined);
    assert.equal(receipt.modelOverride, false);
  }
});
