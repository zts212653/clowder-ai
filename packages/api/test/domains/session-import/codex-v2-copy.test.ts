import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, open, readdir, readFile, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { type CatConfig, catRegistry, createCatId } from '@cat-cafe/shared';
import { ModuleExecutionWorker } from '../../../dist/domains/plugin/execution-worker/client.js';
import { resolveByAccountRef } from '../../../src/config/account-resolver.js';
import { resolveCodexAccountLaunch, resolveCodexApiExecutionHome } from '../../../src/config/codex-account-launch.js';
import {
  codexExecutionAccountSnapshot,
  codexGatewayLegacyProfile,
  codexGatewayProfileIdentity,
  codexGatewayProfileInput,
  resolveCodexLegacyHistoryScope,
} from '../../../src/config/codex-execution-account.js';
import { createCodexAppServerTransport } from '../../../src/config/native-accounts/codex-app-server-session.js';
import {
  captureHostExecutionBoundary,
  resolveCodexImportedHistory,
} from '../../../src/domains/cats/services/agents/invocation/host-execution-boundary.js';
import { SessionChainStore } from '../../../src/domains/cats/services/stores/ports/SessionChainStore.js';
import {
  type InspectHistorySnapshot,
  inspectedLegacyHistorySource,
  inspectLegacyHistory,
  prepareLegacyHistoryImport,
} from '../../../src/domains/plugin/declared/agent-adapter/history/declared-history-snapshot.js';
import { openAgentNativeProfile } from '../../../src/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import {
  codexV2F322RoleRef,
  prepareCodexV2F322Import,
  resolveCodexV2F322Gateway,
} from '../../../src/routes/agent-adapters/legacy-native-history-import.js';
import { bundledAgentRegistry } from '../../helpers/bundled-agent-registry.js';
import { loadCodexFixturePackage } from '../../helpers/declared-codex-exec.js';
import { makePrivateAgentTestDirectory } from '../../helpers/private-agent-test-directory.js';

async function isolatedGateway() {
  const root = makePrivateAgentTestDirectory('codex-copy-');
  const cwd = join(root, 'project');
  const data = join(root, 'data');
  await Promise.all([mkdir(cwd), mkdir(data)]);
  process.env.CAT_CAFE_DATA_DIR = data;
  return {
    root,
    cwd: await realpath(cwd),
    gateway: {
      catId: 'codex-fixture',
      durableSessionId: 'fixture-home-session',
      accountRevision: 'synthetic-account-revision',
      credentialVersion: 'synthetic-credential-version',
      apiKey: 'synthetic-own-test-key',
      baseUrl: 'http://127.0.0.1:9/v1',
      loopback: true,
    },
  };
}

test(
  'Codex imported state uses the legacy provider with the same private safety policy',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { cwd, gateway } = await isolatedGateway();
    const home = await openAgentNativeProfile(codexGatewayProfileIdentity(cwd, gateway), codexGatewayLegacyProfile);
    const oldKey = createHash('sha256')
      .update(
        JSON.stringify([
          gateway.catId,
          gateway.durableSessionId,
          gateway.accountRevision,
          gateway.credentialVersion,
          cwd,
        ]),
      )
      .digest('hex');
    assert.equal(basename(home), oldKey);
    const { inspect } = await createHistoryInspector(t);
    const sessionId = '01a2396e-b56f-7602-9f56-e9267dd2b966';
    const prepare = (imported: boolean) =>
      inspect({
        cwd,
        sessionId,
        historySnapshot: {
          prefix:
            JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd, model_provider: 'custom' } }) + '\n',
          lastActivityAt: 0,
          profile: codexGatewayProfileInput(cwd, gateway, imported),
        },
        historySnapshotProfileHome: home,
      });
    await prepare(true);
    const config = join(home, 'config.toml');
    const before = await readFile(config, 'utf8');
    assert.match(before, /^model_provider = "custom"$/m);
    assert.match(before, /^\[model_providers\.custom\]$/m);
    assert.match(before, /^approval_policy = "never"$/m);
    assert.match(before, /^mcp_servers = \{\}$/m);
    assert.match(before, /^trust_level = "untrusted"$/m);
    assert.ok(!before.includes(gateway.apiKey));
    await assert.rejects(prepare(false), /configuration changed/);
    assert.equal(await readFile(config, 'utf8'), before);
  },
);

