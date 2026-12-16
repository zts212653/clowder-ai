import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentAdapterV2EventSchema } from '../dist/index.js';

const NATIVE = 'native-session-1';
const done = (runtimeModel) => ({
  type: 'done',
  outcome: 'completed',
  nativeTurnEvidence: { nativeSessionId: NATIVE, runtimeModel },
});

test('runtime model evidence accepts a native identifier and rejects extra fields', () => {
  assert.equal(agentAdapterV2EventSchema.safeParse(done('dsh-runtime-model')).success, true);
  assert.equal(agentAdapterV2EventSchema.safeParse(done('x'.repeat(512))).success, true);
  assert.equal(
    agentAdapterV2EventSchema.safeParse({
      ...done('dsh-runtime-model'),
      nativeTurnEvidence: { nativeSessionId: NATIVE, runtimeModel: 'dsh-runtime-model', extra: true },
    }).success,
    false,
  );
});

test('runtime model evidence rejects blanks, control characters, placeholders, wrong types, and overlong values', () => {
  for (const invalid of [
    '',
    '   ',
    'a\u0000b',
    'a\u007fb',
    'a\u0085b',
    'a\u009fb',
    'a b',
    'unknown',
    'UNKNOWN',
    42,
    'x'.repeat(513),
  ]) {
    assert.equal(agentAdapterV2EventSchema.safeParse(done(invalid)).success, false, String(invalid));
  }
});

test('failure and servedModel evidence variants remain compatible', () => {
  const base = { type: 'done', outcome: 'completed' };
  assert.equal(
    agentAdapterV2EventSchema.safeParse({
      ...base,
      nativeTurnEvidence: { nativeSessionId: NATIVE, failure: { reasonCode: 'model_not_found' } },
    }).success,
    true,
  );
  assert.equal(
    agentAdapterV2EventSchema.safeParse({
      ...base,
      nativeTurnEvidence: {
        nativeSessionId: NATIVE,
        servedModel: {
          provider: 'acp',
          carrier: 'exec',
          eventType: 'response.completed',
          servedModel: 'upstream-model',
          servedResponseId: 'response-1',
          servedModelSource: 'sse_response_object',
        },
      },
    }).success,
    true,
  );
});
