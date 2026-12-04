import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { test } from 'node:test';
import { type CatConfig, createCatId, type NativeSessionBinding } from '@cat-cafe/shared';
import { encodeAgyStreamJsonUserMessage } from '@clowder-ai/agent-access/runtime/agy/agy-stream-json-parser';
import { agyOAuthFile, prepareAgyAccount } from '../src/config/agy-account.js';
import { writeCatalogAccount } from '../src/config/catalog-accounts.js';
import { freezeExecutionAccountBinding } from '../src/domains/cats/services/agents/invocation/execution-account-binding.js';
import { SessionImplementationRegistry } from '../src/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../src/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { resolveAgyNativeV1Grant } from '../src/domains/plugin/declared/agent-adapter-native/agent-adapter-agy-native-grant.js';
import type {
  AgentAdapterV1Grant,
  ResolveAgentAdapterV1Grant,
} from '../src/domains/plugin/declared/agent-adapter-v1-access.js';
import type { PluginPackageProvenance } from '../src/domains/plugin/host-inventory/types.js';
import { invalidateCliCommand, resolveCliCommand } from '../src/utils/cli-resolve.js';

import { setupAgentAdapterV1Archive } from './helpers/agent-adapter-v1-archive.js';

const approvedArchive = process.env.CLOWDER_AGY_APPROVED_LOCAL_ARCHIVE;
const approvedDigest =
  'sha512-MxS+2ASOVDBpjeqeX5hvZ68YiXsi1a/s6CghKRBV1d2K7y1/xSeUn/WEZvG8RkgUjItBKorndGVJ67Ju5lntyA==';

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
    agyAccount: { storage: 'cli_file' as const, credentialHome: resolve('fixture-account') },
  },
};
const request = {
  action: 'openSession' as const,
  pluginId: 'official.agent-agy',
  contributionId: 'agy',
  pluginInstanceId: 'pi_agy',
  packageDigest: 'sha512-xP2z513dMsWAhdfGj9dRvcJqEk3adcJpASu0VYnBKKI4goujtSOJwZyRLDaSPKVEoiQ2CO+l3Frv47QPaPKpmQ==',
  packageProvenance: { kind: 'local-archive', packageName: '@clowder-ai/agent-agy' },
  activationSignal: new AbortController().signal,
  catId: 'agy-test',
  hostSession: scope,
};

function grant(
  input: Omit<typeof request, 'action' | 'packageProvenance' | 'hostSession'> & {
    action: Parameters<AgentAdapterV1Grant>[0]['action'];
    packageProvenance: PluginPackageProvenance;
    hostSession: NonNullable<Parameters<AgentAdapterV1Grant>[0]['hostSession']>;
  },
) {
  const { pluginId, pluginInstanceId, packageDigest, packageProvenance, contributionId, activationSignal, ...session } =
    input;
  return resolveAgyNativeV1Grant(
    {
      instance: { pluginId, pluginInstanceId, packageDigest },
      packageRecord: { pluginId, packageDigest, provenance: packageProvenance },
    } as Parameters<ResolveAgentAdapterV1Grant>[0],
    {
      protocolVersion: 1,
      id: contributionId,
      operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'],
    },
  )?.nativeRuntime({ ...session, lifetime: activationSignal, packageRoot: '/verified-package' });
}

test('only the reviewed AGY archive or catalog AGY with a selected managed OAuth account receives the session port', () => {
  assert.equal(typeof grant(request)?.prepare, 'function');
  const catalog = {
    kind: 'catalog' as const,
    catalogId: request.pluginId,
    packageName: request.packageProvenance.packageName,
  };
  assert.equal(typeof grant({ ...request, packageProvenance: catalog })?.prepare, 'function');
  assert.equal(grant({ ...request, packageProvenance: { ...catalog, catalogId: 'agent-agy' } }), undefined);
  assert.equal(grant({ ...request, packageDigest: 'unreviewed' }), undefined);
  assert.equal(grant({ ...request, contributionId: 'other' }), undefined);
  assert.equal(grant({ ...request, hostSession: { ...scope, executionAccount: undefined } }), undefined);
});

test('managed OAuth through a fixture CLI opens, binds, resumes and cancels with its original member and workspace', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-adapter-')));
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
      'if(settings.allowNonWorkspaceAccess!==false || !settings.permissions.deny.includes("write_file(*)")) process.exit(2);',
      'if(fs.readFileSync(path.join(option("--add-dir"),"probe.txt"),"utf8")!=="fixture-workspace") process.exit(3);',
      'const id=args.includes("--conversation")?option("--conversation"):"fixture-agy-id";',
      'const send=event=>console.log(JSON.stringify(event));',
      'let text=""; process.stdin.on("data",chunk=>text+=chunk); process.stdin.on("end",()=>{',
      'send({event:"init",conversation_id:id,init:{agent:option("--agent"),cwd:process.cwd(),permission_mode:"request-review",model:option("--model")}});',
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
  const options = { executionAccountProjectRoot: project, agyAccount: agy, auditContext };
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
  await t.test(
    'P258 AGY archives use the same Host binding through the real installed Worker',
    { skip: !approvedArchive },
    async (workerTest) => {
      assert.ok(approvedArchive);
      const registry = new SessionImplementationRegistry();
      const { manager, runtime } = await setupAgentAdapterV1Archive(workerTest, registry, resolveAgyNativeV1Grant);
      const digest =
        'sha512-' +
        createHash('sha512')
          .update(await readFile(approvedArchive))
          .digest('base64');
      assert.equal(digest, approvedDigest);
      await manager.install({ source: { kind: 'local-archive', path: approvedArchive } });
      const plugin = await manager.get(request.pluginId);
      await manager.setEnabled(request.pluginId, { enabled: true, expectedRevision: plugin.plugin.lifecycleRevision });
      const installed = (await runtime.inventoryStore.snapshot()).packages.find(
        ({ pluginId }: { pluginId: string }) => pluginId === request.pluginId,
      );
      assert.equal(installed?.packageDigest, approvedDigest);
      const ref = { pluginId: request.pluginId, contributionId: request.contributionId };
      const member = new RegisteredSessionAgentService({ catId: createCatId(cat.id), ref, registry });
      const invocation = {
        hostSessionId: 'worker-fixture-session',
        systemPrompt: scope.instructions,
        workingDirectory: cwd,
        executionAccountProjectRoot: project,
        executionAccount: frozen.executionAccount,
        executionPreferences: frozen.executionPreferences,
        agyAccount: agy,
        auditContext,
        signal: workerTest.signal,
      };
      const first = await Array.fromAsync(
        member.invoke('worker first', { ...invocation, invocationId: 'worker-first' }),
      );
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
      const active = await manager.get(request.pluginId);
      await manager.setEnabled(request.pluginId, { enabled: false, expectedRevision: active.plugin.lifecycleRevision });
      assert.equal(registry.has(ref), false);
    },
  );
  login('synthetic-replacement');
  await assert.rejects(prepare(), /identity changed/);
  assert.notEqual(freeze().executionAccount?.credentialVersion, session.executionAccount.credentialVersion);
});
