import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageQueryEncodingReplay } from '../../dist/domains/memory/message-query-encoding-replay.js';
import { createSearchEmbeddingCapability } from '../../dist/domains/memory/search-embedding-capability.js';

const model = { modelId: 'local', modelRev: '1', generationId: 'g0', dim: 2, queryInstruction: 'ask: ' };
const input = 'ask: example';

function provider(values = [0, 1]) {
  const buffer = new Float32Array(values);
  const calls = [];
  let current = true;
  const capability = createSearchEmbeddingCapability(
    {
      getModelInfo: () => model,
      isReady: () => true,
      load: async () => {},
      reprobeIfNeeded: async () => {},
      dispose() {},
      embed: async (texts) => {
        calls.push([...texts]);
        return texts.map(() => buffer);
      },
    },
    () => current,
  );
  return {
    capability,
    calls,
    buffer,
    retire: () => {
      current = false;
    },
  };
}

test('only the same prepared input and representation can reuse a privately copied vector once', async () => {
  const replay = new MessageQueryEncodingReplay();
  const p = provider();
  const first = replay.capture(p.capability, model);
  await first.embed([input]);
  p.buffer.set([1, 0]);
  const retry = replay.forRepeat(p.capability, model, () => true);
  assert.deepEqual([...(await retry.embed([input]))[0]], [0, 1]);
  assert.deepEqual([...(await retry.embed([input]))[0]], [1, 0]);
  assert.equal(p.calls.length, 2);
  assert.equal(replay.reused, true);

  for (const [texts, nextModel, stillBound] of [
    [['different'], model, true],
    [[input, input], model, true],
    [[input], { ...model, queryInstruction: 'new' }, true],
    [[input], { ...model, generationId: 'g1' }, true],
    [[input], { ...model, representationFingerprint: 'changed' }, true],
    [[input], model, false],
  ]) {
    const attempt = new MessageQueryEncodingReplay();
    const fresh = provider();
    await attempt.capture(fresh.capability, model).embed([input]);
    await attempt.forRepeat(fresh.capability, nextModel, () => stillBound).embed(texts);
    assert.equal(fresh.calls.length, 2);
    assert.equal(attempt.reused, false);
  }
});

test('cancelled, retired, ambiguous, and invalid encodings cannot supply a repeat', async () => {
  const replay = new MessageQueryEncodingReplay();
  const p = provider();
  const controller = new AbortController();
  const fact = new Error('caller cancelled');
  await replay.capture(p.capability, model).embed([input]);
  controller.abort(fact);
  const retry = replay.forRepeat(p.capability, model, () => true);
  await assert.rejects(retry.embed([input], controller.signal), (error) => error === fact);
  p.retire();
  await assert.rejects(retry.embed([input]), /projection is not ready/);
  assert.equal(replay.reused, false);

  for (const values of [[NaN, 1], [1], []]) {
    const attempt = new MessageQueryEncodingReplay();
    const q = provider(values);
    await attempt.capture(q.capability, model).embed([input]);
    await attempt.forRepeat(q.capability, model, () => true).embed([input]);
    assert.equal(q.calls.length, 2);
    assert.equal(attempt.reused, false);
  }
  const mixed = new MessageQueryEncodingReplay();
  const q = provider();
  const initial = mixed.capture(q.capability, model);
  await Promise.all([initial.embed([input]), initial.embed(['other'])]);
  await mixed.forRepeat(q.capability, model, () => true).embed([input]);
  assert.equal(q.calls.length, 3);
  assert.equal(mixed.reused, false);
});