async function createHistoryInspector(t: TestContext) {
  const { packageRoot, manifest } = await loadCodexFixturePackage(t);
  const lease = await new ModuleExecutionWorker().lease('declared-codex-rollout-inspect');
  t.after(() => lease.close());
  const worker = await (await lease.call('definition', join(packageRoot, 'src', 'index.mjs'), {})).start();
  const ref = { pluginId: 'official.agent-codex', contributionId: 'codex' };
  const registry = bundledAgentRegistry({
    ref,
    pluginInstanceId: 'declared-codex-rollout-inspect',
    packageRoot,
    adapterDeclaration: manifest,
    resolveTransport: createCodexAppServerTransport(),
    shipped: true,
    lifetime: t.signal,
    invoke: (_instance, action, input, context) =>
      worker.actions['codex.' + action]({ ...input, carrier: 'app_server' }, context),
  });
  const inspect = registry.resolve(ref, { catId: createCatId('codex-history-fixture') })?.inspectLocalSession;
  assert.ok(inspect);
  const adapter = manifest.adapters.find(({ id }) => id === ref.contributionId);
  assert.ok(adapter && 'legacyRefs' in adapter);
  assert.ok(adapter.legacyRefs?.includes('plugin:official.agent-codex/codex-app-server'));
  const layout = adapter.legacyHistoryLayout;
  assert.ok(layout);
  return {
    layout,
    inspect: ((snapshot) =>
      inspect({ ...snapshot, invocationId: 'rollout-inspect', timeoutMs: 8_000 })) satisfies InspectHistorySnapshot,
  };
}

async function legacyFixture(t: TestContext, provider = 'custom') {
  const { root, cwd, gateway } = await isolatedGateway();
  const legacyDescriptor = {
    accountRef: 'selected-test-api-account',
    accountOwnerRoot: cwd,
    accountRevision: gateway.accountRevision,
    authMode: 'api_key' as const,
    credentialHome: cwd,
    sqliteHome: cwd,
    stateRoot: cwd,
  };
  const legacyHome = resolveCodexApiExecutionHome(legacyDescriptor, gateway.baseUrl, cwd, {});
  const sessionId = '01a2396e-b56f-7602-9f56-e9267dd2b966';
  const filename = `rollout-2026-12-03T02-00-00-${sessionId}.jsonl`;
  const source = join(legacyHome, 'sessions', '2026', '12', '03', filename);
  const original =
    JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd, model_provider: provider } }) +
    '\n{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"text","text":"Synthetic first prompt"}]}}}\n';
  await mkdir(dirname(source), { recursive: true });
  await writeFile(source, original, { flag: 'wx' });
  const locks = join(legacyHome, 'thread-writer-locks');
  await mkdir(locks);
  await writeFile(join(locks, '.coordination.lock'), '', { flag: 'wx' });
  const { inspect, layout } = await createHistoryInspector(t);
  const readGateway = () => ({ ...gateway, legacyDescriptor, workingDirectory: cwd, beforeProviderLaunch: undefined });
  return {
    root,
    locks,
    filename,
    original,
    readGateway,
    input: {
      sessionId,
      source: { path: source, layout },
      ready: false,
      inspect,
      profile: codexGatewayLegacyProfile,
      readScope: () => resolveCodexLegacyHistoryScope(readGateway()),
      assertOwner: async () => {},
    },
  };
}

test(
  'Codex old rollout publishes once and a ready retry retains appended V2 bytes',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { input, original, filename, readGateway } = await legacyFixture(t);
    const destination = await prepareLegacyHistoryImport(input);
    assert.notEqual(destination, input.source.path);
    assert.equal(await readFile(destination, 'utf8'), original);
    assert.equal(await prepareLegacyHistoryImport(input), destination);
    const v2Turn = '{"type":"synthetic_new_turn"}\n';
    await writeFile(destination, v2Turn, { flag: 'a' });
    await assert.rejects(prepareLegacyHistoryImport(input), /does not match the authorized snapshot/);
    assert.equal(await prepareLegacyHistoryImport({ ...input, ready: true }), destination);
    await assert.rejects(
      prepareLegacyHistoryImport({
        ...input,
        ready: true,
        readScope: () =>
          resolveCodexLegacyHistoryScope({ ...readGateway(), credentialVersion: 'rotated-fixture-credential' }),
      }),
      { code: 'ENOENT' },
    );
    assert.equal(await readFile(destination, 'utf8'), original + v2Turn);
    assert.equal(await readFile(input.source.path, 'utf8'), original);
    assert.deepEqual(await readdir(dirname(destination)), [filename]);
  },
);

