import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import { resolveByAccountRef } from '../src/config/account-resolver.js';
import { writeCatalogAccount } from '../src/config/catalog-accounts.js';
import { finalizeCodexAccountEnvironment } from '../src/config/codex-account-environment.js';
import {
  CODEX_API_DEFAULT_BASE_URL,
  resolveCodexAccountLaunch,
  resolveCodexApiExecutionHome,
} from '../src/config/codex-account-launch.js';
import { codexExecutionAccountSnapshot, codexGatewayCredentialVersion } from '../src/config/codex-execution-account.js';
import {
  CODEX_SHARED_DIRECTORIES,
  prepareCodexApiSharedConversationState,
} from '../src/config/codex-managed-layout.js';
import { writeCredential } from '../src/config/credentials.js';
import {
  bindCodexAccountConfiguration,
  validateCodexAccountConfiguration,
} from '../src/domains/cats/services/agents/providers/codex-app-server-account-configuration.js';
import type { AgentCarrierSession, AgentServiceOptions } from '../src/domains/cats/services/types.js';
import { projectNativeLaunch } from '../src/domains/plugin/declared/agent-adapter/project-agent-native-launch.js';
import { resolveCodexV2Gateway } from '../src/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-app-server-transport.js';
import { grantAgentAdapterCodexExec } from '../src/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-native-grant.js';
import { createPrivateCodexV2Home } from '../src/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-process.js';
import { installAmbientCodexAccount } from './helpers/f320-auth-environment.js';

async function fixture(t: TestContext) {
  installAmbientCodexAccount(t);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'f320-api-shared-')));
  const cwd = join(root, 'work');
  const stateRoot = join(root, 'oauth-home');
  const ownerHome = join(root, 'owner-descriptor');
  for (const dir of [cwd, stateRoot, ownerHome]) await mkdir(dir);
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const previous = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
  const savedRoles = catRegistry.getAllConfigs();
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = previous;
    catRegistry.reset();
    for (const [id, config] of Object.entries(savedRoles)) catRegistry.register(id, config);
  });
  return { root, cwd, stateRoot, ownerHome };
}

const model = 'gpt-5.3-codex';
const apiKey = 'selected-platform-key';

test('F320 shared-layout primitive isolates API credentials from OAuth history and config', async (t) => {
  const { cwd, stateRoot, ownerHome } = await fixture(t);
  const selected = { id: 'platform-key', authType: 'api_key' as const, apiKey };
  const launch = resolveCodexAccountLaunch(selected, { cwd, env: { CODEX_HOME: ownerHome } });
  const executionHome = resolveCodexApiExecutionHome(launch, CODEX_API_DEFAULT_BASE_URL, cwd, {});
  assert.notEqual(executionHome, stateRoot);
  await writeFile(join(stateRoot, 'auth.json'), '{"sentinel":"oauth-only"}');
  await writeFile(join(stateRoot, 'config.toml'), '# OAuth-only config');
  prepareCodexApiSharedConversationState(executionHome, stateRoot);
  const env = finalizeCodexAccountEnvironment(launch, {
    cwd,
    executionHome,
    sharedConversationRoots: { stateRoot, sqliteHome: stateRoot },
    selectedApiEnv: { OPENAI_API_KEY: apiKey },
    env: { OPENAI_API_KEY: 'ambient-key', CODEX_API_KEY: 'ambient-codex-key' },
    args: [],
  });
  assert.equal(env.CODEX_HOME, executionHome);
  assert.equal(env.CODEX_SQLITE_HOME, stateRoot);
  assert.equal(env.CODEX_API_KEY, apiKey);
  assert.equal(env.OPENAI_API_KEY, apiKey);
  for (const name of CODEX_SHARED_DIRECTORIES) {
    const link = join(executionHome, name);
    assert.ok(lstatSync(link).isSymbolicLink(), name);
    assert.equal(realpathSync(link), realpathSync(join(stateRoot, name)));
  }
  for (const name of ['auth.json', 'config.toml', 'AGENTS.md', 'hooks.json']) {
    assert.equal(existsSync(join(executionHome, name)), false, name);
  }
});

