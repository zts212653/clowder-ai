import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RuntimeInteractionRequest } from '@cat-cafe/shared';
import { createAgentInteractionPort } from '../../../src/domains/plugin/declared/agent-adapter/agent-interaction-port.js';

test('neutral Agent interaction preserves Host owner, validates elicitation and rejects stale native scope', async () => {
  const owner = { userId: 'host-owner', threadId: 'host-thread', catId: 'member', invocationId: 'invocation' };
  const requests: RuntimeInteractionRequest[] = [];
  const invalidated = [];
  let current = true;
  const active = new AbortController();
  const port = createAgentInteractionPort({
    audit: owner,
    owner,
    nativeId: 'native-thread',
    providerId: 'provider',
    questionMethod: 'provider/question',
    questionTitle: 'Provider asks',
    elicitationMethod: 'provider/elicitation',
    signal: active.signal,
    isCurrent: () => current,
    interactionPort: {
      async request(request) {
        requests.push(request);
        return { kind: 'decision', decisionId: 'decline' };
      },
      async invalidateInvocation(invocationId, reason) {
        invalidated.push({ invocationId, reason });
      },
    },
  })!;
  const provider = {
    providerId: 'provider',
    method: 'provider/elicitation',
    requestId: 1,
    threadId: 'native-thread',
    turnId: 'native-turn',
  };
  const elicitation = {
    mode: 'url',
    url: 'https://fixture.invalid/example',
    elicitationId: 'elicitation',
    serverName: 'server',
    message: 'Confirm',
  };
  await assert.rejects(
    port.requestInteraction({ provider: { ...provider, threadId: 'foreign' }, elicitation }, active.signal),
  );
  await assert.rejects(
    port.requestInteraction({ provider, elicitation: { ...elicitation, url: 'file:///workspace' } }, active.signal),
  );
  assert.deepEqual(
    await port.requestInteraction({ provider, elicitation, owner: { ...owner, userId: 'foreign' } }, active.signal),
    { kind: 'decision', decisionId: 'decline' },
  );
  await assert.rejects(port.requestInteraction({ provider, elicitation }, active.signal));
  const request = requests[0];
  assert.equal(request.kind, 'elicitation');
  assert.deepEqual(request.provider, provider);
  assert.deepEqual(request.owner, owner);
  assert.equal(request.mode, 'url');
  if (request.mode === 'url') assert.equal(request.url, elicitation.url);
  current = false;
  await assert.rejects(
    port.requestInteraction({ provider: { ...provider, requestId: 2 }, elicitation }, active.signal),
  );
  await port.close();
  assert.equal(requests.length, 1);
  assert.deepEqual(invalidated, [{ invocationId: owner.invocationId, reason: 'transport_lost' }]);
});
