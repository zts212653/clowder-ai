import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pluginMcpEnvironment } from '../dist/config/capabilities/plugin-mcp-environment.js';

const server = Object.freeze({
  source: 'plugin',
  env: Object.freeze({
    CLOWDER_PLUGIN_ACTION_TOKEN: 'activation',
    CLOWDER_PLUGIN_ACTION_PATH: '/api/plugin-runtime/action',
    GAME_SETTING: 'preserved',
    CAT_CAFE_API_URL: '',
    CAT_CAFE_INVOCATION_ID: 'stale-invocation',
    CAT_CAFE_CALLBACK_TOKEN: 'stale-token',
    CAT_CAFE_CREDENTIAL_FILE: '/stale-credential',
    CAT_CAFE_NATIVE_TURN_CREDENTIAL_FILE: '/stale-native-credential',
    CAT_CAFE_NATIVE_CONNECTION_ID: 'stale-native-connection',
  }),
});

test('an issued scoped MCP receives the current file-backed invocation credentials and no owner or account fields', () => {
  const current = {
    CAT_CAFE_API_URL: 'http://127.0.0.1:43124',
    CAT_CAFE_INVOCATION_ID: 'current-invocation',
    CAT_CAFE_CREDENTIAL_FILE: '/current-owned-turn/credential.json',
  };
  const env = pluginMcpEnvironment(server, {
    ...current,
    CAT_CAFE_USER_ID: 'owner-must-not-transfer',
    CAT_CAFE_ANTHROPIC_API_KEY: 'EXAMPLE',
    OBSERVER_TOKEN: 'observer-must-not-transfer',
  });
  assert.deepEqual(env, {
    CLOWDER_PLUGIN_ACTION_TOKEN: 'activation',
    CLOWDER_PLUGIN_ACTION_PATH: '/api/plugin-runtime/action',
    GAME_SETTING: 'preserved',
    ...current,
  });
  assert.equal(server.env.CAT_CAFE_CALLBACK_TOKEN, 'stale-token', 'issued descriptor stays frozen');
});
