import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const { buildServedModelMismatchEvent } = await import(
  '../dist/domains/cats/services/agents/session-contract/served-model.js'
);
const { getCodexServedModelObservation } = await import('../dist/config/codex-cli.js');

const provenance = { provider: 'codex', carrier: 'exec', eventType: 'response.created' };
describe('F319 served-model warnings', () => {
  test('returns undefined when served model matches the request (case-insensitive)', () => {
    assert.equal(
      buildServedModelMismatchEvent({
        ...provenance,
        catId: 'codex-astra',
        requestedModel: 'GPT-6-Astra',
        servedModel: 'gpt-6-astra',
        servedResponseId: 'resp_1',
        occurredAt: 1,
      }),
      undefined,
    );
  });

  test('builds a model_reroute warning semantic event on mismatch', () => {
    const event = buildServedModelMismatchEvent({
      ...provenance,
      catId: 'codex-astra',
      requestedModel: 'gpt-6-astra',
      servedModel: 'gpt-5.6-luna',
      servedResponseId: 'resp_0d46',
      occurredAt: 1789974349000,
      invocationId: 'inv-1',
    });
    assert.ok(event);
    assert.equal(event.kind, 'warning');
    assert.equal(event.category, 'model_reroute');
    assert.equal(event.severity, 'warning');
    assert.equal(event.invocationId, 'inv-1');
    assert.match(event.message, /gpt-6-astra/);
    assert.match(event.message, /gpt-5\.6-luna/);
    assert.match(event.message, /resp_0d46/);
    assert.equal(event.provenance?.provider, 'codex');
    assert.equal(event.provenance?.nativeType, 'response.created');
  });
});

describe('F319 observation switch', () => {
  test('defaults on, honours off, ignores junk', () => {
    assert.equal(getCodexServedModelObservation({}), 'on');
    assert.equal(getCodexServedModelObservation({ CAT_CAFE_CODEX_SERVED_MODEL_OBSERVATION: 'off' }), 'off');
    assert.equal(getCodexServedModelObservation({ CAT_CAFE_CODEX_SERVED_MODEL_OBSERVATION: ' on ' }), 'on');
    assert.equal(getCodexServedModelObservation({ CAT_CAFE_CODEX_SERVED_MODEL_OBSERVATION: 'maybe' }), 'on');
  });
});
