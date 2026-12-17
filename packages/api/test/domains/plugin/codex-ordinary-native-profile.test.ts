import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { resolveByAccountRef } from '../../../src/config/account-resolver.js';
import { resolveManagedMcpEntrypoint } from '../../../src/config/capabilities/managed-mcp-config.js';
import { writeCatalogAccount } from '../../../src/config/catalog-accounts.js';
import { resolveCodexAccountLaunch } from '../../../src/config/codex-account-launch.js';
import { captureCodexLaunchPolicy } from '../../../src/config/codex-cli.js';
import {
  codexExecutionAccountSnapshot,
  codexGatewayCredentialVersion,
} from '../../../src/config/codex-execution-account.js';
import { describeCodexManagedLayout, prepareCodexManagedLayout } from '../../../src/config/codex-managed-layout.js';
import { codexV2OAuthBindings } from '../../../src/config/native-accounts/codex-app-server-history-owner.js';
import { createCodexAppServerTransport } from '../../../src/config/native-accounts/codex-app-server-session.js';
import { readCodexV2OAuthScope } from '../../../src/config/native-accounts/codex-managed-app-server-scope.js';
import {
  planOrdinaryCodexProcess,
  readOrdinaryCodexScope,
} from '../../../src/config/native-accounts/codex-ordinary-launch.js';
import { captureCodexOrdinaryNativeProfile } from '../../../src/config/native-accounts/codex-ordinary-native-profile.js';
import { createWin32PrivateDirectory } from '../../../src/config/win32-fs-security.js';
import { createAgentInteractionPort } from '../../../src/domains/plugin/declared/agent-adapter/agent-interaction-port.js';
import { bindWindowsProviderHostScope } from '../../../src/utils/windows-provider-host.js';
import { loadCodexFixturePackage, signedCodexAppServerArgs } from '../../helpers/declared-codex-exec.js';
import { officialAgentArchiveFixture } from '../../helpers/official-agent-archive-fixture.js';

const officialPackage = officialAgentArchiveFixture('official.agent-codex', 'codex-app-server');

test('freezes selected native profile coordinates without reading authentication bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-native-profile-'));
  const home = join(root, '.codex');
  const cwd = join(root, 'workspace');
  await Promise.all([mkdir(home), mkdir(cwd)]);
  const env = { HOME: root, CODEX_HOME: home };
  const first = captureCodexOrdinaryNativeProfile(cwd, env);
  assert.equal(first.provider, 'openai');
  await mkdir(join(home, 'auth.json'));
  assert.deepEqual(captureCodexOrdinaryNativeProfile(cwd, env), first);
  assert.notEqual(captureCodexOrdinaryNativeProfile(cwd, { ...env, CODEX_HOME: cwd }).revision, first.revision);
  await writeFile(join(home, 'config.toml'), 'cli_auth_credentials_store = "keyring"\n');
  assert.throws(() => captureCodexOrdinaryNativeProfile(cwd, env), /codex_native_login_unavailable/);
});

test('ordinary question grant owns card provenance and rejects a foreign, repeated or revoked request', async () => {
  const owner = {
    userId: 'private-owner',
    threadId: 'private-thread',
    catId: 'private-role',
    invocationId: 'private-turn',
  };
  const requests = [];
  const invalidated = [];
  let current = true;
  const signal = new AbortController().signal;
  const grant = createAgentInteractionPort({
    audit: owner,
    interactionPort: {
      async request(question) {
        requests.push(question);
        return { kind: 'answers', answers: { choose: ['Yes'] } };
      },
      async invalidateInvocation(id) {
        invalidated.push(id);
      },
    },
    owner: { ...owner, executionId: owner.invocationId },
    nativeId: 'native-bound-id',
    providerId: 'openai',
    questionMethod: 'item/tool/requestUserInput',
    questionTitle: 'Codex 需要你的回答',
    elicitationMethod: 'mcpServer/elicitation/request',
    signal,
    isCurrent: () => current,
  });
  assert.ok(grant);
  const provider = {
    providerId: 'openai',
    method: 'item/tool/requestUserInput',
    requestId: 7,
    threadId: 'native-bound-id',
    turnId: 'native-turn',
    itemId: 'native-item',
  };
  const questions = [{ id: 'choose', header: 'Choose', question: 'Do you choose Yes?' }];
  await assert.rejects(grant.requestInteraction({ provider: { ...provider, threadId: 'foreign' }, questions }, signal));
  assert.deepEqual(await grant.requestInteraction({ provider, questions, owner: { userId: 'foreign' } }, signal), {
    kind: 'answers',
    answers: { choose: ['Yes'] },
  });
  assert.deepEqual(requests[0].owner, owner);
  await assert.rejects(grant.requestInteraction({ provider, questions }, signal));
  current = false;
  await assert.rejects(grant.requestInteraction({ provider: { ...provider, requestId: 8 }, questions }, signal));
  await grant.close();
  assert.deepEqual(invalidated, [owner.invocationId]);
});

