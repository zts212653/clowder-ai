import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type CatCarrier, catRegistry } from '@cat-cafe/shared';
import { sessionCacheRuntimeKey } from '../src/domains/cats/services/session/cache/session-cache-runtime.js';
import { kimiNativeMemberPreparation } from '../src/domains/plugin/declared/agent-adapter-native/agent-adapter-kimi-native-grant.js';
import { resolveRuntimeMemberSessionRef } from '../src/domains/plugin/declared/agent-adapter-official-clients.js';

test('official catalog bindings and persisted carrier aliases share canonical cache keys', () => {
  const configs = Object.values(catRegistry.getAllConfigs());
  const cases: {
    clientId: string;
    carrier: CatCarrier;
    historicalCarrier: string;
    pluginId: string;
    contributionId: string;
  }[] = [
    {
      clientId: 'anthropic',
      carrier: 'cli',
      historicalCarrier: 'claude_print_sdk',
      pluginId: 'official.agent-claude-code',
      contributionId: 'claude-code',
    },
    {
      clientId: 'anthropic',
      carrier: 'sdk',
      historicalCarrier: 'claude_agent_sdk',
      pluginId: 'official.agent-claude-code',
      contributionId: 'claude-sdk',
    },
    {
      clientId: 'openai',
      carrier: 'cli',
      historicalCarrier: 'codex_exec_json',
      pluginId: 'official.agent-codex',
      contributionId: 'codex',
    },
    {
      clientId: 'openai',
      carrier: 'app_server',
      historicalCarrier: 'codex_app_server',
      pluginId: 'official.agent-codex',
      contributionId: 'codex-app-server',
    },
    {
      clientId: 'google',
      carrier: 'cli',
      historicalCarrier: 'agy_stream_json',
      pluginId: 'official.agent-agy',
      contributionId: 'agy',
    },
    {
      clientId: 'kimi',
      carrier: 'cli',
      historicalCarrier: 'kimi_stream_json',
      pluginId: 'official.agent-kimi',
      contributionId: 'kimi',
    },
  ];
  for (const { clientId, carrier, historicalCarrier, pluginId, contributionId } of cases) {
    const member = configs.find((config) => config.clientId === clientId);
    assert.ok(member, `real template member for ${clientId}`);
    const config = { ...member, carrier, agentProvider: undefined };
    assert.deepEqual(resolveRuntimeMemberSessionRef(config), { pluginId, contributionId });
    const historical = Object.freeze({ clientId, carrier: historicalCarrier });
    assert.equal(sessionCacheRuntimeKey(historical), `${clientId}:${carrier}`);
    assert.equal(sessionCacheRuntimeKey(config), sessionCacheRuntimeKey(historical));
  }
});

test('unrecognized or incompatible service declarations stay unavailable', () => {
  assert.equal(sessionCacheRuntimeKey(undefined), undefined);
  assert.equal(sessionCacheRuntimeKey({ clientId: 'anthropic', carrier: 'undeclared' }), undefined);
  assert.equal(sessionCacheRuntimeKey({ clientId: 'google', carrier: 'claude_print_sdk' }), undefined);
  assert.equal(sessionCacheRuntimeKey({ clientId: 'anthropic', carrier: 'app_server' }), undefined);
});
