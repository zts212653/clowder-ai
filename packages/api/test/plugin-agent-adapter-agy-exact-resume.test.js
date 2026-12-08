import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RegisteredSessionAgentService } from '../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { HostProviderLaunchRejected } from '../dist/domains/cats/services/agents/session-contract/types.js';
import { bundledAgentRegistry } from './helpers/bundled-agent-registry.js';

const agy = { pluginId: 'official.agent-agy', contributionId: 'agy' };
const dsh = { pluginId: 'official.agent-dsh', contributionId: 'dsh' };

function fixture(ref, originalAvailable = false, grant = () => ({}), localArchive = false) {
  const signal = new AbortController().signal;
  const attempts = [];
  const registry = bundledAgentRegistry({
    ref,
    pluginInstanceId: 'fixture-instance',
    lifetime: signal,
    grant,
    localArchive,
    async invoke(_instance, action, input) {
      if (ref === dsh && action === 'describe') {
        return {
          title: 'DeepSeek Harness',
          input: { readReceipt: true, completionReceipt: true, inspect: true },
        };
      }
      assert.equal(action, 'openSession');
      attempts.push(input.resume);
      if (input.resume && !originalAvailable)
        return { ok: false, code: 'resume_unavailable', reason: 'Legacy state is unavailable' };
      return { ok: true, binding: { state: 'bound', nativeSessionId: input.resume?.nativeSessionId ?? 'fresh' } };
    },
  });
  const provider = registry.resolve(ref, { catId: 'fixture-only' });
  if (!provider) return { provider, signal, attempts };
  const service = new RegisteredSessionAgentService({ catId: 'fixture-only', ref, registry }).forInvocation();
  return { provider, service, signal, attempts };
}

test('the pinned invocation service retains the approved adapter resume policies', () => {
  const agyService = fixture(agy).service;
  const dshService = fixture(dsh).service;
  assert.equal(agyService.requiresExactSavedResume({}), true);
  assert.equal(dshService.requiresExactSavedResume({}), false);
  assert.equal(dshService.requiresExactSavedResume({ registeredAcpLaunch: {} }), true);
});

const oldNative = '27eec921-7770-4dee-8b5b-ac418a8379f0';
const savedResume = { nativeSessionId: oldNative, onUnavailable: 'start_new' };
const request = { sessionId: 'host-fixture', cwd: process.cwd(), instructions: 'fixture role', resume: savedResume };

test('official AGY retains the saved native ID when legacy state cannot be admitted', async () => {
  const { provider, signal, attempts } = fixture(agy);
  const result = await provider.openSession(request, signal);
  assert.deepEqual(attempts, [{ nativeSessionId: oldNative, onUnavailable: 'fail' }]);
  assert.deepEqual(result, { ok: false, code: 'resume_unavailable', reason: 'Legacy state is unavailable' });
});

test('official AGY accepts the original ID and keeps the fresh-session path available', async () => {
  const { provider, signal, attempts } = fixture(agy, true);
  const result = await provider.openSession(request, signal);
  assert.equal(result.binding.nativeSessionId, oldNative);
  assert.deepEqual(attempts, [{ nativeSessionId: oldNative, onUnavailable: 'fail' }]);
  const fresh = await provider.openSession({ ...request, sessionId: 'fresh-host', resume: undefined }, signal);
  assert.equal(fresh.binding.nativeSessionId, 'fresh');
  assert.equal(attempts.at(-1), undefined);
});

test('an AGY local archive cannot register the reserved official provider', () => {
  const { provider, attempts } = fixture(agy, false, undefined, true);
  assert.equal(provider, undefined);
  assert.deepEqual(attempts, []);
});

test('DSH keeps exact resume restricted to its saved ACP configuration', async () => {
  const { provider, signal, attempts } = fixture(dsh);
  await provider.openSession(request, signal);
  assert.deepEqual(attempts, [savedResume, undefined]);
  attempts.length = 0;
  const result = await provider.openSession({ ...request, hostOptions: { registeredAcpLaunch: {} } }, signal);
  assert.deepEqual(attempts, [{ nativeSessionId: oldNative, onUnavailable: 'fail' }]);
  assert.equal(result.code, 'resume_unavailable');
});

test('the paired AGY archive never receives an open request without its native grant', async () => {
  const { provider, signal, attempts } = fixture(agy, false, () => undefined);
  await assert.rejects(provider.openSession(request, signal), HostProviderLaunchRejected);
  assert.deepEqual(attempts, []);
});

test('the paired AGY archive receives its original native identity with a granted port', async () => {
  const { provider, signal, attempts } = fixture(agy, true);
  const opened = await provider.openSession(request, signal);
  assert.equal(opened.binding.nativeSessionId, oldNative);
  assert.deepEqual(attempts, [{ nativeSessionId: oldNative, onUnavailable: 'fail' }]);
});