test('an ordinary saved UUID with no matching native account receipt never enters the Worker or opens a Job', async (t) => {
  if (process.platform !== 'win32') return;
  const root = await mkdtemp(join(tmpdir(), 'codex-native-preflight-'));
  const home = join(root, '.codex');
  const cwd = join(root, 'workspace');
  const policy = join(root, 'policy');
  await Promise.all([mkdir(home), mkdir(cwd), mkdir(policy)]);
  const original = { ProgramData: process.env.ProgramData, CAT_CAFE_DATA_DIR: process.env.CAT_CAFE_DATA_DIR };
  process.env.ProgramData = policy;
  process.env.CAT_CAFE_DATA_DIR = root;
  t.after(() => {
    Object.entries(original).forEach(([key, value]) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  });
  const profileEnv = { HOME: root, CODEX_HOME: home };
  await mkdir(join(home, 'auth.json'));
  const catId = 'fixture-codex';
  t.mock.method(catRegistry, 'tryGet', () => ({
    config: {
      clientId: 'openai',
      carrier: 'app_server',
      configurationSource: 'native_tool',
      agentProvider: 'plugin:official.agent-codex/codex-app-server',
      mcpSupport: false,
    },
  }));
  const transport = createCodexAppServerTransport()(officialPackage.admission, officialPackage.declaration, async () =>
    assert.fail('unowned session reached the Worker'),
  );
  assert.ok(transport);
  const capture = transport.captureInvocationOptionsFor?.(catId);
  assert.ok(capture);
  const captured = await capture({ workingDirectory: cwd, accountEnv: profileEnv, mcpSupport: false });
  const job = {
    execution: { invocationId: 'fixture-turn', catId, userId: 'fixture-user', threadId: 'fixture-thread' },
    async take() {
      assert.fail('unowned session started a native Job');
    },
  };
  const nativeLaunch = {
    catId,
    durableSessionId: 'fixture-logical-session',
    projectRoot: root,
    workingDirectory: cwd,
    unsupportedFeatures: false,
    codexOrdinary: { profile: captured.codexOrdinaryNativeProfile, policy: captureCodexLaunchPolicy({}) },
  };
  const context = {
    action: 'openSession' as const,
    invocationId: 'fixture-turn',
    cwd,
    accountEnv: profileEnv,
    nativeLaunch,
  };
  const launchPlan = await planOrdinaryCodexProcess(
    await readOrdinaryCodexScope(context, job),
    new AbortController().signal,
  );
  assert.deepEqual(launchPlan.nativePolicy, { sandbox: 'danger-full-access', approvalPolicy: 'on-request' });
  const launchArgs: string[] = await signedCodexAppServerArgs(t, launchPlan);
  assert.ok(launchArgs.includes('apps._default.default_tools_approval_mode="writes"'));
  assert.equal(launchArgs.filter((arg) => arg === 'features.plugins=false').length, 1);
  assert.ok(!launchArgs.some((arg) => arg.startsWith('features.apps=')));
  assert.ok(launchArgs.includes('features.hooks=true'));
  assert.ok(
    launchArgs.some((arg) => arg.includes('native-effect-target-guard.mjs') && arg.includes('secret-native-hook.mjs')),
  );
  const launchCredential = 'fixture-host-private-token';
  const credentialFile = join(root, 'invocation-mcp.json');
  await writeFile(
    credentialFile,
    JSON.stringify({ invocationId: context.invocationId, callbackToken: launchCredential }),
  );
  const toolNames = ['list_threads', 'get_message'];
  const operations: string[] = [];
  const mcpServer = createServer(async (req, res) => {
    assert.match(req.url ?? '', /^\/api\/member-mcp\/mcp\?shared=1&family=collab$/);
    assert.equal(req.headers['x-invocation-id'], context.invocationId);
    assert.equal(req.headers['x-callback-token'], launchCredential);
    if (req.method !== 'POST') return res.writeHead(405).end();
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString('utf8'));
    operations.push(body.method);
    if (body.id === undefined) return res.writeHead(202).end();
    const result =
      body.method === 'initialize'
        ? {
            protocolVersion: body.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1' },
          }
        : { tools: toolNames.map((name) => ({ name, inputSchema: { type: 'object' } })) };
    return res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
  });
  await new Promise<void>((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        mcpServer.closeAllConnections();
        mcpServer.close(() => resolve());
      }),
  );
  const address = mcpServer.address();
  assert.ok(address && typeof address !== 'string');
  const base = await readOrdinaryCodexScope(context, job);
  const mcpPlan = await planOrdinaryCodexProcess(
    {
      ...base,
      role: { ...base.role, mcpSupport: true },
      inherited: { ...base.inherited, NO_PROXY: '.internal.example', no_proxy: 'second.example' },
      ordinary: {
        ...base.ordinary,
        mcp: {
          available: true,
          resolved: true,
          allowedWorkspaceDirs: cwd,
          servers: [
            {
              source: 'cat-cafe',
              name: 'cat-cafe-collab',
              enabled: true,
              catCafe: true,
              plugin: false,
              command: process.execPath,
              args: [resolveManagedMcpEntrypoint('collab.js')],
              workingDir: cwd,
            },
          ],
        },
        callbackEnv: {
          CAT_CAFE_CAT_ID: catId,
          CAT_CAFE_INVOCATION_ID: context.invocationId,
          CAT_CAFE_API_URL: `http://127.0.0.1:${address.port}`,
          CAT_CAFE_MCP_TRANSPORT: 'shared',
          CAT_CAFE_CREDENTIAL_FILE: credentialFile,
        },
      },
    },
    new AbortController().signal,
  );
  const hostInventory = ['initialize', 'notifications/initialized', 'tools/list'];
  assert.deepEqual(operations, hostInventory, 'the Host launch plan performs one admitted MCP inventory');
  assert.deepEqual(mcpPlan.mcpPolicy, [{ name: 'cat-cafe-collab', approvalMode: 'approve', scopedGateway: true }]);
  const mcpArgs: string[] = await signedCodexAppServerArgs(t, mcpPlan);
  assert.ok(mcpArgs.some((arg) => arg.includes('env_http_headers')));
  assert.ok(!mcpArgs.some((arg) => arg.includes(launchCredential)));
  assert.ok(mcpPlan.credentials.includes(launchCredential));
  assert.equal(mcpPlan.env.NO_PROXY, '.internal.example,second.example,localhost,127.0.0.1,::1');
  assert.equal(mcpPlan.env.no_proxy, mcpPlan.env.NO_PROXY);
  const result = await bindWindowsProviderHostScope(async function* () {
    yield await transport(
      'openSession',
      { sessionId: 'fixture-turn', instructions: 'Fixture role.' },
      new AbortController().signal,
      {
        ...context,
        requestedNativeSessionId: '019a643b-2c83-7d82-81fc-b1b6498e2f8a',
      },
    );
  }, job).next();
  assert.deepEqual(result.value, {
    ok: false,
    code: 'failed',
    reason: 'Ownership of the saved Codex OAuth history could not be verified',
  });
  assert.deepEqual(operations, hostInventory, 'the Worker does not duplicate the Host MCP inventory request');
  const early = createCodexAppServerTransport()(
    officialPackage.admission,
    officialPackage.declaration,
    async (_action, params, signal, grant) => {
      assert.deepEqual(params.mcpPolicy, [], 'ordinary MCP-off still issues a private inventory plan');
      const refused = grant
        .openProcess({ hostSessionId: 'fixture-turn', args: ['app-server'] }, signal)
        .catch(() => undefined);
      assert.equal(await grant.authorizeAccount('a'.repeat(64), signal), false);
      await refused;
      return { ok: false, code: 'failed', reason: 'Fixture process unavailable' };
    },
  );
  assert.ok(early);
  const noChild = {
    execution: job.execution,
    async take() {
      throw new Error('fixture process deliberately unavailable');
    },
  };
  const refused = await bindWindowsProviderHostScope(async function* () {
    yield await early(
      'openSession',
      { sessionId: 'fixture-turn', instructions: 'Fixture role.' },
      new AbortController().signal,
      context,
    );
  }, noChild).next();
  assert.deepEqual(refused.value, { ok: false, code: 'failed', reason: 'Fixture process unavailable' });
});