test(
  'Codex import rejects a native thread lock even without a rollout write handle',
  { skip: process.platform !== 'win32', timeout: 30_000 },
  async (t) => {
    const { input, locks, original } = await legacyFixture(t);
    const lock = join(locks, `${input.sessionId}.lock`);
    await writeFile(lock, '', { flag: 'wx' });
    const child = spawn(
      join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        [
          "$ErrorActionPreference='Stop'",
          '$hold = [IO.File]::Open($env:CLOWDER_TEST_CODEX_LOCK, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)',
          '$hold.Lock(0, 1)',
          '[Console]::WriteLine("locked")',
          'try { [void][Console]::ReadLine() } finally { $hold.Dispose() }',
        ].join('\n'),
      ],
      { env: { SystemRoot: process.env.SystemRoot, CLOWDER_TEST_CODEX_LOCK: lock }, windowsHide: true },
    );
    const exit = once(child, 'exit');
    try {
      const first = await Promise.race([
        once(child.stdout, 'data'),
        exit.then(([code]) => {
          throw new Error(`Writer fixture exited early (${code})`);
        }),
      ]);
      assert.match(String(first[0]), /locked/);
      await assert.rejects(
        inspectLegacyHistory(await input.readScope(), input.source.layout, input.sessionId, input.inspect),
        {
          code: 'SESSION_ACTIVE_WRITER',
        },
      );
      await assert.rejects(prepareLegacyHistoryImport(input), { code: 'SESSION_ACTIVE_WRITER' });
      assert.equal(await readFile(input.source.path, 'utf8'), original);
    } finally {
      child.stdin.end();
      assert.deepEqual(await exit, [0, null]);
    }
    const metadata = await inspectLegacyHistory(
      await input.readScope(),
      input.source.layout,
      input.sessionId,
      input.inspect,
    );
    assert.equal(metadata.firstPrompt, 'Synthetic first prompt');
    assert.deepEqual(metadata[inspectedLegacyHistorySource], input.source);
    assert.ok(!JSON.stringify(metadata).includes('rollout-'));
    assert.deepEqual((await readdir(locks)).sort(), ['.coordination.lock', `${input.sessionId}.lock`]);
    assert.equal(await readFile(lock, 'utf8'), '');
  },
);

test(
  'Codex old rollout declines unknown roots, a live write handle and a different native provider',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { root, input, filename } = await legacyFixture(t);
    await assert.rejects(
      prepareLegacyHistoryImport({ ...input, source: { ...input.source, path: join(root, filename) } }),
      /outside the selected legacy/,
    );
    const writer = await open(input.source.path, 'r+');
    try {
      await assert.rejects(prepareLegacyHistoryImport(input), { code: 'SESSION_ACTIVE_WRITER' });
    } finally {
      await writer.close();
    }
    const wrongProvider = await legacyFixture(t, 'clowder_gateway');
    await assert.rejects(prepareLegacyHistoryImport(wrongProvider.input), /different session, provider or workspace/);
  },
);

test(
  'Legacy history allows local-day rollover, rejects ambiguity and keeps the exact physical account root',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const { input, original } = await legacyFixture(t);
    const scope = await input.readScope();
    const previous = join(
      scope.legacyHome,
      'sessions',
      '2026',
      '12',
      '02',
      `rollout-2026-12-02T23-04-46-${input.sessionId}.jsonl`,
    );
    await mkdir(dirname(previous), { recursive: true });
    await rename(input.source.path, previous);
    const inspect = () => inspectLegacyHistory(scope, input.source.layout, input.sessionId, input.inspect);
    assert.equal((await inspect())[inspectedLegacyHistorySource].path, previous);
    await writeFile(input.source.path, original, { flag: 'wx' });
    await assert.rejects(inspect(), /session path is ambiguous/);

    const foreign = join(dirname(dirname(scope.legacyHome)), '0'.repeat(64), '.codex');
    await mkdir(dirname(foreign), { recursive: true });
    await rename(scope.legacyHome, foreign);
    await symlink(foreign, scope.legacyHome, 'junction');
    await assert.rejects(input.readScope(), /account history root is unsafe/);
  },
);

