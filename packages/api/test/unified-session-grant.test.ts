import assert from 'node:assert/strict';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import { AgentSessionBridgeService } from '../src/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { SessionImplementationRegistry } from '../src/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../src/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { HostProviderLaunchRejected } from '../src/domains/cats/services/agents/session-contract/types.js';
import type { ToolExecutionPolicy } from '../src/domains/cats/services/types.js';
import { BUNDLED_PACKAGE_ARCHIVES } from '../src/domains/plugin/bundled-package-index.js';
import { BUNDLED_AGENT_DEFINITIONS } from '../src/domains/plugin/bundled-plugin-definitions.js';
import type { PluginRuntimeAdmission } from '../src/domains/plugin/carrier/runtime-carrier.js';
import { createAgentAdapterV2Access } from '../src/domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import {
  agentAdapterDeclaration,
  agentAdapterEntries,
} from '../src/domains/plugin/declared/agent-adapter/agent-adapter-contract.js';
import type { AgentAdapterRuntimeGrant } from '../src/domains/plugin/declared/agent-adapter-access.js';
import { grantAgentAdapterNativeRuntime } from '../src/domains/plugin/declared/agent-adapter-native/agent-adapter-native-grant.js';
import { createUnifiedSessionGrant } from '../src/domains/plugin/declared/agent-adapter-native/unified-session-grant.js';
import { matchesOfficialNativeSession } from '../src/domains/plugin/declared/agent-adapter-native/verified-native-session-behavior.js';
import type { AgentAdapterSessionScope } from '../src/domains/plugin/declared/agent-adapter-session-provider.js';

function fixture(catalogId: string, contributionId: string) {
  const definition = BUNDLED_AGENT_DEFINITIONS.find((item) => item.catalogId === catalogId);
  assert.ok(definition);
  const archive = BUNDLED_PACKAGE_ARCHIVES[catalogId];
  assert.ok(archive);
  const { manifest, producer } = definition;
  const declaration = agentAdapterDeclaration.parse(producer.adapterDeclaration);
  const entry = agentAdapterEntries(declaration).find((adapter) => adapter.id === contributionId);
  assert.ok(entry);
  const admission = {
    instance: {
      pluginId: manifest.pluginId,
      pluginInstanceId: 'fixtures',
      packageDigest: archive.packageDigest,
      lifecycleState: 'installed',
      activationState: 'enabled',
      runtimeState: 'healthy',
      lifecycleRevision: 7,
    },
    packageRecord: {
      pluginId: manifest.pluginId,
      version: manifest.version,
      manifest,
      packageState: 'installed',
      packageDigest: archive.packageDigest,
      provenance: { kind: 'catalog', catalogId, packageName: producer.packageName },
    },
  } as PluginRuntimeAdmission;
  return { admission, entry, declaration };
}

const resume = { nativeSessionId: 'saved-native-id', onUnavailable: 'start_new' } as const;
const session = { sessionId: 'host-session', cwd: process.cwd(), instructions: 'Fixture identity', resume };

test('only the admitted archive and contribution select a Host session bridge', () => {
  const { admission, entry } = fixture('official.agent-agy', 'agy');
  assert.ok(createUnifiedSessionGrant({ admission, entry }));
  assert.equal(createUnifiedSessionGrant({ admission, entry: { ...entry, id: 'other' } }), undefined);
  assert.equal(
    createUnifiedSessionGrant({
      admission: {
        ...admission,
        packageRecord: { ...admission.packageRecord, provenance: { kind: 'local-archive' } },
      },
      entry,
    }),
    undefined,
  );
  const foreign = BUNDLED_PACKAGE_ARCHIVES['official.agent-codex'].packageDigest;
  assert.equal(
    createUnifiedSessionGrant({
      admission: {
        instance: { ...admission.instance, packageDigest: foreign },
        packageRecord: { ...admission.packageRecord, packageDigest: foreign },
      },
      entry,
    }),
    undefined,
  );
});

