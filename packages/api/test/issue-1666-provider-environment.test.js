import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, rmdir, symlink } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { catRegistry } from '@cat-cafe/shared';
import { projectAgentAdapterPorts } from '../dist/domains/plugin/builtin-runtime/carriers/project-agent-adapter-ports.js';
import { bindWindowsProviderHostScope, createWindowsProviderHostScope } from '../dist/utils/windows-provider-host.js';
import {
  assertIsolatedChild,
  assertSelectedProxy,
  baseUrl,
  callbackEnv,
  changeSelectedProxy,
  environmentFixture,
  httpsBaseUrl,
  installSelectedAccount,
  instructions,
  model,
  nativeId,
  prompt,
  readReceipts,
} from './helpers/issue-1666-codex-environment-fixture.js';
import { executionFixture } from './helpers/module-execution-fixture.js';
import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';

const transportModule = import.meta.resolve(
  '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-process.js',
);
const processWitness =
  'data:text/javascript,' +
  encodeURIComponent(
    'export * from ' +
      JSON.stringify(transportModule) +
      ';export const resolveCodexExecutable = async () => process.execPath;',
  );
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (
      resolved.url === transportModule &&
      /\/agent-adapter-codex-app-server-transport\.[jt]s$/.test(context.parentURL ?? '')
    )
      return { url: processWitness, shortCircuit: true };
    return resolved;
  },
});
const { createCodexAppServerTransport } = await import(
  '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-app-server-transport.js'
);
hook.deregister();
// The native grant imports App Server through the F322 reader.
const { grantAgentAdapterNativeRuntime } = await import(
  '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-native-grant.js'
);

function cliAccountGrant(f, account, activationSignal, invocationId, resume, hostOverrides) {
  const { admission, declaration } = officialAgentArchiveFixture('official.agent-codex', 'codex');
  const context = {
    ...admission.instance,
    contributionId: declaration.id,
    packageProvenance: admission.packageRecord.provenance,
    activationSignal,
    catId: 'codex',
    hostSession: {
      sessionId: invocationId,
      cwd: f.cwd,
      model,
      instructions,
      prompt,
      executionAccount: account.executionAccount,
      nativeSessionId: resume,
      resumeNativeSessionId: resume,
      hostOptions: {
        invocationId,
        executionAccountProjectRoot: f.root,
        codexAccountLaunch: account.descriptor,
        codexGatewayCredentialVersion: account.credentialVersion,
        callbackEnv,
        executionPreferences: { clientId: 'openai', carrier: 'cli', configurationSource: 'managed_account', model },
        toolExecutionPolicy: { mode: 'read_only' },
        ...hostOverrides,
      },
    },
  };
  return (action) => grantAgentAdapterNativeRuntime({ ...context, action });
}

async function cliTurn(f, account, signal, resume, hostOverrides) {
  const invocationId = randomUUID();
  const grant = cliAccountGrant(f, account, signal, invocationId, resume, hostOverrides);
  assert.ok(
    await grant('openSession').prepare(
      { hostSessionId: invocationId, instructions, resumeNativeSessionId: resume },
      signal,
    ),
  );
  const args = [
    'exec',
    ...(resume ? ['resume', resume] : []),
    '--json',
    '-c',
    `developer_instructions=${JSON.stringify(instructions)}`,
    '--model',
    model,
    '--',
    '-',
  ];
  return Array.fromAsync(await grant('startTurn').run({ hostSessionId: invocationId, args, stdin: prompt }, signal));
}

test('official Codex CLI selects and isolates the gateway environment on first call and exact resume', async (t) => {
  const f = await environmentFixture(t);
  const account = installSelectedAccount(f, baseUrl);
  for (const resume of [undefined, nativeId]) {
    const frames = await cliTurn(f, account, t.signal, resume);
    assert.deepEqual(frames.at(-1), { kind: 'exit', code: 0 });
    assert.ok(frames.some((frame) => frame.kind === 'record' && frame.value?.type === 'turn.completed'));
  }
  const records = await readReceipts(f);
  assert.equal(records.length, 2);
  assert.equal(records[0].argv.includes('resume'), false);
  assert.equal(records[1].argv[records[1].argv.indexOf('resume') + 1], nativeId);
  for (const { env } of records) assertIsolatedChild(env, false);
  for (const { env } of records) assertSelectedProxy(env);
});

