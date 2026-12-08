import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { captureMemberExecutionPreferences } from '../../dist/domains/cats/services/agents/invocation/native-session/member-execution-preferences.js';
import { kimiNativeMemberPreparation } from '../../dist/domains/cats/services/agents/session-contract/kimi-member-preparation.js';
import { RegisteredSessionAgentService } from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { invalidateCliCommand, resolveCliCommand } from '../../dist/utils/cli-resolve.js';
import { bundledAgentRegistry } from '../helpers/bundled-agent-registry.js';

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
  const registry = bundledAgentRegistry({
    ref,
    pluginInstanceId: 'kimi-fixture-approved',
    lifetime: activation.signal,
    packageRoot: root,
    shipped: true,
  });
  const service = new RegisteredSessionAgentService({
    catId,
    ref,
    registry,
    ...kimiNativeMemberPreparation(catId),
  });
  const callbackEnv = { KIMI_CODE_HOME: nativeHome, CAT_CAFE_CAT_ID: catId };
  const input = { accountEnv: callbackEnv, workingDirectory: cwd, mcpSupport: false };
  const captured = await service.forInvocation().captureInvocationOptions(input);
  assert.ok(captured.frozenNativeMcpConfig, 'CLI must keep frozen native MCP and home preparation');
  assert.equal(await realpath(captured.frozenNativeMcpConfig.workspace.nativeDirectory), await realpath(nativeHome));
  assert.equal(captured.frozenAcpMcpServers, undefined);

  catRegistry.reset();
  catRegistry.register(catId, { ...role, carrier: 'acp' });
  const acp = await service.forInvocation().captureInvocationOptions(input);
  assert.deepEqual(acp.frozenAcpMcpServers, []);
  assert.deepEqual(acp.frozenAcpMcpCurrentness, []);
  assert.equal(acp.frozenNativeMcpConfig, undefined);
});
