import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const {
  buildCodexServedModelMismatchEvent,
  mergeRustLogDirective,
  CODEX_SERVED_MODEL_RUST_LOG_DIRECTIVE,
  CODEX_SERVED_MODEL_WS_RUST_LOG_DIRECTIVE,
  CODEX_SERVED_MODEL_RUST_LOG_DIRECTIVES,
  CODEX_SERVED_MODEL_RUST_LOG_DEFAULT,
} = await import('../dist/domains/cats/services/agents/providers/codex-served-model.js');
const { getCodexServedModelObservation } = await import('../dist/config/codex-cli.js');

describe('F319 buildCodexServedModelMismatchEvent', () => {
  test('returns undefined when served model matches the request (case-insensitive)', () => {
    assert.equal(
      buildCodexServedModelMismatchEvent({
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
    const event = buildCodexServedModelMismatchEvent({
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

describe('F319 observation switch + RUST_LOG', () => {
  test('defaults on, honours off, ignores junk', () => {
    assert.equal(getCodexServedModelObservation({}), 'on');
    assert.equal(getCodexServedModelObservation({ CAT_CAFE_CODEX_SERVED_MODEL_OBSERVATION: 'off' }), 'off');
    assert.equal(getCodexServedModelObservation({ CAT_CAFE_CODEX_SERVED_MODEL_OBSERVATION: ' on ' }), 'on');
    assert.equal(getCodexServedModelObservation({ CAT_CAFE_CODEX_SERVED_MODEL_OBSERVATION: 'maybe' }), 'on');
  });

  test('merges the trace directive without clobbering an operator RUST_LOG', () => {
    // No operator RUST_LOG: keep codex exec's own default (`error,…`) so other
    // crates' error logs are not silenced, then add the trace directive.
    assert.equal(mergeRustLogDirective(undefined), CODEX_SERVED_MODEL_RUST_LOG_DEFAULT);
    assert.equal(mergeRustLogDirective(''), CODEX_SERVED_MODEL_RUST_LOG_DEFAULT);
    assert.match(CODEX_SERVED_MODEL_RUST_LOG_DEFAULT, /^error,/);
    for (const directive of CODEX_SERVED_MODEL_RUST_LOG_DIRECTIVES) {
      assert.ok(CODEX_SERVED_MODEL_RUST_LOG_DEFAULT.includes(directive), `default must carry ${directive}`);
    }
    // Phase B.2: both transports are traced — SSE events on HTTPS, tungstenite frames on the builtin websocket.
    const both = CODEX_SERVED_MODEL_RUST_LOG_DIRECTIVES.join(',');
    assert.equal(mergeRustLogDirective('codex_core=info'), `codex_core=info,${both}`);
    assert.equal(mergeRustLogDirective(`codex_core=info,${both}`), `codex_core=info,${both}`);
    assert.equal(
      mergeRustLogDirective(`codex_core=info,${CODEX_SERVED_MODEL_RUST_LOG_DIRECTIVE}`),
      `codex_core=info,${CODEX_SERVED_MODEL_RUST_LOG_DIRECTIVE},${CODEX_SERVED_MODEL_WS_RUST_LOG_DIRECTIVE}`,
    );
  });
});
