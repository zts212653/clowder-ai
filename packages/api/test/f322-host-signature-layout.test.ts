import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  accumulateMessageOutputText,
  createMessageOutputState,
  materializeMessageOutput,
} from '../src/domains/cats/services/agents/message-output-accumulator.js';
import { finalizedSignature } from './helpers/f322-output-fixture.mjs';

const owner = { threadId: 'thread', catId: 'codex61-sol', turnInvocationId: 'child' };
const signature = '\n\n[小太阳·砚砚/gpt-6.1-sol🐾]';
const hostOutput = {
  v: 1,
  kind: 'cat_signature',
  producer: 'codex_stream_finalizer',
  role: 'answer_suffix',
  basis: 'runtime_canonical',
};
const native = {
  provider: 'codex',
  runtimeSessionId: 'native',
  turnId: 'turn',
  nativeId: 'answer',
  channel: 'final',
  complete: true,
  textMode: 'replace',
};
function completeAnswer() {
  return accumulateMessageOutputText(createMessageOutputState(owner), { content: '回答。', outputMessage: native });
}

test('the terminal typed host suffix covers only its own bytes and never expands native ranges', () => {
  const state = accumulateMessageOutputText(completeAnswer(), { content: signature, hostOutput });
  const result = materializeMessageOutput(state);
  assert.equal(result.content, `回答。${signature}`);
  assert.equal(result.layout.status, 'available');
  if (result.layout.status !== 'available') return;
  assert.equal(result.layout.runs[0].end, 3);
  assert.deepEqual(result.layout.hostTail, {
    kind: hostOutput.kind,
    producer: hostOutput.producer,
    basis: hostOutput.basis,
    start: 3,
    end: result.content.length,
    gluePrefixLength: 2,
  });
});

for (const [name, input] of [
  ['bare identical bytes', { content: signature }],
  ['unknown producer', { content: signature, hostOutput: { ...hostOutput, producer: 'provider' } }],
  ['replace tail', { content: signature, textMode: 'replace', hostOutput }],
  ['missing producer prefix', { content: signature.slice(2), hostOutput }],
] as const)
  test(`${name} keeps full text and cannot enable classification`, () => {
    const result = materializeMessageOutput(accumulateMessageOutputText(completeAnswer(), input));
    assert.equal(result.layout.status, 'unavailable');
    assert.ok(result.content.includes(signature.slice(2)));
  });

test('a host tail never supplies a missing complete native final', () => {
  const result = materializeMessageOutput(
    accumulateMessageOutputText(createMessageOutputState(owner), { content: signature, hostOutput }),
  );
  assert.equal(result.layout.status, 'unavailable');
  assert.equal(result.content, signature);
});

test('duplicate host and late native text fail closed and preserve the contradictory body', () => {
  const first = accumulateMessageOutputText(completeAnswer(), { content: signature, hostOutput });
  for (const input of [
    { content: signature, hostOutput },
    { content: 'late', outputMessage: { ...native, nativeId: 'later' } },
  ]) {
    const result = materializeMessageOutput(accumulateMessageOutputText(first, input));
    assert.equal(result.layout.status, 'unavailable');
    assert.ok(result.content.includes(signature.slice(2)));
  }
});

test('provider-observed fallback keeps its basis in the persisted host tail', () => {
  const message = finalizedSignature({ text: '[Old/gpt-6.1-sol🐾]', basis: 'provider_observed_fallback' });
  const result = materializeMessageOutput(accumulateMessageOutputText(completeAnswer(), message));
  assert.equal(result.layout.status, 'available');
  if (result.layout.status === 'available') assert.equal(result.layout.hostTail?.basis, 'provider_observed_fallback');
});

test('native quoted/fenced/teammate signature text remains in its original output range', () => {
  for (const content of ['引用：[伙伴/gpt-6.1-sol🐾]。', '```\n[伙伴/gpt-6.1-sol🐾]\n```', '[伙伴/gpt-6.1-sol🐾]']) {
    const state = accumulateMessageOutputText(createMessageOutputState(owner), { content, outputMessage: native });
    const result = materializeMessageOutput(accumulateMessageOutputText(state, { content: signature, hostOutput }));
    assert.equal(result.layout.status, 'available');
    if (result.layout.status !== 'available') continue;
    assert.equal(result.layout.runs[0].end, content.length);
    assert.equal(result.content.slice(0, content.length), content);
    assert.equal(result.layout.hostTail?.start, content.length);
  }
});
