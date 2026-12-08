import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve, win32 } from 'node:path';
import { test } from 'node:test';
import { type CatConfig, catRegistry, createCatId, type NativeSessionBinding } from '@cat-cafe/shared';
import { agyOAuthFile, prepareAgyAccount } from '../../../src/config/agy-account.js';
import { writeCatalogAccount } from '../../../src/config/catalog-accounts.js';
import { freezeExecutionAccountBinding } from '../../../src/domains/cats/services/agents/invocation/execution-account-binding.js';
import { encodeAgyStreamJsonUserMessage } from '../../../src/domains/cats/services/agents/providers/agy-native/agy-native-input.js';
import { AgentSessionBridgeService } from '../../../src/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { RegisteredSessionAgentService } from '../../../src/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { SessionFailure } from '../../../src/domains/cats/services/agents/session-contract/types.js';
import { BUNDLED_PACKAGE_ARCHIVES } from '../../../src/domains/plugin/bundled-package-index.js';
import type { AgentAdapterRuntimeGrant } from '../../../src/domains/plugin/declared/agent-adapter-access.js';
import { grantAgentAdapterNativeRuntime as grant } from '../../../src/domains/plugin/declared/agent-adapter-native/agent-adapter-native-grant.js';
import { createAgentAdapterSessionProvider } from '../../../src/domains/plugin/declared/agent-adapter-session-provider.js';
import { invalidateCliCommand, resolveCliCommand } from '../../../src/utils/cli-resolve.js';
import { setupBundledOfficialAgentRuntime } from '../../helpers/bundled-official-agent-runtime.js';
import { makePrivateAgentTestDirectory } from '../../helpers/private-agent-test-directory.js';

const scope = {
  sessionId: 'host-fixture',
  cwd: resolve('test-workspace'),
  instructions: 'QA identity',
  model: 'gemini-4-argon-high',
  executionAccount: {
    accountRef: 'agy-synthetic',
    authType: 'oauth' as const,
    accountRevision: 'fixture',
    displayName: 'fixture',
  },
  hostOptions: {
    executionAccountProjectRoot: resolve('project'),
    nativeFileAccount: { storage: 'cli_file' as const, credentialHome: resolve('fixture-account') },
  },
};
const request = {
  action: 'openSession',
  pluginId: 'official.agent-agy',
  contributionId: 'agy',
  pluginInstanceId: 'pi_agy',
  packageDigest: BUNDLED_PACKAGE_ARCHIVES['official.agent-agy'].packageDigest,
  packageProvenance: {
    kind: 'catalog',
    catalogId: 'official.agent-agy',
    packageName: '@clowder-ai/agent-agy',
  },
  activationSignal: new AbortController().signal,
  catId: 'agy-test',
  hostSession: scope,
} satisfies Parameters<AgentAdapterRuntimeGrant>[0];

test('official AGY with a selected managed OAuth account receives the native session port', () => {
  assert.equal(typeof grant(request)?.prepare, 'function');
  assert.equal(
    grant({ ...request, packageProvenance: { ...request.packageProvenance, catalogId: 'agent-agy' } }),
    undefined,
  );
  assert.equal(
    grant({
      ...request,
      packageProvenance: { kind: 'local-archive', packageName: request.packageProvenance.packageName },
    }),
    undefined,
  );
  assert.equal(grant({ ...request, contributionId: 'other' }), undefined);
  assert.equal(grant({ ...request, hostSession: { ...scope, executionAccount: undefined } }), undefined);
});

function firstPartyRole(id: string, command: string): CatConfig {
  return {
    id: createCatId(id),
    name: 'AGY grant fixture',
    displayName: 'AGY grant fixture',
    avatar: '/fixture.png',
    color: { primary: '#000000', secondary: '#ffffff' },
    mentionPatterns: [],
    clientId: 'google',
    carrier: 'cli',
    defaultModel: scope.model,
    configurationSource: 'native_tool',
    cli: { command, outputFormat: 'stream-json' },
    mcpSupport: false,
    roleDescription: 'Fixture',
    personality: 'Fixture',
  };
}

