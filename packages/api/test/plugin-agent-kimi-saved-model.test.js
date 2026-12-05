import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { buildKimiLaunchArguments } from '@clowder-ai/agent-access/runtime/kimi-launch-arguments';
import { writeCatalogAccount } from '../dist/config/catalog-accounts.js';
import { writeCredential } from '../dist/config/credentials.js';
import { freezeExecutionAccountBinding } from '../dist/domains/cats/services/agents/invocation/execution-account-binding.js';
import { captureKimiMcpConfig } from '../dist/domains/cats/services/agents/providers/kimi-mcp-config.js';
import { captureMemberExecutionPreferences } from '../dist/domains/cats/services/agents/providers/member-execution-preferences.js';
import { SessionImplementationRegistry } from '../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import {
  grantAgentAdapterKimiPrint,
  kimiNativeMemberPreparation,
  resolveKimiV1Grant,
} from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-kimi-native-grant.js';
import { registerAgentAdapterV1Session } from '../dist/domains/plugin/declared/agent-adapter-v1-access.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';

test('Kimi API-key launch keeps the saved bare model with the real workspace MCP plan', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kimi-model-binding-'));
  const cwd = join(root, 'workspace');
  const nativeHome = join(root, 'isolated-native-home');
  const bin = join(root, 'bin');
  await Promise.all([cwd, nativeHome, bin].map((path) => mkdir(path)));
  const vars = {
    CAT_CAFE_CONFIG_ROOT: root,
    CAT_CAFE_GLOBAL_CONFIG_ROOT: root,
    CAT_CAFE_DATA_DIR: join(root, 'data'),
    PATH: bin + delimiter + process.env.PATH,
  };
  const previous = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  Object.assign(process.env, vars);
  invalidateCliCommand('kimi');
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    invalidateCliCommand('kimi');
    await rm(root, { recursive: true, force: true });
  });

  const model = 'isolated-kimi-model';
  const fallbackModel = 'fixture-owner-default/different-model';
  const catId = 'kimi-model-fixture';
  const accountRef = 'isolated-kimi-gateway';
  const callbackEnv = { CAT_CAFE_CAT_ID: catId, KIMI_CODE_HOME: nativeHome };
  await writeFile(join(nativeHome, 'config.toml'), `default_model = "${fallbackModel}"\n`);
  const script = join(bin, 'model.cjs');
  await writeFile(script, 'console.log(JSON.stringify({ fixtureModel: process.env.KIMI_MODEL_NAME }));\n');
  const shim = join(bin, process.platform === 'win32' ? 'kimi.cmd' : 'kimi');
  await writeFile(
    shim,
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "%~dp0\\model.cjs"\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`,
    { mode: 0o700 },
  );
  assert.equal(await realpath(resolveCliCommand('kimi')), await realpath(shim));
  writeCatalogAccount(root, accountRef, {
    clientId: 'kimi',
    authType: 'api_key',
    baseUrl: 'http://127.0.0.1:1',
  });
  writeCredential(accountRef, { apiKey: 'synthetic-unused-key' }, root);
  const binding = freezeExecutionAccountBinding({
    catId,
    catConfig: {
      id: catId,
      clientId: 'kimi',
      carrier: 'cli',
      configurationSource: 'managed_account',
      defaultModel: model,
      agentProvider: 'plugin:official.agent-kimi/kimi',
      accountRef,
      mcpSupport: false,
    },
    workspace: { workingDirectory: cwd, usesDefaultWorkspace: false },
  });
  assert.equal(binding.executionPreferences?.model, model);
  const frozenKimiMcpConfig = await captureKimiMcpConfig({ callbackEnv, workingDirectory: cwd, mcpSupport: false });
  assert.equal(await realpath(frozenKimiMcpConfig.nativeDirectory), await realpath(nativeHome));
  assert.ok(frozenKimiMcpConfig.mcpConfig);
  const sessionId = 'model-fixture-host-session';
  const instructions = 'Synthetic Kimi role';
  const prompt = 'Synthetic model selection, no network';
  const activation = new AbortController();
  const hostSession = {
    sessionId,
    instructions,
    cwd,
    model,
    executionAccount: binding.executionAccount,
    hostOptions: {
      callbackEnv,
      frozenKimiMcpConfig,
      executionPreferences: binding.executionPreferences,
      executionAccountProjectRoot: root,
    },
  };
  const request = {
    catId,
    packageRoot: root,
    lifetime: activation.signal,
    hostSession,
  };
  try {
    const { prepare } = grantAgentAdapterKimiPrint({ ...request, action: 'openSession' });
    const { agentFile } = await prepare({ hostSessionId: sessionId, instructions }, t.signal);
    const { run } = grantAgentAdapterKimiPrint({
      ...request,
      action: 'startTurn',
      hostSession: { ...hostSession, prompt },
    });
    const { args } = buildKimiLaunchArguments({ agentFile, model, prompt, imageAccessDirs: [] });
    const records = await Array.fromAsync(await run({ hostSessionId: sessionId, args }, t.signal));
    assert.deepEqual(records, [
      { kind: 'record', value: { fixtureModel: model } },
      { kind: 'exit', code: 0 },
    ]);
  } finally {
    grantAgentAdapterKimiPrint({ ...request, action: 'release' });
    activation.abort();
  }
});

test('a qualified Kimi member follows CLI defaults and collects ACP tools after changing carrier', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kimi-follow-native-model-'));
  const nativeHome = join(root, 'native');
  const cwd = join(root, 'workspace');
  const bin = join(root, 'bin');
  await Promise.all([nativeHome, cwd, bin].map((path) => mkdir(path)));
  const vars = { CAT_CAFE_DATA_DIR: join(root, 'data'), PATH: bin + delimiter + process.env.PATH };
  const previous = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  const cats = catRegistry.getAllConfigs();
  Object.assign(process.env, vars);
  invalidateCliCommand('kimi');
  const activation = new AbortController();
  t.after(async () => {
    activation.abort();
    catRegistry.reset();
    for (const [id, config] of Object.entries(cats)) catRegistry.register(id, config);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    invalidateCliCommand('kimi');
    await rm(root, { recursive: true, force: true });
  });

  const configDefault = 'fixture-tool/default';
  await writeFile(join(nativeHome, 'config.toml'), 'default_model = "' + configDefault + '"\n');
  const script = join(bin, 'native-model.cjs');
  await writeFile(script, 'console.log(JSON.stringify({ explicitModel: process.argv.includes("--model") }));\n');
  const shim = join(bin, process.platform === 'win32' ? 'kimi.cmd' : 'kimi');
  const launch = '"' + process.execPath + '" "' + script + '"';
  const shimContent =
    process.platform === 'win32'
      ? ['@echo off', launch + ' %*', ''].join('\r\n')
      : ['#!/bin/sh', 'exec ' + launch + ' "$@"', ''].join('\n');
  await writeFile(shim, shimContent, { mode: 0o700 });
  assert.equal(await realpath(resolveCliCommand('kimi')), await realpath(shim));

  const catId = 'kimi-native-default-fixture';
  const ref = { pluginId: 'official.agent-kimi', contributionId: 'kimi' };
  const agentProvider = 'plugin:official.agent-kimi/kimi';
  const role = {
    id: catId,
    clientId: 'kimi',
    carrier: 'cli',
    configurationSource: 'native_tool',
    agentProvider,
    defaultModel: '',
    mcpSupport: false,
  };
  catRegistry.register(catId, role);
  const preferences = captureMemberExecutionPreferences(catId, role);
  assert.equal(preferences.model, '');
  const packageDigest =
    'sha512-CrAXkXE/aGzFsPKwKeiFtAXU5otQytJfbzTXveMBMrmceuhUHmpNQNbfnPGscgAINdsTlicroCBtSJSfrqm6Ug==';
  const admission = {
    instance: {
      pluginId: ref.pluginId,
      pluginInstanceId: 'kimi-fixture-approved',
      lifecycleRevision: 1,
      lifecycleState: 'installed',
      activationState: 'enabled',
      runtimeState: 'healthy',
      packageDigest,
    },
    packageRecord: {
      pluginId: ref.pluginId,
      packageDigest,
      provenance: { kind: 'local-archive', packageName: '@clowder-ai/agent-kimi' },
    },
  };
  const registry = new SessionImplementationRegistry();
  const unregister = registerAgentAdapterV1Session(
    admission,
    registry,
    { readCurrentAuthority: async () => admission },
    {
      agentAdapterV1: () => ({ id: ref.contributionId, protocolVersion: 1, operations: ['openSession'] }),
      agentAdapterV1PackageRoot: () => root,
      operationActivationSignal: () => activation.signal,
    },
    resolveKimiV1Grant,
  );
  assert.ok(unregister);
  t.after(unregister);
  const service = new RegisteredSessionAgentService({ catId, ref, registry, ...kimiNativeMemberPreparation(catId) });
  const callbackEnv = { KIMI_CODE_HOME: nativeHome, CAT_CAFE_CAT_ID: catId };
  const input = { accountEnv: callbackEnv, workingDirectory: cwd, mcpSupport: false };
  const captured = await service.forInvocation().captureInvocationOptions(input);
  assert.ok(captured.frozenKimiMcpConfig, 'CLI must keep frozen native MCP and home preparation');
  assert.equal(await realpath(captured.frozenKimiMcpConfig.nativeDirectory), await realpath(nativeHome));
  assert.equal(captured.frozenAcpMcpServers, undefined);

  const sessionId = 'fixture-host-session';
  const instructions = 'Fixture role';
  const prompt = 'Fixture prompt';
  const observed = [];
  const scope = {
    sessionId,
    cwd,
    model: '',
    instructions,
    hostOptions: {
      ...captured,
      executionPreferences: preferences,
      executionAccountProjectRoot: root,
      callbackEnv,
      beforeProviderLaunch: async (receipt) => observed.push(receipt.runtime.model),
    },
  };
  const request = {
    catId,
    packageRoot: root,
    lifetime: activation.signal,
    hostSession: scope,
  };
  try {
    const port = grantAgentAdapterKimiPrint({ ...request, action: 'openSession' });
    assert.ok(port?.prepare, 'Blank model must still expose the native launch port');
    const { agentFile } = await port.prepare({ hostSessionId: sessionId, instructions }, t.signal);
    const turn = grantAgentAdapterKimiPrint({ ...request, action: 'startTurn', hostSession: { ...scope, prompt } });
    const { args } = buildKimiLaunchArguments({ agentFile, prompt, imageAccessDirs: [] });
    const records = await Array.fromAsync(await turn.run({ hostSessionId: sessionId, args }, t.signal));
    assert.deepEqual(records, [
      { kind: 'record', value: { explicitModel: false } },
      { kind: 'exit', code: 0 },
    ]);
    assert.deepEqual(observed, [configDefault]);
    assert.equal(catRegistry.tryGet(catId).config.defaultModel, '');
  } finally {
    grantAgentAdapterKimiPrint({ ...request, action: 'release' });
  }

  catRegistry.reset();
  catRegistry.register(catId, { ...role, carrier: 'acp' });
  const acp = await service.forInvocation().captureInvocationOptions(input);
  assert.deepEqual(acp.frozenAcpMcpServers, []);
  assert.deepEqual(acp.frozenAcpMcpCurrentness, []);
  assert.equal(acp.frozenKimiMcpConfig, undefined);
});