for (const roleRef of [codexV2F322RoleRef, 'plugin:official.agent-codex/codex-app-server']) {
  test(
    `Codex F322 keeps native locator and launch bound to the selected account and live implementation (${roleRef})`,
    { skip: process.platform !== 'win32' },
    async (t) => {
      const { root, cwd, gateway } = await isolatedGateway();
      const overrides = {
        CAT_CAFE_GLOBAL_CONFIG_ROOT: root,
        CAT_CAFE_CONFIG_ROOT: root,
        CODEX_HOME: join(root, 'native-home'),
        HOME: root,
        USERPROFILE: root,
      };
      const previous = Object.keys(overrides).map((key) => [key, process.env[key]] as const);
      Object.assign(process.env, overrides);
      t.after(() => {
        for (const [key, value] of previous) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      });
      const config = join(root, '.cat-cafe');
      await mkdir(config);
      const accountRef = 'synthetic-codex-gateway';
      await writeFile(
        join(config, 'accounts.json'),
        JSON.stringify({ [accountRef]: { clientId: 'openai', authType: 'api_key', baseUrl: gateway.baseUrl } }),
      );
      await writeFile(join(config, 'credentials.json'), JSON.stringify({ [accountRef]: { apiKey: gateway.apiKey } }));
      const catId = createCatId(roleRef === codexV2F322RoleRef ? 'codex-f322-legacy' : 'codex-f322-official');
      const catConfig = {
        id: catId,
        provider: 'openai',
        clientId: 'openai',
        carrier: 'app_server',
        configurationSource: 'managed_account',
        accountBindingMode: 'override',
        accountRef,
        agentProvider: roleRef,
      } as CatConfig;
      catRegistry.register(catId, catConfig);
      const profile = resolveByAccountRef(root, accountRef);
      assert.ok(profile?.baseUrl);
      const descriptor = resolveCodexAccountLaunch(profile, { cwd });
      const implementation = { key: roleRef, generation: 'installed-fixture' };
      const facts = {
        catConfig,
        projectRoot: root,
        workspace: { usesDefaultWorkspace: false, workingDirectory: cwd, workingProjectRoot: cwd },
        resolvedAccount: profile,
        codexAccountLaunch: descriptor,
        executionAccount: codexExecutionAccountSnapshot(profile, descriptor),
        implementation,
      };
      const binding = { ...facts, hostExecutionBoundary: captureHostExecutionBoundary(facts, 'app_server') };
      const sessionId = '01a2396e-b56f-7602-9f56-e9267dd2b966';
      const legacyHome = resolveCodexApiExecutionHome(descriptor, profile.baseUrl, cwd, {});
      const source = join(legacyHome, 'sessions', '2026', '12', '03', `rollout-2026-12-03T09-00-00-${sessionId}.jsonl`);
      await mkdir(dirname(source), { recursive: true });
      await mkdir(join(legacyHome, 'thread-writer-locks'));
      await writeFile(join(legacyHome, 'thread-writer-locks', '.coordination.lock'), '', { flag: 'wx' });
      const transcript = `${JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd, model_provider: 'custom' } })}\n`;
      await writeFile(source, transcript, { flag: 'wx' });
      const permitted = resolveCodexV2F322Gateway(binding, sessionId);
      const { inspect, layout } = await createHistoryInspector(t);
      const metadata = await inspectLegacyHistory(
        await resolveCodexLegacyHistoryScope(permitted),
        layout,
        sessionId,
        inspect,
      );
      const replacedBinding = {
        ...binding,
        catConfig: { ...catConfig, carrier: 'cli' as const, agentProvider: 'plugin:official.agent-codex/codex' },
        implementation: { ...implementation, key: 'plugin:official.agent-codex/codex' },
      };
      await assert.rejects(
        prepareCodexV2F322Import(replacedBinding, metadata, () => replacedBinding.implementation, inspect),
        /import role changed/,
      );
      await assert.rejects(
        prepareCodexV2F322Import(binding, JSON.parse(JSON.stringify(metadata)), () => implementation, inspect),
        /no admitted execution scope/,
      );
      let current = { ...implementation, generation: 'replaced-fixture' };
      const offer = await prepareCodexV2F322Import(binding, metadata, () => current, inspect);
      assert.ok('prepareNativeHistory' in offer);
      const record = new SessionChainStore().create({
        catId,
        threadId: 'thread-fixture',
        userId: 'owner-fixture',
        cliSessionId: sessionId,
      });
      await assert.rejects(
        offer.prepareNativeHistory(record, async () => {}),
        /adapter changed/,
      );
      current = implementation;
      await offer.prepareNativeHistory(record, async () => {});
      const home = await openAgentNativeProfile(
        codexGatewayProfileIdentity(cwd, resolveCodexV2F322Gateway(binding, record.id)),
        codexGatewayLegacyProfile,
      );
      assert.equal(await readFile(join(home, 'sessions', '2026', '12', '03', basename(source)), 'utf8'), transcript);
      assert.equal(await readFile(source, 'utf8'), transcript);

      const approved = binding.hostExecutionBoundary;
      const completedImport = {
        cliSessionId: sessionId,
        clientId: 'openai' as const,
        firstPrompt: metadata.firstPrompt,
        projectPath: cwd,
        lastActivityAt: metadata.lastActivityAt,
        importedAt: Date.now(),
      };
      assert.equal(resolveCodexImportedHistory(record, approved, sessionId), undefined);
      for (const oldBoundary of [
        undefined,
        { ...approved, implementationKey: 'builtin:openai/app_server' },
        { ...approved, accountRef: 'other-previous-account' },
      ]) {
        assert.deepEqual(
          resolveCodexImportedHistory(
            { externalImport: completedImport, hostExecutionBoundary: oldBoundary },
            approved,
            sessionId,
          ),
          { nativeSessionId: sessionId, published: false },
        );
      }
      assert.deepEqual(
        resolveCodexImportedHistory(
          { externalImport: completedImport, hostExecutionBoundary: approved },
          approved,
          sessionId,
        ),
        { nativeSessionId: sessionId, published: true },
      );
    },
  );
}