test('the official AGY session reports setup required before dispatch for legacy and unconfigured native roles', async () => {
  const roles = [
    firstPartyRole('legacy-gemini-test', 'gemini'),
    firstPartyRole('unconfigured-agy-test', 'agy'),
    {
      ...firstPartyRole('disabled-agy-test', 'agy'),
      agyProfile: { enabled: false, carrier: 'native', model: scope.model } as const,
    },
  ];
  for (const role of roles) {
    catRegistry.register(role.id, role);
    let workerCalls = 0;
    const provider = createAgentAdapterSessionProvider(async (action, _params, _signal, hostSession) => {
      assert.equal(action, 'openSession');
      grant({ ...request, action, catId: role.id, hostSession });
      workerCalls += 1;
      return { ok: false, code: 'failed', reason: 'Unexpected Worker dispatch' };
    }, request.activationSignal);
    const bridge = new AgentSessionBridgeService({
      catId: role.id,
      provider,
      passHostOptions: true,
      resolveHostSession: () => ({ sessionId: role.id }),
    });
    const messages = await Array.fromAsync(
      bridge.invoke('Fixture input', {
        invocationId: role.id,
        executionAccountProjectRoot: process.cwd(),
        executionPreferences: {
          clientId: 'google',
          carrier: 'cli',
          model: scope.model,
          effort: '',
          nativeAuthentication: true,
          configurationSource: 'native_tool',
        },
      }),
    );
    assert.equal(messages[0]?.errorCode, 'AGY_NATIVE_SETUP_REQUIRED', role.id);
    assert.match(messages[0]?.error ?? '', /历史会话仍可查看/);
    assert.equal(messages.at(-1)?.errorCode, 'AGY_NATIVE_SETUP_REQUIRED');
    assert.equal(workerCalls, 0);
  }
});

test('a configured AGY Native role still receives the official session port without a managed account', async () => {
  const role = {
    ...firstPartyRole('configured-native-agy-test', 'agy'),
    agyProfile: { enabled: true, carrier: 'native', model: scope.model } as const,
  };
  catRegistry.register(role.id, role);
  const hostSession = {
    ...scope,
    cwd: process.cwd(),
    executionAccount: undefined,
    hostOptions: {
      executionAccountProjectRoot: process.cwd(),
      executionPreferences: {
        clientId: 'google',
        carrier: 'cli',
        model: scope.model,
        effort: '',
        nativeAuthentication: true,
        configurationSource: 'native_tool',
      } as const,
    },
  };
  const native = grant({ ...request, catId: role.id, hostSession });
  assert.ok(native?.prepare);
  const opened = await native.prepare(
    { hostSessionId: scope.sessionId, instructions: scope.instructions },
    request.activationSignal,
  );
  assert.match(opened.agentFile ?? '', /configured-native-agy-test/);
  grant({ ...request, catId: role.id, hostSession, action: 'release' });
});

