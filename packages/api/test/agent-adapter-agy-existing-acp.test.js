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

test('workspace file approval is scoped to the current member session, physical workspace and named tools', async () => {
  const { createAgyAcpPermissionHandler } = await import(
    '../dist/domains/cats/services/agents/providers/acp/agy/agy-acp-permission.js'
  );
  const root = await mkdtemp(join(tmpdir(), 'agy-editor-'));
  const workspace = join(root, 'workspace');
  const profileHome = join(root, 'profile');
  await Promise.all([mkdir(workspace), mkdir(profileHome)]);
  const expected = join(workspace, 'note.txt');
  const guard = createAgyAcpPermissionHandler({
    sessionId: 'qa-session',
    workspace,
    profileHome,
    autoApprove: true,
    readOnly: false,
    mcpServers: [],
    workspaceFileTools: ['write_to_file'],
    isActive: () => true,
  });
  async function decision(target, title = 'write_to_file', sessionId = 'qa-session') {
    let response;
    await guard(
      {
        params: {
          sessionId,
          toolCall: { title, kind: 'edit', rawInput: { TargetFile: target } },
          options: [
            { optionId: 'yes', kind: 'allow_once' },
            { optionId: 'no', kind: 'reject_once' },
          ],
        },
      },
      (value) => {
        response = value;
      },
    );
    return response;
  }
  assert.deepEqual(await decision(expected), { optionId: 'yes' });
  assert.deepEqual(await decision(join(root, 'outside.txt')), { optionId: 'no' });
  assert.deepEqual(await decision(expected, 'replace_file_content'), { optionId: 'no' });
  assert.deepEqual(await decision(expected, 'write_to_file', 'other-session'), { optionId: 'no' });
});
