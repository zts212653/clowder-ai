import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import {
  ExecutionAdmissionConflict,
  StaleServiceSourceConflict,
} from '../../dist/domains/cats/services/agents/registry/AgentServiceUnavailableError.js';
import { configuredAcpMemberForAdmission } from '../helpers/configured-acp-member.js';

async function fixture(t, memberEnvironment) {
  const root = mkdtempSync(join(tmpdir(), 'acp-effective-configuration-'));
  const profileId = 'effective-configuration';
  const input = {
    projectRoot: root,
    config: {
      ...catRegistry.getAllConfigs().codex,
      id: profileId,
      clientId: 'acp',
      configurationSource: 'native_tool',
      accountRef: undefined,
      mcpSupport: false,
      ...(memberEnvironment ? { env: memberEnvironment } : {}),
    },
    model: 'fixture-model',
    acpConfig: { command: process.execPath, startupArgs: [], bootstrapRoot: join(root, 'bootstrap') },
  };
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    input,
    root,
    options: { workingDirectory: root, mcpSupport: false },
    create: () => configuredAcpMemberForAdmission(t, input),
  };
}

function environment(t, name, value) {
  const original = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (original === undefined) delete process.env[name];
    else process.env[name] = original;
  });
}

test('unrelated Host environment changes neither admission nor compatible ACP pool identity', async (t) => {
  const key = 'ROLE_CONFIGURATION_UNUSED';
  environment(t, key, 'first');
  const f = await fixture(t);
  const first = f.create();
  await first.service.captureInvocationOptions(f.options);
  process.env[key] = 'second';
  assert.equal(first.matches(f.input), true);
  await first.service.captureInvocationOptions(f.options);
});

test(
  'a rewritten shell startup path remains a declared process dependency',
  { skip: process.platform === 'win32' },
  async (t) => {
    environment(t, 'ROLE_SHELL_STARTUP', '/tmp/provider-shell-before');
    const f = await fixture(t, { ZDOTDIR: '${ROLE_SHELL_STARTUP}' });
    const first = f.create();
    assert.equal(first.matches(f.input), true);
    process.env.ROLE_SHELL_STARTUP = '/tmp/provider-shell-after';
    await assert.rejects(first.service.captureInvocationOptions(f.options), StaleServiceSourceConflict);
  },
);

test('display-only account edits keep the pool; effective credentials refresh and drain it', async (t) => {
  const f = await fixture(t, { VENDOR_SECRET: 'member-must-not-override-account' });
  environment(t, 'CAT_CAFE_GLOBAL_CONFIG_ROOT', f.root);
  mkdirSync(join(f.root, '.cat-cafe'));
  const account = {
    clientId: 'openai',
    authType: 'api_key',
    displayName: 'before',
    models: ['gpt-test'],
    envVars: { VENDOR_SECRET: '${api_key}' },
  };
  const saveAccount = () =>
    writeFileSync(join(f.root, '.cat-cafe/accounts.json'), JSON.stringify({ fixture: account }));
  const saveKey = (apiKey) =>
    writeFileSync(join(f.root, '.cat-cafe/credentials.json'), JSON.stringify({ fixture: { apiKey } }));
  saveAccount();
  saveKey('synthetic-first');
  Object.assign(f.input.config, {
    clientId: 'openai',
    defaultModel: 'gpt-test',
    configurationSource: 'managed_account',
    accountRef: 'fixture',
  });
  f.input.model = 'gpt-test';
  const first = f.create();
  account.displayName = 'after';
  saveAccount();
  await first.service.captureInvocationOptions({ ...f.options, accountRef: 'fixture' });
  assert.equal(first.matches(f.input), true);
  saveKey('synthetic-second');
  await assert.rejects(
    first.service.captureInvocationOptions({ ...f.options, accountRef: 'fixture' }),
    (error) => error instanceof StaleServiceSourceConflict && !/synthetic-(first|second)/.test(error.message),
  );
  assert.equal(first.matches(f.input), false);
  await first.retire();
  assert.equal(f.create().matches(f.input), true);
});

