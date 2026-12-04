import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClaudeV2CanaryTransport } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-claude-v2-canary.js';

const pluginId = 'local.agent-claude-code-sdk-candidate';
const digest = 'fixture-digest';
const instance = { pluginId, packageDigest: digest };
const packageRecord = { pluginId, packageDigest: digest, provenance: { kind: 'local-archive' } };
const declaration = { protocolVersion: 2, id: 'claude-sdk' };
const resolve = createClaudeV2CanaryTransport(digest);

test('Claude SDK V2 accepts only the pinned local Windows adapter', () => {
  const invoke = async () => assert.fail('unapproved request reached the module');
  for (const [admission, adapter] of [
    [{ instance, packageRecord: { ...packageRecord, packageDigest: 'other' } }, declaration],
    [{ instance: { ...instance, packageDigest: 'other' }, packageRecord }, declaration],
    [{ instance, packageRecord: { ...packageRecord, provenance: { kind: 'local-directory' } } }, declaration],
    [
      { instance, packageRecord },
      { ...declaration, id: 'other-adapter' },
    ],
  ]) {
    assert.equal(resolve(admission, adapter, invoke), undefined);
  }
  const transport = resolve({ instance, packageRecord }, declaration, invoke);
  if (process.platform !== 'win32') return assert.equal(transport, undefined);
  assert.equal(transport.sessionLifetime, 'turn');
  assert.equal(transport.windowsProviderHosts, true);
  assert.equal(transport.usesSessionInstructions, true);
});

test('Claude SDK V2 opens the frozen role without granting any process, then requires its invocation Job', async () => {
  if (process.platform !== 'win32') return;
  const calls = [];
  const transport = resolve({ instance, packageRecord }, declaration, async (action, params, signal, nativeRuntime) => {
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
    transport('startTurn', turn, signal, {
      ...start,
      executionAccount: { ...start.executionAccount, accountRevision: 'another-revision' },
    }),
    /authorized session/,
  );
  await assert.rejects(transport('startTurn', turn, signal, start), /invocation Job/);
  assert.equal(calls.length, 1);
});