test('official tool-enabled Codex CLI exempts local MCP from its selected HTTPS gateway proxy', async (t) => {
  const f = await environmentFixture(t);
  const proxy = 'http://selected.fixture.invalid:3128';
  const account = installSelectedAccount(f, httpsBaseUrl, { HTTPS_PROXY: proxy });
  const localMcp = 'http://127.0.0.1:9/mcp';
  const frames = await cliTurn(f, account, t.signal, undefined, {
    toolExecutionPolicy: undefined,
    frozenCodexMcpInput: {
      available: true,
      resolved: true,
      allowedWorkspaceDirs: f.cwd,
      servers: [
        {
          name: 'local_fixture',
          transport: 'streamableHttp',
          url: localMcp,
          enabled: true,
          catCafe: false,
          plugin: false,
        },
      ],
    },
  });
  assert.deepEqual(frames.at(-1), { kind: 'exit', code: 0 });
  const [{ argv, env }] = await readReceipts(f);
  assert.ok(argv.includes(`mcp_servers.local_fixture.url=${JSON.stringify(localMcp)}`));
  assert.equal(env.HTTPS_PROXY, proxy);
  assert.deepEqual(new Set(env.NO_PROXY?.split(',')), new Set(['localhost', '127.0.0.1', '::1']));
});

test('official Codex CLI refuses to launch when the selected account proxy changes in beforeProviderLaunch', async (t) => {
  const f = await environmentFixture(t);
  const account = installSelectedAccount(f, httpsBaseUrl);
  let changed = false;
  await assert.rejects(
    cliTurn(f, account, t.signal, undefined, {
      beforeProviderLaunch() {
        changeSelectedProxy(f, account);
        changed = true;
      },
    }),
    /selected account proxy configuration changed/,
  );
  assert.equal(changed, true);
  await assert.rejects(readReceipts(f), { code: 'ENOENT' });
});

function registerFixtureRole(t, account) {
  const catId = 'codex-issue1666-fixture';
  const original = catRegistry.tryGet.bind(catRegistry);
  const config = {
    ...original('codex').config,
    id: catId,
    clientId: 'openai',
    carrier: 'app_server',
    configurationSource: 'managed_account',
    accountBindingMode: 'override',
    accountRef: account.accountRef,
    agentProvider: 'plugin:official.agent-codex/codex-app-server',
    mcpSupport: false,
  };
  t.mock.method(catRegistry, 'tryGet', (id) => (id === catId ? { config } : original(id)));
  return catId;
}

function appContext(f, account, catId, invocationId, resume, action = 'openSession', beforeProviderLaunch) {
  return {
    action,
    invocationId,
    cwd: f.cwd,
    requestedNativeSessionId: resume,
    executionAccount: account.executionAccount,
    accountEnv: callbackEnv,
    nativeLaunch: {
      catId,
      descriptor: account.descriptor,
      durableSessionId: 'fixture-durable',
      projectRoot: f.root,
      workingDirectory: f.cwd,
      credentialVersion: account.credentialVersion,
      beforeProviderLaunch,
    },
  };
}