test('AGY demands its exact saved native ID and passes the frozen scope only to the Host dispatcher', async () => {
  const { admission, entry } = fixture('official.agent-agy', 'agy');
  const bridge = createUnifiedSessionGrant({ admission, entry });
  assert.ok(bridge);
  const lifetime = new AbortController();
  const provider = bridge.createProvider('agy-fixture', lifetime.signal, async (action, params, _, scope) => {
    assert.equal(action, 'openSession');
    assert.deepEqual(params, {
      sessionId: session.sessionId,
      instructions: session.instructions,
      resume: { ...resume, onUnavailable: 'fail' },
    });
    assert.equal(scope?.cwd, session.cwd);
    assert.equal(scope?.resumeNativeSessionId, resume.nativeSessionId);
    return { ok: true, binding: { state: 'bound', nativeSessionId: resume.nativeSessionId } };
  });
  assert.equal(provider.sessionLifetime, 'turn');
  assert.equal(provider.requiresExactSavedResume?.(undefined), true);
  const result = await provider.openSession(session, lifetime.signal);
  assert.deepEqual(result, { ok: true, binding: { state: 'bound', nativeSessionId: resume.nativeSessionId } });
});

test('the Host bridge refuses absent launch authority and keeps original Kimi history for restoration', async () => {
  const { admission, entry } = fixture('official.agent-kimi', 'kimi');
  const bridge = createUnifiedSessionGrant({ admission, entry, grant: () => undefined });
  assert.ok(bridge);
  const lifetime = new AbortController();
  assert.throws(() => bridge.grant(lifetime.signal, 'openSession'), HostProviderLaunchRejected);
  assert.equal(bridge.grant(lifetime.signal, 'account'), undefined);
  let attempts = 0;
  const provider = bridge.createProvider('kimi-fixture', lifetime.signal, async () => {
    attempts += 1;
    return { ok: false, code: 'resume_unavailable', reason: 'Fixture identity changed', identityStatus: 'stale' };
  });
  const result = await provider.openSession(session, lifetime.signal);
  assert.equal(attempts, 1);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'resume_requires_history');
});

test('the official Kimi bridge selects a per-invocation Windows Job only for ordinary CLI turns', () => {
  const { admission, entry } = fixture('official.agent-kimi', 'kimi');
  const bridge = createUnifiedSessionGrant({ admission, entry });
  assert.ok(bridge);
  const preferences = {
    model: 'fixture-model',
    effort: '',
    clientId: 'kimi',
    carrier: 'cli',
    configurationSource: 'native_tool',
    nativeAuthentication: true,
  } as const;
  const workspace = { ...preferences, workspaceWriteApproval: 'ask_user' } as const;
  const provider = bridge.createProvider('kimi-job-fixture', new AbortController().signal, async () => ({}));
  const needsJob = provider.windowsProviderHostForTurn;
  assert.ok(needsJob);
  assert.equal(needsJob({ executionPreferences: preferences }), process.platform === 'win32');
  assert.equal(needsJob({ executionPreferences: workspace }), false);
  assert.equal(
    needsJob({
      executionPreferences: workspace,
      executionAccount: {
        accountRef: 'fixture',
        authType: 'api_key',
        accountRevision: 'fixture',
        displayName: 'fixture',
      },
    }),
    process.platform === 'win32',
  );
  assert.equal(needsJob({ executionPreferences: { ...preferences, carrier: 'acp' } }), false);
});