test('one ordinary-capable archive retains managed OAuth and API-key imports, while missing native facts fail closed', async (t) => {
  if (process.platform !== 'win32') return;
  const root = await mkdtemp(join(tmpdir(), 'codex-v2-cohorts-'));
  const cwd = join(root, 'workspace');
  const data = join(root, 'data');
  const homes = {
    ProgramData: join(root, 'program-data'),
    HOME: root,
    CODEX_HOME: join(root, 'native-home'),
    CODEX_SQLITE_HOME: join(root, 'native-sqlite'),
    USERPROFILE: root,
    CAT_CAFE_GLOBAL_CONFIG_ROOT: root,
    CAT_CAFE_CONFIG_ROOT: root,
    CAT_CAFE_DATA_DIR: data,
  };
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all([cwd, homes.ProgramData].map((path) => mkdir(path)));
  createWin32PrivateDirectory(data);
  const prev = Object.entries(homes).map(([key]) => [key, process.env[key]]);
  Object.assign(process.env, homes);
  t.after(() => {
    for (const [key, value] of prev) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const roleRef = 'plugin:official.agent-codex/codex-app-server';
  const roles = {
    ordinary: { id: 'ordinary', configurationSource: 'native_tool', mcpSupport: false },
    oauth: {
      id: 'oauth',
      configurationSource: 'managed_account',
      accountRef: 'codex-019a643b-2c83-7d82-81fc-b1b6498e2f8a',
      mcpSupport: false,
    },
    gateway: { id: 'gateway', configurationSource: 'managed_account', accountRef: 'custom-gateway', mcpSupport: false },
  };
  t.mock.method(catRegistry, 'tryGet', (catId: keyof typeof roles) => {
    const selected = roles[catId];
    return (
      selected && {
        config: {
          ...selected,
          clientId: 'openai',
          carrier: 'app_server',
          agentProvider: roleRef,
          accountBindingMode: 'override',
        },
      }
    );
  });
  const managed = prepareCodexManagedLayout(describeCodexManagedLayout(root, roles.oauth.accountRef));
  const identity = { userId: 'fixture-user', workspaceId: 'fixture-workspace' };
  const idToken =
    'x.' +
    Buffer.from(
      JSON.stringify({
        'https://api.openai.com/auth': {
          chatgpt_user_id: identity.userId,
          chatgpt_account_id: identity.workspaceId,
        },
      }),
    ).toString('base64url') +
    '.x';
  await writeFile(
    join(managed.credentialHome, 'auth.json'),
    JSON.stringify({
      tokens: { id_token: idToken, access_token: 'synthetic-only', account_id: identity.workspaceId },
    }),
  );
  writeCatalogAccount(root, roles.oauth.accountRef, {
    clientId: 'openai',
    authType: 'oauth',
    codex: { ...managed, identity },
  });
  const baseUrl = 'https://codex-fixture.example.invalid/v1';
  const apiKey = 'fixture-gateway-secret';
  writeCatalogAccount(root, roles.gateway.accountRef, { clientId: 'openai', authType: 'api_key', baseUrl });
  await writeFile(
    join(root, '.cat-cafe', 'credentials.json'),
    JSON.stringify({ [roles.gateway.accountRef]: { apiKey } }),
  );
  const resolver = createCodexAppServerTransport();
  const NativeId = '019a643b-2c83-7d82-81fc-b1b6498e2f8a';
  const sent: { resume: unknown; accountProofPort: boolean }[] = [];
  const handled = { ok: false, code: 'failed', reason: 'fixture reached the selected module' };
  const { packageRoot, manifest } = await loadCodexFixturePackage(t);
  const declaration = manifest.adapters.find(({ id }) => id === 'codex');
  assert.ok(declaration);
  assert.deepEqual([...declaration.carriers].sort(), ['app_server', 'cli']);
  assert.ok(declaration.legacyRefs?.includes('plugin:official.agent-codex/codex-app-server'));
  const transport = resolver(
    officialPackage.admission,
    { ...declaration, protocolVersion: manifest.protocolVersion },
    async (_action, params, _signal, grant) => {
      assert.equal(typeof grant?.openProcess, 'function');
      sent.push({ resume: params.resume, accountProofPort: Boolean(grant?.authorizeAccount) });
      return handled;
    },
    packageRoot,
  );
  assert.ok(transport);
  const signal = new AbortController().signal;
  const session = (catId: 'oauth' | 'gateway') => {
    const role = roles[catId];
    const profile = resolveByAccountRef(root, role.accountRef);
    assert.ok(profile);
    const descriptor = resolveCodexAccountLaunch(profile, { cwd });
    const invocationId = 'fixture-' + catId;
    return {
      action: 'openSession' as const,
      invocationId,
      cwd,
      requestedNativeSessionId: NativeId,
      executionAccount: codexExecutionAccountSnapshot(profile, descriptor),
      nativeLaunch: {
        catId,
        descriptor,
        workingDirectory: cwd,
        projectRoot: root,
        durableSessionId: 'durable-' + catId,
        credentialVersion: catId === 'gateway' ? codexGatewayCredentialVersion(baseUrl, apiKey) : undefined,
        unsupportedFeatures: false,
        ...(catId === 'gateway' ? { codexImportedHistory: { nativeSessionId: NativeId, published: true } } : {}),
      },
    };
  };
  const jobFor = (invocationId: string, catId: string) => ({
    execution: { invocationId, catId, userId: 'fixture-owner', threadId: 'fixture-thread' },
    async take() {
      assert.fail('this routing test must not spawn a provider');
    },
  });
  const call = (context: ReturnType<typeof session>, job = jobFor(context.invocationId, context.nativeLaunch.catId)) =>
    bindWindowsProviderHostScope(async function* () {
      yield await transport(
        'openSession',
        {
          sessionId: context.invocationId,
          instructions: 'Existing role.',
          resume: { nativeSessionId: NativeId, onUnavailable: 'fail' },
        },
        signal,
        context,
      );
    }, job).next();

  const oauth = session('oauth');
  const oauthJob = jobFor(oauth.invocationId, 'oauth');
  const { key } = await readCodexV2OAuthScope(oauth, undefined, oauthJob);
  assert.equal((await call(oauth, oauthJob)).value?.ok, false);
  assert.equal(sent.length, 0, 'unverified old managed ID is never sent to Worker');
  assert.ok(await codexV2OAuthBindings.record(key, NativeId));
  assert.deepEqual((await call(oauth, oauthJob)).value, handled);
  const gateway = session('gateway');
  assert.deepEqual(
    (
      await call({
        ...gateway,
        nativeLaunch: {
          ...gateway.nativeLaunch,
          codexImportedHistory: { nativeSessionId: NativeId, published: false },
        },
      })
    ).value,
    { ok: false, code: 'resume_unavailable', reason: 'This Codex history has not been imported for this adapter' },
  );
  assert.equal(sent.length, 1);
  assert.deepEqual((await call(gateway)).value, handled);
  assert.deepEqual(sent, [
    { resume: { nativeSessionId: NativeId, onUnavailable: 'fail' }, accountProofPort: false },
    { resume: { nativeSessionId: NativeId, onUnavailable: 'fail' }, accountProofPort: false },
  ]);
  assert.equal(transport.captureInvocationOptionsFor?.('oauth'), undefined);
  assert.equal(transport.captureInvocationOptionsFor?.('gateway'), undefined);
  assert.equal(typeof transport.captureInvocationOptionsFor?.('ordinary'), 'function');
  const invalidNative = { ...gateway, nativeLaunch: { ...gateway.nativeLaunch, catId: 'ordinary' as const } };
  await assert.rejects(
    call(invalidNative, jobFor(invalidNative.invocationId, 'ordinary')),
    /ordinary Codex execution coordinates/,
  );
  assert.equal(sent.length, 2);
});
