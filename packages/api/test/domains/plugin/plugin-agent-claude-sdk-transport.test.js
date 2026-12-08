import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createClaudeSdkTransport } from '../../../dist/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-sdk-transport.js';

import { officialAgentArchiveFixture } from '../../helpers/official-agent-archive-fixture.js';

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
