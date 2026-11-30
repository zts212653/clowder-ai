import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { CORE_11_TOOL_NAMES } from '@cat-cafe/mcp-server/dist/session-tool-surface.js';
import { toolsetEnvFromInvocation } from '../dist/routes/member-mcp.js';

const saved = new Map();
function setEnv(key, value) {
  if (!saved.has(key)) saved.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});

const record = (toolExecutionPolicy) => ({ toolExecutionPolicy });

test('core-11 pilot knob exposes exactly the locked core in order', () => {
  setEnv('CAT_CAFE_MEMBER_TOOL_SURFACE', 'core-11');
  const env = toolsetEnvFromInvocation(record(undefined));
  assert.deepEqual(env.visibleToolNames, [...CORE_11_TOOL_NAMES]);
});

test('pilot visibility still respects the durable allowlist and read_only denial', () => {
  setEnv('CAT_CAFE_MEMBER_TOOL_SURFACE', 'core-11');
  const scoped = toolsetEnvFromInvocation(
    record({
      mode: 'watcher',
      maxToolCalls: 6,
      allowedToolNames: ['cat_cafe_hold_ball'],
      allowedCallbackRoutes: [],
    }),
  );
  assert.deepEqual(scoped.visibleToolNames, ['cat_cafe_hold_ball']);

  const denied = toolsetEnvFromInvocation(record({ mode: 'read_only', replayDeniedToolNames: [] }));
  assert.deepEqual(denied.visibleToolNames, []);
  assert.deepEqual(denied.allowedToolNames, []);
});

test('production keeps the full member surface when the knob is unset', () => {
  setEnv('CAT_CAFE_MEMBER_TOOL_SURFACE', undefined);
  const env = toolsetEnvFromInvocation(record(undefined));
  assert.equal(env.visibleToolNames, undefined);
});
