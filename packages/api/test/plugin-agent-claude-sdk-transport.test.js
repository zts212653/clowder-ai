import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createClaudeSdkTransport } from '../dist/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-sdk-transport.js';

import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';

const { admission, declaration } = officialAgentArchiveFixture('official.agent-claude-code', 'claude-sdk');
const { instance, packageRecord } = admission;
const resolve = createClaudeSdkTransport();

test('Claude SDK admits only the verified official archive and its declared contribution', () => {
  const invoke = async () => assert.fail('unapproved request reached the module');
  for (const [untrusted, adapter] of [
    [{ instance, packageRecord: { ...packageRecord, packageDigest: 'other' } }, declaration],
    [{ instance: { ...instance, packageDigest: 'other' }, packageRecord }, declaration],
    [
      {
        instance: { ...instance, packageDigest: 'other' },
        packageRecord: { ...packageRecord, packageDigest: 'other' },
      },
      declaration,
    ],
    [{ instance, packageRecord: { ...packageRecord, provenance: { kind: 'local-directory' } } }, declaration],
    [
      {
        instance,
        packageRecord: {
          ...packageRecord,
          provenance: { kind: 'local-archive', packageName: '@clowder-ai/agent-claude-code' },
        },
      },
      declaration,
    ],
    [admission, { ...declaration, id: 'other-adapter' }],
  ]) {
    assert.equal(resolve(untrusted, adapter, invoke), undefined);
  }
  const transport = resolve(admission, declaration, invoke);
  assert.ok(transport);
  assert.equal(transport.sessionLifetime, 'turn');
  assert.equal(transport.windowsProviderHosts, true);
  assert.equal(transport.usesSessionInstructions, true);
});

test('Claude SDK V2 opens the frozen role without a process, then requires its scoped process authority', async () => {
  const calls = [];
  const transport = resolve(admission, declaration, async (action, params, signal, nativeRuntime) => {
    calls.push({ action, params, signal, nativeRuntime });
    return { ok: true, binding: { state: 'pending_first_input' } };
  });
  const signal = new AbortController().signal;
  const cwd = process.cwd();
  const invocationId = 'fixture-invocation';
  const model = 'claude-sonnet-4-5';
  const context = {
    action: 'openSession',
    invocationId,
    cwd,
    executionAccount: { accountRef: 'fixture', accountRevision: 'fixture-revision', authType: 'api_key' },
    nativeLaunch: {
      catId: 'fixture-role',
      durableSessionId: 'fixture-host-session',
      projectRoot: cwd,
      workingDirectory: cwd,
      executionPreferences: { clientId: 'anthropic', model, effort: 'medium' },
      reasoningEffortOverride: 'high',
    },
  };
  const open = { sessionId: invocationId, cwd, instructions: 'Fixture role', model, effort: 'medium' };
  await assert.rejects(transport('openSession', { ...open, model: 'other' }, signal, context), /frozen role/);
  await transport('openSession', open, signal, context);
  assert.deepEqual(calls, [
    { action: 'openSession', params: { ...open, effort: 'high' }, signal, nativeRuntime: undefined },
  ]);
  const turn = { sessionId: invocationId, invocationId, prompt: 'hello' };
  const start = { ...context, action: 'startTurn' };
  await assert.rejects(
    transport('startTurn', { ...turn, nativeToolMode: 'native-read' }, signal, start),
    /outside its invocation/,
  );
  await assert.rejects(
    transport('startTurn', turn, signal, {
      ...start,
      executionAccount: { ...start.executionAccount, accountRevision: 'another-revision' },
    }),
    /authorized session/,
  );
  await assert.rejects(transport('startTurn', turn, signal, start), /Invocation process authority is unavailable/);
  assert.equal(calls.length, 1);
});

test('Claude catalog projects only model settings to the single scoped native process grant', async (t) => {
  const signal = new AbortController().signal;
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'claude-v2-catalog-test-')));
  const user = join(cwd, 'private-user');
  const project = join(cwd, '.claude');
  await Promise.all([mkdir(user), mkdir(project)]);
  const previous = new Map(
    ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_MODEL', 'CLAUDE_CODE_EFFORT_LEVEL'].map((key) => [key, process.env[key]]),
  );
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(cwd, { recursive: true, force: true });
  });
  process.env.CLAUDE_CONFIG_DIR = user;
  process.env.ANTHROPIC_MODEL = 'opus[1m]';
  process.env.CLAUDE_CODE_EFFORT_LEVEL = 'auto';
  await Promise.all([
    writeFile(
      join(user, 'settings.json'),
      JSON.stringify({
        model: 'opus',
        env: { ANTHROPIC_API_KEY: 'never-forward-secret', CLAUDE_CODE_EFFORT_LEVEL: 'high' },
        modelSettings: { 'claude-opus-4-6': { effortLevel: 'max', unknown: 'never-forward-setting' } },
        hooks: { arbitrary: 'never-forward-hook' },
      }),
    ),
    writeFile(join(project, 'settings.json'), '{ invalid fixture }'),
    writeFile(join(project, 'settings.local.json'), JSON.stringify({ effortLevel: 'xhigh' })),
  ]);
  let calls = 0;
  const transport = resolve(admission, declaration, async (action, params, _signal, native) => {
    calls += 1;
    assert.equal(action, 'catalog');
    assert.equal(params.cwd, cwd);
    assert.match(params.requestId, /^[a-f0-9-]{36}$/);
    assert.equal(params.requestedModel, 'sonnet[1m]');
    assert.deepEqual(params.environmentDefaults, { model: 'opus[1m]', effort: 'auto' });
    assert.deepEqual(params.settings, [
      { effortLevel: 'xhigh' },
      {},
      {
        model: 'opus',
        env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' },
        modelSettings: { 'claude-opus-4-6': { effortLevel: 'max' } },
      },
    ]);
    assert.ok(!JSON.stringify(params).includes('never-forward'));
    const exact = [
      '--output-format',
      'stream-json',
      '--verbose',
      '--input-format',
      'stream-json',
      '--tools',
      '',
      '--setting-sources=',
      '--strict-mcp-config',
      '--permission-mode',
      'plan',
      '--no-session-persistence',
    ];
    await assert.rejects(native.openProcess({ hostSessionId: 'another-request', args: exact }, signal), /catalog argv/);
    await assert.rejects(
      native.openProcess({ hostSessionId: params.requestId, args: [...exact, '--resume', 'native-id'] }, signal),
      /catalog argv/,
    );
    return { status: 'unavailable', models: [] };
  });
  await assert.rejects(transport('catalog', {}, signal), /authorized scope/);
  assert.deepEqual(
    await transport('catalog', { model: 'sonnet[1m]' }, signal, {
      action: 'catalog',
      cwd,
      command: 'no-cli-should-be-started',
    }),
    { status: 'unavailable', models: [] },
  );
  assert.equal(calls, 1);
});