test('a Kimi carrier change releases the old session before reclaiming history for the new carrier', async () => {
  const { admission, entry } = fixture('official.agent-kimi', 'kimi');
  const unified = createUnifiedSessionGrant({ admission, entry });
  assert.ok(unified);
  for (const [before, after] of [
    ['cli', 'acp'],
    ['acp', 'cli'],
  ] as const) {
    const lifetime = new AbortController();
    const catId = createCatId('kimi-fixture');
    const calls: string[] = [];
    const provider = unified.createProvider(catId, lifetime.signal, async (action, _, __, scope) => {
      if (action === 'release') {
        calls.push(`release:${scope?.sessionId}`);
        return { ok: true };
      }
      const carrier = scope?.hostOptions?.executionPreferences?.carrier;
      calls.push(`${action}:${carrier}`);
      if (action === 'openSession') {
        assert.equal(scope?.resumeNativeSessionId, undefined);
        return { ok: true, binding: { state: 'bound', nativeSessionId: `native-${carrier}` } };
      }
      assert.equal(action, 'startTurn');
      assert.equal(scope?.nativeSessionId, `native-${carrier}`);
      return (async function* () {
        yield { type: 'done', outcome: 'completed' };
      })();
    });
    const bridge = new AgentSessionBridgeService({
      catId,
      provider,
      passHostOptions: true,
      resolveHostSession: (opts) => ({ sessionId: opts?.hostSessionId ?? '', resumeNativeSessionId: opts?.sessionId }),
    });
    const run = (carrier: typeof before, hostSessionId: string, nativeSessionId?: string) =>
      Array.fromAsync(
        bridge.invoke('Fixture prompt', {
          invocationId: `${hostSessionId}-${carrier}`,
          hostSessionId,
          sessionId: nativeSessionId,
          executionPreferences: {
            clientId: 'kimi',
            carrier,
            model: 'fixture-model',
            effort: '',
            configurationSource: 'native_tool',
            nativeAuthentication: true,
          },
        }),
      );
    assert.equal((await run(before, 'original')).at(-1)?.errorCode, undefined);
    const switched = await run(after, 'original', `native-${before}`);
    assert.equal(switched.at(-1)?.errorCode, 'resume_requires_history');
    assert.equal((await run(after, 'replacement')).at(-1)?.errorCode, undefined);
    assert.deepEqual(calls, [
      `openSession:${before}`,
      `startTurn:${before}`,
      'release:original',
      `openSession:${after}`,
      `startTurn:${after}`,
    ]);
    await bridge.releaseAll('fixture_complete');
  }
});

test('official Claude Print pins its history restore policy and distinguishes strict identity drift', async () => {
  const { admission, entry } = fixture('official.agent-claude-code', 'claude-code');
  const bridge = createUnifiedSessionGrant({ admission, entry });
  assert.ok(bridge);
  const lifetime = new AbortController();
  const provider = bridge.createProvider('claude-fixture', lifetime.signal, async () => ({
    ok: false,
    code: 'resume_unavailable',
    reason: 'Fixture identity changed',
    identityStatus: 'stale',
  }));
  assert.equal(provider.restoresHistoryOnIdentityChange, true);
  const registry = new SessionImplementationRegistry();
  const ref = { pluginId: 'official.agent-claude-code', contributionId: 'claude-code' };
  registry.register(ref, () => provider);
  const service = new RegisteredSessionAgentService({ catId: createCatId('claude-fixture'), ref, registry });
  assert.equal(service.forInvocation().restoresHistoryOnIdentityChange, true);
  const ordinary = await provider.openSession(session, lifetime.signal);
  assert.equal(ordinary.ok, false);
  assert.equal(ordinary.code, 'resume_requires_history');
  const strict = await provider.openSession(
    { ...session, resume: { ...resume, onUnavailable: 'fail' } },
    lifetime.signal,
  );
  assert.equal(strict.ok, false);
  assert.equal(strict.code, 'resume_unavailable');
});