test(
  'official Codex App Server reuses only the approved gateway environment across a session',
  {
    skip: process.platform !== 'win32',
    timeout: 60_000,
  },
  async (t) => {
    const f = await environmentFixture(t);
    const account = installSelectedAccount(f, baseUrl);
    const catId = registerFixtureRole(t, account);
    const { admission, declaration } = officialAgentArchiveFixture('official.agent-codex', 'codex-app-server');
    const bundled = await executionFixture(t, '// fixture', { manifest: admission.packageRecord.manifest });
    const archive = join(
      import.meta.dirname,
      '../src/domains/plugin/bundled-packages/official.agent-codex',
      admission.packageRecord.version,
      'package.tgz',
    );
    await promisify(execFile)('tar', ['-xf', archive, '-C', bundled.root, '--strip-components', '1'], {
      windowsHide: true,
    });
    const { packageDigest, provenance } = admission.packageRecord;
    await bundled.runtime.start('instance', { ...bundled.record, packageDigest, provenance });
    let launchError;
    const transport = createCodexAppServerTransport()(admission, declaration, (action, params, signal, native) => {
      const ports = projectAgentAdapterPorts(declaration, action, signal, native);
      if (ports?.openProcess) {
        const openProcess = ports.openProcess;
        ports.openProcess = async (...args) =>
          openProcess(...args).catch((error) => {
            launchError = error;
            throw error;
          });
      }
      return bundled.runtime.invoke('instance', `codex-app-server.${action}`, params, { signal, nativeRuntime: ports });
    });
    assert.ok(transport);
    for (const scenario of [
      'first call',
      'exact resume',
      'proxy changed after open',
      'proxy changed in beforeProviderLaunch',
    ]) {
      await t.test(scenario, async () => {
        const resume = scenario === 'exact resume' ? nativeId : undefined;
        const account = installSelectedAccount(f, baseUrl);
        const changesAfterOpen = scenario === 'proxy changed after open';
        const changesDuringHook = scenario === 'proxy changed in beforeProviderLaunch';
        const invocationId = randomUUID();
        const invocation = {
          executionId: randomUUID(),
          invocationId,
          threadId: randomUUID(),
          catId,
          userId: 'fixture',
        };
        const realScope = await createWindowsProviderHostScope({
          execution: invocation,
          dataDir: process.env.CAT_CAFE_DATA_DIR,
        });
        const scope = {
          ...realScope,
          async take() {
            const host = await realScope.take();
            return {
              ...host,
              launch(plan) {
                assert.equal(plan.command, process.execPath);
                assert.deepEqual(plan.args, ['app-server']);
                assert.equal(plan.env.RUST_LOG, undefined, 'gateway credentials never opt into upstream trace');
                // Only the admitted executable is synthetic. Its actual child environment and Windows Job are kept.
                return host.launch({ ...plan, args: [f.fixture, ...plan.args] });
              },
            };
          },
        };
        try {
          const completed = bindWindowsProviderHostScope(async function* () {
            const params = {
              sessionId: invocationId,
              instructions,
              model,
              ...(resume ? { resume: { nativeSessionId: resume, onUnavailable: 'fail' } } : {}),
            };
            const opened = await transport(
              'openSession',
              params,
              t.signal,
              appContext(f, account, catId, invocationId, resume),
            );
            assert.deepEqual(
              opened,
              { ok: true, binding: { state: 'bound', nativeSessionId: nativeId } },
              launchError?.stack,
            );
            const before = (await readReceipts(f)).filter((item) => item.method === 'turn/start').length;
            if (changesAfterOpen) changeSelectedProxy(f, account);
            let hookCalled = false;
            const start = transport(
              'startTurn',
              { sessionId: invocationId, invocationId, prompt },
              t.signal,
              appContext(f, account, catId, invocationId, resume, 'startTurn', () => {
                hookCalled = true;
                if (changesDuringHook) changeSelectedProxy(f, account);
              }),
            );
            if (changesAfterOpen || changesDuringHook) {
              await assert.rejects(start, /selected account proxy configuration changed/);
              assert.equal(hookCalled, changesDuringHook);
              assert.equal((await readReceipts(f)).filter((item) => item.method === 'turn/start').length, before);
              return;
            }
            const turn = await start;
            for await (const event of turn) yield event;
          }, scope);
          const events = await Array.fromAsync({ [Symbol.asyncIterator]: () => completed });
          assert.equal(events.at(-1)?.outcome, changesAfterOpen || changesDuringHook ? undefined : 'completed');
        } finally {
          await transport('release', { sessionId: invocationId, reason: 'fixture ended' }, t.signal);
          assert.equal(await realScope.close(), true);
          realScope.clearEvidence();
        }
      });
    }
    const records = await readReceipts(f);
    const launches = records.filter((item) => item.env);
    const threadRequests = records.filter((item) => item.method?.startsWith('thread/'));
    assert.equal(launches.length, 4);
    assert.deepEqual(
      threadRequests.map((item) => item.method),
      ['thread/start', 'thread/resume', 'thread/start', 'thread/start'],
    );
    assert.equal(records.filter((item) => item.method === 'turn/start').length, 2);
    assert.equal(threadRequests[1].params.threadId, nativeId);
    for (const { env } of launches) assertIsolatedChild(env, true);
    const { env } = launches[0];
    const fixtureRoot = process.env.CAT_CAFE_DATA_DIR;
    const siblingRoot = `${fixtureRoot}-sibling`;
    await mkdir(siblingRoot);
    t.after(() => rmdir(siblingRoot));
    for (const outsideHome of [fixtureRoot, siblingRoot]) {
      assert.throws(
        () => assertIsolatedChild({ ...env, CODEX_HOME: outsideHome, CODEX_SQLITE_HOME: outsideHome }, true),
        /launchedHome/,
      );
    }
    const fixtureAlias = join(f.root, 'data-alias');
    await symlink(fixtureRoot, fixtureAlias, 'junction');
    const relativeHome = relative(realpathSync.native(fixtureRoot), realpathSync.native(env.CODEX_HOME));
    const alternativeHome = join(fixtureAlias, relativeHome).replaceAll('\\', '/');
    assertIsolatedChild({ ...env, CODEX_HOME: alternativeHome, CODEX_SQLITE_HOME: alternativeHome }, true);
    for (const { env } of launches) assertSelectedProxy(env);
  },
);
