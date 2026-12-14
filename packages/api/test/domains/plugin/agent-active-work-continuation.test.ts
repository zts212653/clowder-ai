import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PreparedProviderRequestV1 } from '../../../src/domains/cats/services/types.js';
import { createActiveWorkContinuationRecorder } from '../../../src/domains/plugin/declared/agent-adapter/agent-continuation-recorder.js';

const initial: PreparedProviderRequestV1 = {
  v: 1,
  message: { body: 'Original user content' },
  nativeInstructions: [{ body: 'Original role instructions' }],
  runtime: { provider: 'openai', carrier: 'app_server', protocol: 'json_rpc' },
  tools: { finalSurface: 'declared_only', declaredServerNames: ['authorized-server'] },
  providerNativeVisibility: 'unknown',
};
const receipt = { runtimeSessionId: 'native-thread', eventId: 'root-compaction' };

test('active work records only exact settled source IDs and the same tool/runtime shape before disclosing a steer', async () => {
  const promptMessageIds: string[] = [];
  const pending = Promise.withResolvers<void>();
  const recorded = Promise.withResolvers<PreparedProviderRequestV1>();
  const recorder = createActiveWorkContinuationRecorder({
    anchor: { threadId: 'host-thread', invocationId: 'invocation', promptMessageIds },
    nativeSessionId: receipt.runtimeSessionId,
    async assertCurrent() {},
    async record(request) {
      if (request.boundaryReason) {
        recorded.resolve(request);
        await pending.promise;
      } else {
        assert.equal(request, initial);
        promptMessageIds.push('settled-message', 'settled-message');
      }
      return { requestGenerationId: 'generation', generationOrdinal: 1, sessionId: 'host-session' };
    },
  });
  const active = new AbortController();
  assert.equal(await recorder.prepare(receipt, active.signal), undefined);
  await recorder.recordInitial(initial);
  assert.equal(await recorder.prepare({ ...receipt, runtimeSessionId: 'wrong' }, active.signal), undefined);
  let disclosed = false;
  const prepared = recorder.prepare(receipt, active.signal).then((result) => {
    disclosed = true;
    return result;
  });
  const request = await recorded.promise;
  assert.equal(disclosed, false);
  assert.equal(request.boundaryReason, 'provider_continuation');
  assert.equal(request.runtime, initial.runtime);
  assert.equal(request.tools, initial.tools);
  assert.deepEqual(request.nativeInstructions[0].sourceRefs, [
    { owner: 'message', ref: 'host-thread:settled-message' },
  ]);
  assert.ok(request.nativeInstructions[0].body.includes('"promptMessageIds":["settled-message"]'));
  assert.ok(!JSON.stringify(request).includes('Original'));
  assert.equal(await recorder.prepare(receipt, active.signal), undefined);
  pending.resolve();
  assert.ok('body' in request.message);
  assert.deepEqual(await prepared, {
    message: request.message.body,
    applicationContext: request.nativeInstructions[0].body,
  });
  assert.equal(await recorder.prepare(receipt, active.signal), undefined);
});

test('a revoked invocation may finish its record without disclosing a continuation', async () => {
  const pending = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const recorder = createActiveWorkContinuationRecorder({
    anchor: { threadId: 'host-thread', invocationId: 'invocation', promptMessageIds: ['source'] },
    nativeSessionId: receipt.runtimeSessionId,
    async assertCurrent() {},
    async record(request) {
      if (request.boundaryReason) {
        started.resolve();
        await pending.promise;
      }
      return { requestGenerationId: 'generation', generationOrdinal: 1, sessionId: 'host-session' };
    },
  });
  await recorder.recordInitial(initial);
  const invocation = new AbortController();
  const prepared = recorder.prepare(receipt, invocation.signal);
  await started.promise;
  invocation.abort();
  pending.resolve();
  await assert.rejects(prepared, { name: 'AbortError' });
});