test('verified AGY selects Worker stdio or resident ACP using the existing saved-role controls', async (t) => {
  const { admission, entry } = fixture('official.agent-agy', 'agy');
  const projectRoot = await mkdtemp(join(tmpdir(), 'agent-bridge-role-'));
  const template = join(projectRoot, 'cat-template.json');
  t.after(async () => {
    await unlink(template);
    await rmdir(projectRoot);
  });

  const catId = 'agy-fixture-saved';
  const config = { command: 'agy', startupArgs: ['acp'], transport: 'stdio' } as const;
  await writeFile(template, JSON.stringify({ breeds: [{ catId, variants: [{ acp: config }] }] }));
  const lifetime = new AbortController();
  const auth = {
    accountRef: 'fixture',
    authType: 'oauth',
    accountRevision: 'fixture',
    displayName: 'fixture',
  } as const;
  const frozen = {
    ...session,
    cwd: projectRoot,
    model: 'fixture-model',
    executionAccount: auth,
    hostOptions: {
      registeredAcpLaunch: {
        projectRoot,
        config,
        agyProfile: { enabled: true, carrier: 'acp', model: 'fixture-model' },
      },
    },
  } as AgentAdapterSessionScope;
  for (const installation of [admission, upgradedAdmission(admission)]) {
    const bridge = createUnifiedSessionGrant({ admission: installation, entry });
    assert.ok(bridge);
    const stdio = bridge.grant(lifetime.signal, 'openSession', { catId, hostSession: frozen });
    assert.equal(typeof stdio?.openProcess, 'function');
    assert.equal(stdio?.acp, undefined);
    const resident = bridge.grant(lifetime.signal, 'openSession', {
      catId,
      hostSession: {
        ...frozen,
        hostOptions: {
          ...frozen.hostOptions,
          frozenAcpMcpServers: [{ type: 'http', name: 'fixture-mcp', url: 'http://127.0.0.1:3210/mcp', headers: [] }],
        },
      },
    });
    assert.equal(typeof resident?.acp?.open, 'function');
    assert.equal(resident?.openProcess, undefined);
    assert.throws(
      () =>
        bridge.grant(lifetime.signal, 'openSession', {
          catId,
          hostSession: { ...frozen, executionAccount: { ...auth, authType: 'api_key' } },
        }),
      HostProviderLaunchRejected,
    );
  }
});

function registeredDiscovery(
  catalogId: string,
  contributionId: string,
  grant: AgentAdapterRuntimeGrant,
  invoke: Parameters<typeof createAgentAdapterV2Access>[1]['invoke'],
) {
  const { admission, declaration } = fixture(catalogId, contributionId);
  const lifetime = new AbortController();
  const registry = new SessionImplementationRegistry();
  const ref = { pluginId: admission.instance.pluginId, contributionId };
  const access = createAgentAdapterV2Access(
    { readCurrentAuthority: async () => admission },
    {
      agentAdapterV2: () => declaration,
      agentAdapterPackageRoot: () => undefined,
      operationActivationSignal: () => lifetime.signal,
      invoke,
    },
    undefined,
    (request) => createUnifiedSessionGrant({ ...request, grant }),
  );
  const release = access.registerSession(admission, registry);
  assert.ok(release);
  assert.equal(registry.has(ref), true);
  return { access, admission, ref, registry, release };
}

test('registered AGY CLI admits read-only requests and rejects a callback allowlist before Worker dispatch', async (t) => {
  const catId = createCatId('agy-scoped-policy-fixture');
  const model = 'fixture-model';
  catRegistry.register(catId, {
    id: catId,
    name: 'AGY fixture',
    displayName: 'AGY fixture',
    avatar: '/fixture.png',
    color: { primary: '#000000', secondary: '#ffffff' },
    mentionPatterns: [],
    clientId: 'google',
    carrier: 'cli',
    defaultModel: model,
    configurationSource: 'native_tool',
    mcpSupport: false,
    roleDescription: 'Fixture',
    personality: 'Fixture',
    agyProfile: { enabled: true, carrier: 'native', model },
  });
  const actions: string[] = [];
  const { registry, ref, release } = registeredDiscovery(
    'official.agent-agy',
    'agy',
    grantAgentAdapterNativeRuntime,
    async (_instance, action, params, options) => {
      actions.push(action);
      if (action === 'agy.openSession') {
        assert.ok(options?.nativeRuntime?.prepare);
        assert.ok(options.signal);
        assert.equal(typeof params.sessionId, 'string');
        assert.equal(typeof params.instructions, 'string');
        await options.nativeRuntime.prepare(
          { hostSessionId: String(params.sessionId), instructions: String(params.instructions) },
          options.signal,
        );
        return { ok: true, binding: { state: 'pending_first_input' } };
      }
      if (action === 'agy.startTurn') {
        assert.ok(options?.nativeRuntime?.run);
        return (async function* () {
          yield { type: 'done', outcome: 'completed' };
        })();
      }
      assert.equal(action, 'agy.release');
      return { ok: true };
    },
  );
  t.after(release);
  const service = new RegisteredSessionAgentService({ catId, ref, registry });
  const readOnly = { mode: 'read_only', replayDeniedToolNames: [] } as const;
  const callbackAllowlist = { mode: 'callback_allowlist', allowedCallbackRoutes: [] } as const;
  const invoke = (toolExecutionPolicy: ToolExecutionPolicy) =>
    Array.fromAsync(
      service.invoke('Fixture', {
        hostSessionId: 'agy-fixture',
        invocationId: 'agy-fixture-turn',
        executionAccountProjectRoot: process.cwd(),
        executionPreferences: {
          clientId: 'google',
          carrier: 'cli',
          model,
          effort: '',
          configurationSource: 'native_tool',
          nativeAuthentication: true,
        },
        toolExecutionPolicy,
      }),
    );
  assert.equal(service.supportsToolExecutionPolicy?.(readOnly), true);
  assert.equal(service.forInvocation().supportsToolExecutionPolicy?.(callbackAllowlist), false);
  assert.equal((await invoke(callbackAllowlist)).at(-1)?.errorCode, 'read_only_tool_policy_unavailable');
  assert.deepEqual(actions, []);
  assert.equal((await invoke(readOnly)).at(-1)?.errorCode, undefined);
  assert.deepEqual(actions, ['agy.openSession', 'agy.startTurn', 'agy.release']);
});

