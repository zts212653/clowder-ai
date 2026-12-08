import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import {
  openCodeDataAuthority,
  supportsOpenCodeRunJsonRole,
  usesDefaultOpenCodeRunJson,
} from '../src/domains/plugin/declared/agent-adapter-native/opencode-run-json-role.js';
import { buildChildEnv } from '../src/utils/cli-spawn.js';

test('OpenCode data authority prefers the dedicated binding and rejects incompatible overrides', () => {
  const bound = resolve('bound-profile');
  const ambient = resolve('ambient-profile');
  const userProfile = resolve('user-profile');
  const env = { CAT_CAFE_OPENCODE_DATA_HOME: bound, XDG_DATA_HOME: ambient, USERPROFILE: userProfile };
  assert.deepEqual(openCodeDataAuthority(env), { root: bound, parts: [] });
  assert.deepEqual(openCodeDataAuthority({ XDG_DATA_HOME: ambient, USERPROFILE: userProfile }), {
    root: ambient,
    parts: [],
  });
  assert.deepEqual(openCodeDataAuthority({ USERPROFILE: userProfile, HOME: ambient }), {
    root: userProfile,
    parts: ['.local', 'share'],
  });
  assert.equal(openCodeDataAuthority({ ...env, CAT_CAFE_OPENCODE_DATA_HOME: 'relative' }), undefined);
  assert.equal(openCodeDataAuthority({ ...env, OPENCODE_DB: resolve('other.db') }), undefined);
});

test('ordinary OpenCode eligibility preserves explicit choices and interactive approval', () => {
  const role = {
    clientId: 'opencode',
    carrier: 'cli',
    configurationSource: 'native_tool',
    defaultModel: 'fixture/model',
    mcpSupport: false,
  } as const;
  const env = { USERPROFILE: resolve('user-profile') };

  assert.equal(supportsOpenCodeRunJsonRole(role), true);
  assert.equal(usesDefaultOpenCodeRunJson(role, env), process.platform === 'win32');
  assert.equal(supportsOpenCodeRunJsonRole({ ...role, executionApproval: 'ask_user' }), false);
  assert.equal(supportsOpenCodeRunJsonRole({ ...role, mcpSupport: true }), false);
  assert.equal(usesDefaultOpenCodeRunJson({ ...role, agentProvider: null }, env), false);
  assert.equal(usesDefaultOpenCodeRunJson({ ...role, defaultModel: '--invalid' }, env), false);
});

test('generic child launches never receive the private OpenCode binding', (t) => {
  const marker = 'CAT_CAFE_OPENCODE_DATA_HOME';
  const previous = process.env[marker];
  t.after(() => {
    if (previous === undefined) delete process.env[marker];
    else process.env[marker] = previous;
  });
  process.env[marker] = resolve('bound-profile');
  const ambient = resolve('ambient-profile');
  const child = buildChildEnv({ [marker]: resolve('overridden-profile'), XDG_DATA_HOME: ambient });

  assert.equal(child[marker], undefined);
  assert.equal(child.XDG_DATA_HOME, ambient);
});