test('managed OAuth through a fixture CLI opens, binds, resumes and cancels with its original member and workspace', async (t) => {
  const root = makePrivateAgentTestDirectory('agy-adapter-');
  const project = join(root, 'project');
  const cwd = join(root, 'workspace');
  const other = join(root, 'other-workspace');
  const bin = join(root, 'bin');
  for (const dir of [join(project, '.cat-cafe'), cwd, other, bin]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(cwd, 'probe.txt'), 'fixture-workspace');
  const env = {
    CAT_CAFE_CONFIG_ROOT: project,
    CAT_CAFE_GLOBAL_CONFIG_ROOT: project,
    CAT_CAFE_DATA_DIR: join(root, 'data'),
    PATH: bin + delimiter + process.env.PATH,
  };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    invalidateCliCommand('agy');
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const script = join(bin, 'fixture.js');
  writeFileSync(
    script,
    [
      'const args=process.argv.slice(2);',
      'if(args.includes("--version")) { console.log("AGY 1.0.0"); process.exit(0); }',
      'if (!args.includes("--sandbox") || args.includes("--dangerously-skip-permissions")) process.exit(1);',
      'const option=key=>args[args.indexOf(key)+1];',
      'const fs=require("node:fs"); const path=require("node:path");',
      'const settings=JSON.parse(fs.readFileSync(option("--settings"),"utf8"));',
      'if(settings.allowNonWorkspaceAccess!==false || !settings.enableTerminalSandbox) process.exit(2);',
      'if(option("--agent").endsWith("-readonly") && !settings.permissions.deny.includes("write_file(*)")) process.exit(4);',
      'if(!option("--agent").endsWith("-readonly") && settings.permissions.allow.includes("write_file(*)")) process.exit(5);',
      'if(fs.readFileSync(path.join(option("--add-dir"),"probe.txt"),"utf8")!=="fixture-workspace") process.exit(3);',
      'const id=args.includes("--conversation")?option("--conversation"):"fixture-agy-id";',
      'const send=event=>console.log(JSON.stringify(event));',
      'send({event:"init",conversation_id:id,init:{agent:option("--agent"),cwd:process.cwd(),permission_mode:"request-review",model:option("--model")}});',
      'let text=""; process.stdin.on("data",chunk=>text+=chunk); process.stdin.on("end",()=>{',
      'if(text.includes("hold-fixture")) {setTimeout(()=>process.exit(2),12000); return;}',
      'send({event:"result",result:{conversation_id:id,status:"SUCCESS",response:"fixture-agy-reply"}}); });',
    ].join('\n'),
  );
  const wrapper = join(bin, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  writeFileSync(
    wrapper,
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "%~dp0\\fixture.js" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    { mode: 0o700 },
  );
  invalidateCliCommand('agy');
  const resolved = resolveCliCommand('agy');
  assert.ok(resolved);
  assert.equal(realpathSync.native(resolved), realpathSync.native(wrapper), 'only the isolated fixture CLI may run');

  const ref = 'agy-11111111-1111-4111-8111-111111111111';
  const agy = prepareAgyAccount(project, ref);
  const login = (refresh: string) =>
    writeFileSync(
      agyOAuthFile(agy.credentialHome),
      JSON.stringify({
        auth_method: 'consumer',
        id_token_email: 'fixture@example.invalid',
        token: { access_token: 'synthetic', refresh_token: refresh, expiry: '2099-01-01T00:00:00Z' },
      }),
      { mode: 0o600 },
    );
  login('synthetic-first');
  writeCatalogAccount(project, ref, { clientId: 'google', authType: 'oauth', displayName: 'Fixture AGY', agy });
  const cat = {
    id: 'agy-test',
    clientId: 'acp',
    carrier: 'acp',
    agentProvider: 'plugin:official.agent-agy/agy',
    defaultModel: scope.model,
    accountRef: ref,
  } as CatConfig;
  const freeze = () =>
    freezeExecutionAccountBinding({
      catId: cat.id,
      catConfig: cat,
      workspace: { workingDirectory: cwd, usesDefaultWorkspace: false },
    });
  const frozen = freeze();
  assert.ok(frozen.executionAccount?.credentialVersion);
  const activation = new AbortController();
  const auditContext = {
    threadId: 'fixture-thread',
    userId: 'fixture-user',
    catId: createCatId('agy-test'),
    invocationId: 'fixture-turn',
  };
  const options = { executionAccountProjectRoot: project, nativeFileAccount: agy, auditContext };
  const session = { ...scope, cwd, executionAccount: frozen.executionAccount, hostOptions: options };
  const initial = { ...request, activationSignal: activation.signal, hostSession: session };
  const operationSignal = () => AbortSignal.any([t.signal, AbortSignal.timeout(45_000)]);
  const prepare = async (overrides: Partial<typeof initial> = {}, resume?: string) => {
    const req = { ...initial, ...overrides };
    const prepare = grant({ ...req, hostSession: { ...req.hostSession, resumeNativeSessionId: resume } })?.prepare;
    assert.ok(prepare);
    return prepare(
      {
        hostSessionId: req.hostSession.sessionId,
        instructions: req.hostSession.instructions,
        resumeNativeSessionId: resume,
      },
      operationSignal(),
    );
  };
  const verifiedBindings: NativeSessionBinding[] = [];
  const start = async (prompt: string, id?: string, turnSignal = operationSignal()) => {
    const run = grant({
      ...initial,
      action: 'startTurn',
      hostSession: {
        ...session,
        prompt,
        nativeSessionId: id,
        recordNativeBinding: (binding) => verifiedBindings.push(binding),
      },
    })?.run;
    assert.ok(run);
    return run(
      {
        hostSessionId: session.sessionId,
        args: [
          '--agent',
          'cat-cafe-host-agy-test-readonly',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--print=',
          '--model',
          scope.model,
          ...(id ? ['--conversation', id] : []),
        ],
        stdin: `${encodeAgyStreamJsonUserMessage(prompt)}\n`,
      },
      turnSignal,
    );
  };

  assert.ok((await prepare()).agentFile);
  const first = [];
  for await (const frame of await start('fixture hello')) first.push(frame);
  assert.deepEqual(first.at(-1), { kind: 'exit', code: 0 });
  assert.equal(verifiedBindings.length, 1);
  assert.equal(verifiedBindings[0]?.cliSessionId, 'fixture-agy-id');
  assert.equal(verifiedBindings[0]?.workspaceRoot, cwd);
  assert.equal(verifiedBindings[0]?.agentName, 'cat-cafe-host-agy-test-readonly');
  assert.equal(verifiedBindings[0]?.permissionMode, 'request-review');
  assert.deepEqual(first[1], {
    kind: 'record',
    value: {
      event: 'result',
      result: { conversation_id: 'fixture-agy-id', status: 'SUCCESS', response: 'fixture-agy-reply' },
    },
  });
  grant({ ...initial, action: 'release' });
  assert.equal(grant({ ...initial, action: 'startTurn', hostSession: { ...session, prompt: 'fixture' } }), undefined);
  assert.deepEqual(await prepare({ catId: 'other-cat' }, 'fixture-agy-id'), {});
  assert.deepEqual(await prepare({ hostSession: { ...session, cwd: other } }, 'fixture-agy-id'), {});
  assert.deepEqual(
    await prepare(
      { hostSession: { ...session, hostOptions: { ...options, auditContext: { ...auditContext, userId: 'other' } } } },
      'fixture-agy-id',
    ),
    {},
  );
  const reopened = {
    ...initial,
    activationSignal: new AbortController().signal,
    hostSession: { ...session, sessionId: 'another-host-session' },
  };
  assert.equal((await prepare(reopened, 'fixture-agy-id')).nativeSessionId, 'fixture-agy-id');
  grant({ ...reopened, action: 'release' });
  assert.equal((await prepare({}, 'fixture-agy-id')).nativeSessionId, 'fixture-agy-id');
  const cancellation = new AbortController();
  const cancelled = (
    await start('hold-fixture', 'fixture-agy-id', AbortSignal.any([operationSignal(), cancellation.signal]))
  )[Symbol.asyncIterator]();
  assert.equal((await cancelled.next()).value?.kind, 'record');
  cancellation.abort();
  assert.deepEqual((await cancelled.next()).value, { kind: 'exit', code: null });
  await cancelled.return?.();
  const stream = await start('hold-fixture', 'fixture-agy-id');
  const it = stream[Symbol.asyncIterator]();
  assert.equal((await it.next()).value?.kind, 'record');
  grant({ ...initial, action: 'release' });
  const end = await it.next();
  assert.deepEqual(end.value, { kind: 'exit', code: null });
  await it.return?.();
  catRegistry.register(cat.id, {
    ...firstPartyRole(cat.id, 'agy'),
    configurationSource: 'managed_account',
    accountRef: ref,
    executionApproval: 'ask_user',
    agyProfile: { enabled: true, carrier: 'native', model: scope.model, autoApprove: true, trustedWorkspaces: [cwd] },
  });
  const firstParty = {
    ...initial,
    activationSignal: new AbortController().signal,
    hostSession: {
      ...session,
      hostOptions: {
        ...options,
        executionPreferences: {
          clientId: 'google',
          carrier: 'cli',
          model: scope.model,
          effort: '',
          nativeAuthentication: false,
          configurationSource: 'managed_account',
        } as const,
      },
    },
  };
  const legacyLaunchers = {
    'legacy-gemini-oauth-bare': 'gemini',
    'legacy-gemini-oauth-windows': win32.join('C:/', 'fixture', 'Gemini.CMD'),
  };
  for (const [id, command] of Object.entries(legacyLaunchers)) {
    catRegistry.register(id, {
      ...firstPartyRole(id, command),
      configurationSource: 'managed_account',
      accountRef: ref,
    });
    assert.throws(
      () => grant({ ...firstParty, catId: id }),
      (error) => error instanceof SessionFailure && error.code === 'AGY_NATIVE_SETUP_REQUIRED',
      command,
    );
  }
  const configuredId = 'legacy-gemini-oauth-adopted';
  catRegistry.register(configuredId, {
    ...firstPartyRole(configuredId, 'gemini'),
    configurationSource: 'managed_account',
    accountRef: ref,
    agyProfile: { enabled: true, carrier: 'native', model: scope.model, trustedWorkspaces: [cwd] },
  });
  assert.ok((await prepare({ ...firstParty, catId: configuredId })).agentFile);
  grant({ ...firstParty, catId: configuredId, action: 'release' });
  const managedId = 'agy-oauth-without-profile';
  catRegistry.register(managedId, {
    ...firstPartyRole(managedId, 'agy'),
    configurationSource: 'managed_account',
    accountRef: ref,
  });
  assert.ok((await prepare({ ...firstParty, catId: managedId })).agentFile);
  grant({ ...firstParty, catId: managedId, action: 'release' });
  const readOnly = { mode: 'read_only', replayDeniedToolNames: [] } as const;
  for (const toolExecutionPolicy of [undefined, readOnly]) {
    const turn = {
      ...firstParty,
      hostSession: {
        ...firstParty.hostSession,
        hostOptions: { ...firstParty.hostSession.hostOptions, toolExecutionPolicy },
      },
    };
    assert.ok((await prepare(turn)).agentFile);
    const run = grant({
      ...turn,
      action: 'startTurn',
      hostSession: { ...turn.hostSession, prompt: 'first party' },
    })?.run;
    assert.ok(run);
    const args = [
      '--agent',
      toolExecutionPolicy ? 'cat-cafe-host-agy-test-readonly' : 'cat-cafe-host-agy-test',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--print=',
      '--model',
      scope.model,
    ];
    const events = await Array.fromAsync(
      await run(
        {
          hostSessionId: session.sessionId,
          args,
          stdin: `${encodeAgyStreamJsonUserMessage('first party')}\n`,
        },
        operationSignal(),
      ),
    );
    assert.deepEqual(events.at(-1), { kind: 'exit', code: 0 }, toolExecutionPolicy?.mode ?? 'ask-user');
    grant({ ...turn, action: 'release' });
  }
  await t.test('bundled AGY V2 Worker cold reopens the same verified native session', async (workerTest) => {
    const ref = { pluginId: request.pluginId, contributionId: request.contributionId };
    const { manager, registry, runtime, setEnabled } = await setupBundledOfficialAgentRuntime(workerTest, [
      ref.pluginId,
    ]);
    const installed = (await runtime.inventoryStore.snapshot()).packages.find(
      ({ pluginId }) => pluginId === ref.pluginId,
    );
    assert.equal(installed?.packageDigest, request.packageDigest);
    assert.equal(installed?.provenance.kind, 'catalog');
    assert.equal((await manager.get(ref.pluginId)).plugin.live, 'running');
    const member = new RegisteredSessionAgentService({ catId: createCatId(cat.id), ref, registry });
    const invocation = {
      hostSessionId: 'worker-fixture-session',
      systemPrompt: scope.instructions,
      workingDirectory: cwd,
      executionAccountProjectRoot: project,
      executionAccount: frozen.executionAccount,
      executionPreferences: frozen.executionPreferences,
      nativeFileAccount: agy,
      auditContext,
      signal: workerTest.signal,
    };
    const first = await Array.fromAsync(member.invoke('worker first', { ...invocation, invocationId: 'worker-first' }));
    assert.equal(first.at(-1)?.errorCode, undefined, first.find(({ type }) => type === 'error')?.error);
    assert.equal(first.find(({ type }) => type === 'text')?.content, 'fixture-agy-reply');
    const id = first.at(-1)?.metadata?.sessionId;
    assert.equal(id, 'fixture-agy-id');
    await member.releaseAll('worker fixture cold reopen');
    const resumed = await Array.fromAsync(
      member.invoke('worker resume', {
        ...invocation,
        sessionId: id,
        requireExactResume: true,
        invocationId: 'worker-resume',
      }),
    );
    assert.equal(resumed.at(-1)?.errorCode, undefined, resumed.find(({ type }) => type === 'error')?.error);
    assert.equal(resumed.find(({ type }) => type === 'text')?.content, 'fixture-agy-reply');
    assert.equal(resumed.at(-1)?.metadata?.sessionId, id);
    await member.releaseAll('worker fixture finished');
    await setEnabled(ref.pluginId, false);
    assert.equal(registry.has(ref), false);
  });
  login('synthetic-replacement');
  await assert.rejects(prepare(), /identity changed/);
  assert.notEqual(freeze().executionAccount?.credentialVersion, session.executionAccount.credentialVersion);
});