test('the official Kimi quota dispatcher confines frozen account coordinates to its verified grant', async () => {
  const account = {
    projectRoot: process.cwd(),
    accountRef: 'quota-fixture',
    accountRevision: 'revision-one',
    credentialVersion: 'credential-generation-one',
  };
  const observation = {
    source: 'native-command',
    observedAt: 1_767_000_000_000,
    windows: [{ id: 'weekly', label: 'Weekly', unit: 'ratio', used: 0.37 }],
  } as const;
  let workerCalls = 0;
  const { access, admission, ref, release } = registeredDiscovery(
    'official.agent-kimi',
    'kimi',
    (request) => {
      assert.equal(request.action, 'quota');
      assert.deepEqual(request.account, account);
      assert.equal(request.packageDigest, admission.instance.packageDigest);
      return {
        terminal: {
          async capture() {
            return { output: 'fixture terminal', observedAt: observation.observedAt };
          },
        },
      };
    },
    async (id, action, params, options) => {
      workerCalls += 1;
      assert.equal(id, admission.instance.pluginInstanceId);
      assert.equal(action, 'kimi.quota');
      assert.deepEqual(params, {});
      assert.deepEqual(Object.keys(options?.nativeRuntime ?? {}), ['terminal']);
      assert.ok(options?.signal);
      assert.deepEqual(await options.nativeRuntime?.terminal?.capture({ submit: '/usage' }, options.signal), {
        output: 'fixture terminal',
        observedAt: observation.observedAt,
      });
      return observation;
    },
  );
  const catalog = { catalogId: 'official.agent-kimi', packageName: '@clowder-ai/agent-kimi' };
  assert.deepEqual(await access.quotaAdapter(ref), {
    ref,
    catalog,
    lifecycleRevision: admission.instance.lifecycleRevision,
  });
  assert.equal(await access.quotaAdapter({ ...ref, contributionId: 'unknown' }), undefined);
  await assert.rejects(access.quota(ref, { account, catalog: { ...catalog, packageName: '@fixture/other' } }));
  assert.equal(workerCalls, 0);
  const result = await access.quota(ref, { account, catalog });
  assert.deepEqual(result, {
    observation,
    binding: {
      ref: 'plugin:official.agent-kimi/kimi',
      pluginInstanceId: admission.instance.pluginInstanceId,
      packageDigest: admission.instance.packageDigest,
      lifecycleRevision: 7,
    },
  });
  release();
  await assert.rejects(access.quota(ref, { account, catalog }));
  assert.equal(await access.quotaAdapter(ref), undefined);
  assert.equal(workerCalls, 1);
});