test('MCP whitelist changes are captured at the session boundary without replacing a compatible process', async (t) => {
  const f = await fixture(t);
  environment(t, 'CAT_CAFE_CONFIG_ROOT', f.root);
  mkdirSync(join(f.root, '.cat-cafe'));
  writeFileSync(
    join(f.root, '.cat-cafe/capabilities.json'),
    JSON.stringify({
      version: 1,
      capabilities: ['a', 'b'].map((id) => ({
        id,
        type: 'mcp',
        enabled: true,
        globalEnabled: true,
        mcpServer: { command: process.execPath, args: [`--fixture=${id}`] },
      })),
    }),
  );
  f.input.config.mcpSupport = true;
  f.input.acpConfig.mcpWhitelist = ['a'];
  f.input.readCurrentAcpConfig = () => f.input.acpConfig;
  const member = f.create();
  const service = member.service;
  const options = { ...f.options, mcpSupport: true };
  const first = await service.captureInvocationOptions(options);
  f.input.acpConfig = { ...f.input.acpConfig, mcpWhitelist: ['b'] };
  const next = await service.captureInvocationOptions(options);
  assert.deepEqual(
    first.frozenAcpMcpServers.map((server) => server.name),
    ['a'],
  );
  assert.deepEqual(
    next.frozenAcpMcpServers.map((server) => server.name),
    ['b'],
  );
  f.input.acpConfig = { ...f.input.acpConfig, mcpWhitelist: undefined };
  const cleared = await service.captureInvocationOptions(options);
  assert.deepEqual(
    cleared.frozenAcpMcpServers.map((server) => server.name).sort(),
    ['a', 'b'],
    'removing a whitelist consumes the current default rather than the stale constructor list',
  );
  const raced = service.captureInvocationOptions(options);
  f.input.acpConfig = { ...f.input.acpConfig, mcpWhitelist: ['a'] };
  await assert.rejects(
    raced,
    ExecutionAdmissionConflict,
    'a session-source race must retry without rebuilding the process',
  );
  const mutated = service.captureInvocationOptions(options);
  f.input.acpConfig.mcpWhitelist.push('b');
  await assert.rejects(
    mutated,
    ExecutionAdmissionConflict,
    'capture owns its list even when the source mutates in place',
  );
  const disabled = service.captureInvocationOptions({ ...options, mcpSupport: false });
  f.input.acpConfig = { ...f.input.acpConfig, mcpWhitelist: ['a'] };
  assert.deepEqual((await disabled).frozenAcpMcpServers, [], 'disabled MCP does not depend on a whitelist');
  assert.equal(member.matches(f.input), true);
});

test('a member environment reference is resolved, frozen and refreshed only when its effective value changes', async (t) => {
  const source = 'ROLE_CONFIGURATION_SOURCE';
  environment(t, source, 'first-value');
  const f = await fixture(t, { MEMBER_SERVICE_ENDPOINT: '${ROLE_CONFIGURATION_SOURCE}' });
  const first = f.create();
  assert.equal(first.matches(f.input), true);
  await first.service.captureInvocationOptions(f.options);
  process.env[source] = 'second-value';
  await assert.rejects(first.service.captureInvocationOptions(f.options), StaleServiceSourceConflict);
  assert.equal(first.matches(f.input), false);
  await first.retire();
  const next = f.create();
  await next.service.captureInvocationOptions(f.options);
  assert.equal(next.matches(f.input), true, 'the same effective value retains the member');
  f.input.config.env = { Z_LAST: 'z', ...f.input.config.env, A_FIRST: 'a' };
  const reordered = f.create();
  f.input.config.env = Object.fromEntries(Object.entries(f.input.config.env).reverse());
  assert.equal(reordered.matches(f.input), true, 'environment declaration order does not select a new process');
});