for (const longWorkspace of [false, true]) {
  test(`Claude SDK V2 preflights exact native history for a ${longWorkspace ? 'long' : 'short'} Windows workspace`, async () => {
    if (process.platform !== 'win32') return;
    const scratch = await mkdtemp(join(tmpdir(), 'claude-v2-resume-'));
    const priorData = process.env.CAT_CAFE_DATA_DIR;
    try {
      const data = join(scratch, 'data');
      const workspace = join(scratch, longWorkspace ? `路径-${'d'.repeat(175)}` : 'workspace');
      await mkdir(data);
      await mkdir(workspace);
      process.env.CAT_CAFE_DATA_DIR = data;
      const cwd = await realpath(workspace);
      assert.equal(cwd.length > 200, longWorkspace);
      const catId = 'fixture-cat';
      const durableSessionId = 'fixture-thread';
      const accountRevision = 'fixture-account-revision';
      const model = 'claude-sonnet-4-5';
      const invocationId = 'fixture-invocation';
      const nativeSessionId = '71d6acc3-c556-489e-8986-72a449080142';
      const context = {
        action: 'openSession',
        invocationId,
        cwd,
        requestedNativeSessionId: nativeSessionId,
        executionAccount: { accountRef: 'fixture', accountRevision, authType: 'api_key' },
        nativeLaunch: {
          catId,
          durableSessionId,
          projectRoot: cwd,
          workingDirectory: cwd,
          executionPreferences: { clientId: 'anthropic', model },
        },
      };
      const params = {
        sessionId: invocationId,
        cwd,
        instructions: 'Fixture role',
        model,
        resume: { nativeSessionId, onUnavailable: 'fail' },
      };
      const calls = [];
      const bound = { ok: true, binding: { state: 'bound', nativeSessionId } };
      const transport = resolve(admission, declaration, async (action, input, signal, grant) => {
        calls.push({ action, input, signal, grant });
        return bound;
      });
      const signal = new AbortController().signal;
      const unavailable = { ok: false, code: 'resume_unavailable', reason: 'Exact Claude Code session is unavailable' };
      assert.deepEqual(await transport('openSession', params, signal, context), unavailable);
      assert.deepEqual(calls, []);
      assert.deepEqual(await readdir(data), []);

      const stateKey = createHash('sha256')
        .update(JSON.stringify([catId, durableSessionId, accountRevision, cwd, cwd]))
        .digest('hex');
      const encoded = cwd.replace(/[^a-zA-Z0-9]/g, '-');
      const hash = cwd.split('').reduce((result, character) => (31 * result + character.charCodeAt(0)) | 0, 0);
      const projectKey = longWorkspace ? `${encoded.slice(0, 200)}-${Math.abs(hash).toString(36)}` : encoded;
      const project = join(data, 'claude-v2-canary', stateKey, 'projects', projectKey);
      await mkdir(project, { recursive: true });
      assert.deepEqual(await transport('openSession', params, signal, context), unavailable);
      assert.deepEqual(calls, []);
      assert.deepEqual(await readdir(project), []);
      const wrongId = '00275e34-b11c-4cec-986c-f41a48abd161';
      await mkdir(join(project, `${wrongId}.jsonl`));
      await assert.rejects(
        transport('openSession', { ...params, resume: { ...params.resume, nativeSessionId: wrongId } }, signal, {
          ...context,
          requestedNativeSessionId: wrongId,
        }),
        /private transcript is unsafe/,
      );
      assert.deepEqual(calls, []);
      await writeFile(join(project, `${nativeSessionId}.jsonl`), '{"fixture":true}\n');
      assert.deepEqual(await transport('openSession', params, signal, context), bound);
      assert.deepEqual(calls, [
        { action: 'openSession', input: { ...params, effort: undefined }, signal, grant: undefined },
      ]);
    } finally {
      if (priorData === undefined) delete process.env.CAT_CAFE_DATA_DIR;
      else process.env.CAT_CAFE_DATA_DIR = priorData;
      await rm(scratch, { recursive: true, force: true });
    }
  });
}
