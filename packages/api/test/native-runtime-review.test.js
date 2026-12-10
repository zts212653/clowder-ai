import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveCatCarrier } from '../dist/config/cat-config-loader.js';
import { AcpClient } from '../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { configuredAcpMemberForAdmission } from './helpers/configured-acp-member.js';

test('Codex assembly and read model share native defaults while preserving legacy and explicit carriers', () => {
  assert.equal(resolveCatCarrier({ clientId: 'openai', configurationSource: 'native_tool' }, ''), 'app_server');
  assert.equal(
    resolveCatCarrier({ clientId: 'openai', configurationSource: 'native_tool', cli: { carrier: 'exec_json' } }, ''),
    'cli',
  );
  assert.equal(resolveCatCarrier({ clientId: 'openai' }, ''), 'cli');
  assert.equal(resolveCatCarrier({ clientId: 'openai' }, 'app_server'), 'app_server');
  assert.equal(
    resolveCatCarrier({ clientId: 'openai', configurationSource: 'native_tool', carrier: 'cli' }, ''),
    'cli',
  );
});

test('configured ACP applies explicit account env across separate launch generations', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'native-acp-account-'));
  mkdirSync(join(root, '.cat-cafe'));
  const previous = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
  const mode = process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
  if (process.platform === 'win32') process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = 'trusted-host';
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
  writeFileSync(
    join(root, '.cat-cafe/cat-catalog.json'),
    JSON.stringify({
      version: 2,
      breeds: [],
      roster: {},
      accounts: {
        team: {
          clientId: 'acp',
          authType: 'api_key',
          displayName: 'Team',
          envVars: { DEEPSEEK_API_KEY: '${api_key}' },
        },
        personal: {
          clientId: 'acp',
          authType: 'api_key',
          displayName: 'Personal',
          envVars: { DEEPSEEK_API_KEY: '${api_key}' },
        },
      },
    }),
  );
  writeFileSync(
    join(root, '.cat-cafe/credentials.json'),
    JSON.stringify({ team: { apiKey: 'fake-team' }, personal: { apiKey: 'fake-personal' } }),
  );
  const config = {
    id: 'test',
    clientId: 'acp',
    configurationSource: 'native_tool',
    defaultModel: '',
    accountRef: 'team',
  };
  const input = {
    projectRoot: root,
    config,
    model: '',
    acpConfig: { command: process.execPath, startupArgs: ['--acp'] },
  };
  let observed;
  t.mock.method(AcpClient.prototype, 'initialize', async function () {
    observed = this.config.preparedEnv.DEEPSEEK_API_KEY;
    throw new Error('fixture stopped before OS launch');
  });
  const inspect = async (member) => {
    const events = await Array.fromAsync(member.service.invoke('fixture'));
    assert.match(events.find(({ type }) => type === 'error')?.error ?? '', /fixture stopped before OS launch/);
    return observed;
  };
  try {
    const first = configuredAcpMemberForAdmission(t, input);
    assert.equal(await inspect(first), 'fake-team');
    const second = { ...input, config: { ...config, accountRef: 'personal' } };
    assert.equal(first.matches(second), false);
    await first.retire();
    assert.equal(await inspect(configuredAcpMemberForAdmission(t, second)), 'fake-personal');
    assert.throws(
      () => configuredAcpMemberForAdmission(t, { ...input, config: { ...config, accountRef: 'missing' } }),
      /missing-account-binding/,
    );
  } finally {
    if (previous === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = previous;
    if (mode === undefined) delete process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
    else process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = mode;
  }
});
