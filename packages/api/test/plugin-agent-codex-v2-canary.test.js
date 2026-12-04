import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCodexV2CanaryTransport } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-codex-v2-canary.js';

const pluginId = 'local.agent-codex-app-server-candidate';
const digest = 'sha512-MPiGzrhRhJGO0rEWm8OXz1eBdRcGeJTAfBtlr7r1ZQfjHMx8z+ZbXbDJ++OUOQI/qb9LUardng9ovsZOP1DoQw==';
const instance = { pluginId, packageDigest: digest };
const packageRecord = { pluginId, packageDigest: digest, provenance: { kind: 'local-archive' } };
const declaration = { protocolVersion: 2, id: 'codex-app-server' };
const loader = async () => assert.fail('unapproved launch reached the module');

test('only the pinned Windows Codex V2 archive may register the canary', async () => {
  const resolve = createCodexV2CanaryTransport();
  for (const [candidate, adapter] of [
    [{ instance: { ...instance, pluginId: 'local.unrelated' }, packageRecord }, declaration],
    [{ instance: { ...instance, packageDigest: 'different' }, packageRecord }, declaration],
    [{ instance, packageRecord: { ...packageRecord, packageDigest: 'different' } }, declaration],
    [{ instance, packageRecord: { ...packageRecord, provenance: { kind: 'local-directory' } } }, declaration],
    [
      { instance, packageRecord },
      { ...declaration, id: 'another-adapter' },
    ],
    [
      { instance, packageRecord },
      { ...declaration, protocolVersion: 1 },
    ],
  ]) {
    assert.equal(resolve(candidate, adapter, loader), undefined);
  }
  const selected = resolve({ instance, packageRecord }, declaration, loader);
  if (process.platform !== 'win32') {
    assert.equal(selected, undefined);
    return;
  }
  assert.equal(typeof selected, 'function');
  assert.equal(selected.sessionLifetime, 'turn');
  assert.equal(selected.windowsProviderHosts, true);
  assert.equal(selected.usesSessionInstructions, true);
  await assert.rejects(
    selected('openSession', { sessionId: 'not-an-admitted-invocation' }, new AbortController().signal),
    /Codex V2 canary/,
  );
});

test('the canary rejects stale invocation, missing explicit role, and pre-authorized image use before Worker dispatch', async () => {
  if (process.platform !== 'win32') return;
  const resolve = createCodexV2CanaryTransport();
  const selected = resolve({ instance, packageRecord }, declaration, loader);
  const signal = new AbortController().signal;
  const cwd = process.cwd();
  const accountRef = 'fixture-account';
  const accountRevision = 'fixture-account-revision';
  const context = {
    action: 'openSession',
    invocationId: 'fixture-invocation',
    cwd,
    executionAccount: { accountRef, accountRevision, authType: 'api_key' },
    nativeLaunch: {
      catId: 'unknown-canary-role',
      descriptor: { accountRef, accountRevision, authMode: 'api_key' },
      durableSessionId: 'fixture-session',
      projectRoot: cwd,
      workingDirectory: cwd,
      credentialVersion: 'fixture-credential',
    },
  };
  const open = { sessionId: context.invocationId };
  await assert.rejects(
    selected('openSession', { ...open, sessionId: 'stale-invocation' }, signal, context),
    /invocation mismatch/,
  );
  await assert.rejects(selected('openSession', open, signal, context), /saved role is not an active canary/);
  await assert.rejects(
    selected('openSession', open, signal, { ...context, cwd: 'elsewhere' }),
    /frozen execution coordinates/,
  );
  assert.deepEqual(await selected('input', { ...open, images: ['not-admitted.png'] }, signal), {
    status: 'rejected',
    reason: 'invalid_input',
  });
});
