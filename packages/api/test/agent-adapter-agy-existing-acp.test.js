import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openSavedAgySession } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-agy-acp-grant.js';

test('saved AGY ACP keeps the configured identity, exact native ID and admitted scope through a new Host session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-plugin-'));
  const cwd = join(root, 'repo');
  const profileHome = join(root, 'profile');
  await Promise.all([mkdir(cwd), mkdir(profileHome)]);
  const model = 'gemini-4-neon-high';
  const config = {
    profileHome,
    profile: { enabled: true, carrier: 'acp', model, trustedWorkspaces: [cwd] },
    l0CompilerFn: async () => 'isolated role',
  };
  const ids = [];
  const nativeSessionId = 'test-agy-acp';
  const client = {
    agentCapabilities: { loadSession: true, _meta: { antigravity: { systemPrompt: { append: true } } } },
    async newSession(where, tools, meta) {
      assert.equal(where, cwd);
      assert.deepEqual(tools, []);
      assert.equal(meta.antigravity.systemPrompt.append, 'isolated role');
      assert.deepEqual(meta.antigravity.enabledTools, []);
      ids.push('new');
      return { sessionId: nativeSessionId, models: { currentModelId: model } };
    },
    async loadSession(id, where, tools, meta) {
      assert.equal(id, nativeSessionId);
      assert.equal(where, cwd);
      assert.deepEqual(tools, []);
      assert.equal(meta.antigravity.systemPrompt.append, 'isolated role');
      ids.push('load');
      return { sessionId: id, models: { currentModelId: model } };
    },
  };
  const facts = { catId: 'gemini4', model, cwd, instructions: 'isolated role', config };
  const first = await openSavedAgySession(client, facts, undefined, {});
  assert.equal(first.cliSessionId, nativeSessionId);
  const resumed = await openSavedAgySession(client, facts, nativeSessionId, { nativeSessionBinding: first });
  assert.deepEqual(resumed, first);
  await assert.rejects(openSavedAgySession(client, facts, nativeSessionId, {}), /binding/);
  await assert.rejects(
    openSavedAgySession(client, { ...facts, catId: 'different' }, nativeSessionId, { nativeSessionBinding: first }),
    /binding/,
  );
  assert.deepEqual(ids, ['new', 'load']);
});