test('official DSH models keep their declared action and fence catalog identity across disposal', async () => {
  const request = { projectRoot: process.cwd(), configurationSource: 'managed_account' };
  const models = {
    status: 'configured',
    defaultModel: 'fixture-model',
    defaultModelSource: 'account_config',
    models: [{ label: 'Configured Model', value: 'fixture-model' }],
  };
  let workerCalls = 0;
  const { access, ref, release } = registeredDiscovery(
    'official.agent-dsh',
    'dsh',
    (grant) => {
      assert.equal(grant.action, 'modelCatalog');
      assert.equal(grant.account, undefined);
      assert.equal(grant.hostSession, undefined);
      return undefined;
    },
    async (_id, action, params, options) => {
      workerCalls += 1;
      assert.equal(action, 'dsh.catalog');
      assert.deepEqual(params, request);
      assert.equal(options?.nativeRuntime, undefined);
      return models;
    },
  );
  const catalog = { catalogId: 'official.agent-dsh', packageName: '@clowder-ai/agent-dsh' };
  await assert.rejects(
    access.modelCatalog(ref, request, { catalog: { ...catalog, catalogId: 'spoofed.agent-dsh' } }),
    /outside the active official catalog/,
  );
  assert.equal(await access.modelCatalog({ ...ref, contributionId: 'untested' }, request, { catalog }), undefined);
  assert.equal(workerCalls, 0);
  assert.deepEqual(await access.modelCatalog(ref, request, { catalog }), models);
  release();
  await assert.rejects(access.modelCatalog(ref, request, { catalog }), /outside the active official catalog/);
  assert.equal(workerCalls, 1);
});

function upgradedAdmission(admission: PluginRuntimeAdmission): PluginRuntimeAdmission {
  const version = '0.2.1';
  const packageDigest = 'sha512-' + Buffer.alloc(64, 71).toString('base64');
  return {
    instance: { ...admission.instance, packageDigest },
    packageRecord: {
      ...admission.packageRecord,
      packageDigest,
      version,
      manifest: { ...admission.packageRecord.manifest, version },
    },
  };
}

test('the verified official upgrade keeps the registered contribution and rejects forged identity', () => {
  const { admission, entry } = fixture('official.agent-agy', 'agy');
  const upgraded = upgradedAdmission(admission);
  let granted: Parameters<AgentAdapterRuntimeGrant>[0] | undefined;
  const bridge = createUnifiedSessionGrant({
    admission: upgraded,
    entry,
    grant(request) {
      granted = request;
      return undefined;
    },
  });
  assert.ok(bridge);
  bridge.grant(new AbortController().signal, 'detect');
  const request = granted;
  assert.ok(request?.officialNativeSessionProof);
  assert.equal(matchesOfficialNativeSession(request), true);
  assert.equal(matchesOfficialNativeSession({ ...request, pluginInstanceId: 'another-instance' }), false);
  assert.equal(matchesOfficialNativeSession({ ...request, contributionId: 'another-contribution' }), false);
  assert.equal(matchesOfficialNativeSession({ ...request, packageDigest: admission.instance.packageDigest }), false);
  assert.equal(
    matchesOfficialNativeSession({ ...request, officialNativeSessionProof: { ...request.officialNativeSessionProof } }),
    false,
  );
  for (const candidate of [
    {
      ...upgraded,
      packageRecord: { ...upgraded.packageRecord, provenance: { kind: 'local-archive' as const } },
    },
    { ...upgraded, packageRecord: { ...upgraded.packageRecord, packageDigest: admission.instance.packageDigest } },
    {
      ...upgraded,
      packageRecord: { ...upgraded.packageRecord, manifest: admission.packageRecord.manifest },
    },
    {
      ...upgraded,
      packageRecord: { ...upgraded.packageRecord, packageState: 'quarantined' as const },
    },
  ]) {
    assert.equal(createUnifiedSessionGrant({ admission: candidate, entry }), undefined);
  }
  const noSettings = { ...entry, operations: [] };
  assert.equal(createUnifiedSessionGrant({ admission: upgraded, entry: noSettings }), undefined);
});
