import assert from 'node:assert/strict';
import test from 'node:test';
import { createAcpPermissionHandler } from '../../dist/domains/cats/services/agents/providers/acp/permissions/acp-permission-interaction.js';
import { respondToAcpPermission } from '../../dist/domains/cats/services/agents/providers/acp/permissions/acp-permission-response.js';

const allowOnce = { kind: 'allow_once', optionId: 'allow-once', name: '批准本次' };
const allowAlways = { kind: 'allow_always', optionId: 'always', name: '始终允许' };
const rejectOnce = { kind: 'reject_once', optionId: 'reject', name: '拒绝本次' };
const rejectAlways = { kind: 'reject_always', optionId: 'always-reject', name: '始终拒绝' };
const sessionId = 'native-current';
const signal = new AbortController().signal;
const owner = { userId: 'owner', catId: 'role', threadId: 'thread', invocationId: 'turn' };

async function decision(params, policy = {}) {
  let outcome;
  await respondToAcpPermission({
    request: { jsonrpc: '2.0', method: 'session/request_permission', id: 'permission-fixture', params },
    handler: createAcpPermissionHandler({ mode: 'auto', sessionId, isActive: () => true, ...policy }),
    signal,
    write(response) {
      outcome = response.result?.outcome ?? response.error;
    },
  });
  return outcome;
}

test('current ACP wire requires a matching native session before approving', async () => {
  const options = [allowOnce];
  assert.equal((await decision({ options })).code, -32603);
  assert.deepEqual(await decision({ sessionId: 'another', options }), { outcome: 'cancelled' });
  assert.deepEqual(await decision({ sessionId, options }), { outcome: 'selected', optionId: allowOnce.optionId });
});

test('current ACP wire rejects read-only policy or missing mandatory confirmation', async () => {
  const request = { sessionId, options: [allowOnce] };
  assert.equal((await decision(request, { mode: 'ask_user' })).code, -32603);
  assert.deepEqual(await decision(request, { defaultDecision: 'reject' }), { outcome: 'cancelled' });
});

test('current ACP submits ask-user to the Host and applies the exact offered decision', async () => {
  const options = [allowOnce, allowAlways, rejectOnce, rejectAlways];
  const choices = [...options.map(({ name }, i) => ['option-' + i, name]), ['cancel', '取消']];
  for (const [i, option] of options.entries()) {
    const outcome = await decision(
      { sessionId, options },
      {
        mode: 'ask_user',
        owner,
        port: {
          async request(input, request) {
            assert.deepEqual(input.owner, owner);
            assert.equal(request.signal, signal);
            assert.deepEqual(
              input.decisions.map(({ id, label }) => [id, label]),
              choices,
            );
            return { kind: 'decision', decisionId: 'option-' + i };
          },
        },
      },
    );
    assert.deepEqual(outcome, { outcome: 'selected', optionId: option.optionId });
  }
});

test('an ACP guard granting once cannot be broadened by human approval', async () => {
  const options = [allowOnce, allowAlways, rejectOnce];
  const guard = (_request, respond) => respond({ optionId: allowOnce.optionId });
  assert.deepEqual(await decision({ sessionId, options }, { guard }), {
    outcome: 'selected',
    optionId: allowOnce.optionId,
  });
  assert.deepEqual(
    await decision(
      { sessionId, options },
      {
        mode: 'ask_user',
        owner,
        guard,
        port: {
          async request(input) {
            assert.deepEqual(
              input.decisions.map(({ id }) => id),
              ['option-0', 'option-2', 'cancel'],
            );
            return { kind: 'decision', decisionId: 'option-1' };
          },
        },
      },
    ),
    { outcome: 'cancelled' },
  );
});

test('an ACP persistent-only offer requires the exact explicit decision when human approval is configured', async () => {
  const outcomes = [
    ['option-0', { outcome: 'selected', optionId: allowAlways.optionId }],
    ['always', { outcome: 'cancelled' }],
    ['cancel', { outcome: 'cancelled' }],
  ];
  for (const [decisionId, expected] of outcomes) {
    const outcome = await decision(
      { sessionId, options: [allowAlways] },
      {
        mode: 'ask_user',
        owner,
        port: {
          async request(input) {
            assert.deepEqual(
              input.decisions.map(({ id }) => id),
              ['option-0', 'cancel'],
            );
            return { kind: 'decision', decisionId };
          },
        },
      },
    );
    assert.deepEqual(outcome, expected);
  }
});