for (const baseUrl of [CODEX_API_DEFAULT_BASE_URL, 'http://127.0.0.1:1/v1']) {
  const platform = baseUrl === CODEX_API_DEFAULT_BASE_URL;
  test(`registered Codex admission: ${platform ? 'official API state sharing is currently unadmitted' : 'custom gateway keeps a private state root'}`, async (t) => {
    const { root, cwd, stateRoot } = await fixture(t);
    const accountRef = 'selected-gateway';
    const catId = createCatId('f320-app-server-fixture');
    writeCatalogAccount(root, accountRef, { clientId: 'openai', authType: 'api_key', baseUrl });
    writeCredential(accountRef, { apiKey }, root);
    catRegistry.register(catId, {
      id: catId,
      name: 'fixture',
      displayName: 'Fixture Codex',
      mentionPatterns: [],
      color: { primary: '#123456', secondary: '#ffffff' },
      avatar: '/fixture.svg',
      mcpSupport: false,
      provider: 'openai',
      clientId: 'openai',
      defaultModel: model,
      carrier: 'app_server',
      configurationSource: 'managed_account',
      accountBindingMode: 'override',
      accountRef,
      agentProvider: 'plugin:official.agent-codex/codex-app-server',
    });
    const profile = resolveByAccountRef(root, accountRef);
    assert.ok(profile);
    const descriptor = resolveCodexAccountLaunch(profile, { cwd });
    const executionAccount = codexExecutionAccountSnapshot(profile, descriptor);
    const credentialVersion = codexGatewayCredentialVersion(baseUrl, apiKey);
    const savedOptions = {
      executionAccountProjectRoot: root,
      hostSessionId: 'fixture-durable-session',
      workingDirectory: cwd,
      codexAccountLaunch: descriptor,
      codexGatewayCredentialVersion: credentialVersion,
    } satisfies AgentServiceOptions;
    const context = {
      action: 'openSession',
      cwd,
      executionAccount,
      nativeLaunch: projectNativeLaunch(catId, savedOptions),
    } as const;
    const activationSignal = new AbortController().signal;
    const sessionId = 'fixture-cli-session';
    const request = {
      pluginId: 'official.agent-codex',
      contributionId: 'codex',
      packageDigest: 'fixture-digest',
      pluginInstanceId: 'fixture-instance',
      activationSignal,
      catId,
      hostSession: {
        sessionId,
        cwd,
        instructions: 'Fixture role',
        model,
        executionAccount,
        hostOptions: {
          executionAccountProjectRoot: root,
          codexAccountLaunch: descriptor,
          codexGatewayCredentialVersion: credentialVersion,
          executionPreferences: {
            clientId: 'openai',
            carrier: 'cli',
            configurationSource: 'managed_account',
            nativeAuthentication: false,
            effort: '',
            model,
          },
        },
      },
    } as const;
    const cli = grantAgentAdapterCodexExec({ ...request, action: 'openSession' });
    assert.ok(cli?.prepare);
    t.after(() => {
      grantAgentAdapterCodexExec({ ...request, action: 'release' });
    });
    const openCli = () =>
      cli.prepare!({ hostSessionId: sessionId, instructions: request.hostSession.instructions }, t.signal);
    if (platform) {
      await assert.rejects(openCli, /gateway account is unavailable/);
      assert.throws(() => resolveCodexV2Gateway(context, model), /custom gateway binding changed or is unsupported/);
      return;
    }
    assert.equal((await openCli()).allowTools, true);
    const cliHome = resolveCodexApiExecutionHome(descriptor, baseUrl, cwd, {});
    assert.ok(existsSync(join(cliHome, 'tmp')));
    const gateway = resolveCodexV2Gateway(context, model);
    const untrustedConfig = ['-c', 'model_provider="openai"'];
    assert.throws(
      () =>
        resolveCodexV2Gateway(
          { ...context, nativeLaunch: projectNativeLaunch(catId, { ...savedOptions, cliConfigArgs: untrustedConfig }) },
          model,
        ),
      /role or frozen execution coordinates unavailable/,
    );
    const run = grantAgentAdapterCodexExec({
      ...request,
      action: 'startTurn',
      hostSession: { ...request.hostSession, prompt: 'Fixture prompt' },
    })?.run;
    assert.ok(run);
    await assert.rejects(
      run(
        {
          hostSessionId: sessionId,
          args: ['exec', '--json', ...untrustedConfig, '--', '-'],
          stdin: 'Fixture prompt',
        },
        t.signal,
      ),
      /process request is outside the Host grant/,
    );
    assert.equal(gateway.apiKey, apiKey);
    const appHome = await createPrivateCodexV2Home(cwd, gateway);
    assert.notEqual(appHome, cliHome);
    for (const home of [cliHome, appHome]) {
      assert.notEqual(home, stateRoot);
      assert.equal(existsSync(join(home, 'auth.json')), false);
    }
    writeCredential(accountRef, { apiKey: 'rotated-key' }, root);
    await assert.rejects(openCli, /execution account changed/);
    assert.throws(() => resolveCodexV2Gateway(context, model), /custom gateway binding changed/);
  });
}

test('app-server logs the selected key in memory before any business RPC and refuses another principal', async () => {
  const env = {
    CODEX_AUTH_MODE: 'api_key',
    CODEX_API_KEY: 'selected-platform-key',
    CODEX_SQLITE_HOME: '/fixture/shared',
  };
  for (const observed of [{ type: 'apiKey' }, { type: 'chatgpt', email: 'other@example.com' }, null]) {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const wire = bindCodexAccountConfiguration({} as AgentCarrierSession, { env, cwd: '/fixture/work' } as never);
    const validation = validateCodexAccountConfiguration(wire, async (method, params) => {
      calls.push({ method, params });
      if (method === 'config/read') return { config: {} };
      if (method === 'configRequirements/read') return { requirements: null };
      if (method === 'account/login/start') return { type: 'apiKey' };
      return { account: observed };
    });
    if (observed?.type === 'apiKey') await validation;
    else await assert.rejects(validation, /codex_native_account_configuration_conflict:auth_mode/);
    const login = calls.findIndex((call) => call.method === 'account/login/start');
    assert.ok(login >= 0, 'the API key is supplied through the native login, not a file');
    assert.deepEqual(calls[login].params, { type: 'apiKey', apiKey: 'selected-platform-key' });
    assert.ok(login < calls.findIndex((call) => call.method === 'account/read'));
  }
});
