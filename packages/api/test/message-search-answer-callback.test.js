import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import './helpers/setup-cat-registry.js';
import { AgentKeyRegistry } from '../dist/domains/cats/services/agents/agent-key/AgentKeyRegistry.js';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { MemoryCloudReturnGrantStore } from '../dist/domains/cats/services/cloud-bridge/cloud-return-grant.js';
import { messageContentRevision } from '../dist/domains/cats/services/stores/message-content-projection.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { registerCallbackAuthHook } from '../dist/routes/callback-auth-prehandler.js';
import { registerCallbackMessageSearchAnswerRoutes } from '../dist/routes/callback-message-search-answer-routes.js';
import { createSearchAnswerPublicationProvider } from '../dist/routes/memory/search-answer-publication-provider.js';

const publicationRef = 'message-search-answer:' + 'a'.repeat(64);
const result = {
  searchId: 'answer-fixture',
  query: 'answer',
  results: [],
  meta: {
    scope: 'global',
    sort: 'selected',
    requestedMode: 'selected',
    effectiveMode: 'selected',
    degraded: false,
    partial: false,
    hasMore: false,
    candidateLimit: 20,
    semanticCandidatesLimited: false,
    sourceCoverage: 'unknown',
    freshness: 'unknown',
    resultKind: 'selected-answer',
    response: { budgetChars: 24000, serializedChars: 0, truncated: false, continuation: 'unavailable' },
  },
};
const draft = {
  kind: 'draft',
  status: 'prepared',
  publicationRef,
  searchId: result.searchId,
  responseJson: JSON.stringify(result),
  changedSources: 0,
  decisionUpdated: false,
  readRefs: [],
};

async function fixture(t, actor = 'invocation') {
  const app = Fastify();
  t.after(() => app.close());
  const userId = 'owner';
  const catId = actor === 'cloud' ? 'gpt-pro' : 'opus';
  const registry = new InvocationRegistry();
  const agentKeyRegistry = new AgentKeyRegistry();
  const cloudReturnGrantStore = new MemoryCloudReturnGrantStore();
  const threadStore = new ThreadStore();
  const messageStore = new MessageStore();
  const origin = threadStore.create(userId, 'Answer origin');
  const destination = threadStore.create(userId, 'Answer destination');
  const foreign = threadStore.create('foreign-owner', 'Inaccessible destination');
  const message = messageStore.append({
    from: { kind: 'user', userId },
    threadId: origin.id,
    userId,
    content: 'Verified original',
    mentions: [],
    timestamp: Date.now(),
  });
  const auth = await registry.create(userId, catId, origin.id, undefined, undefined, undefined, message.id, 'strict');
  const key = await agentKeyRegistry.issue(
    catId,
    userId,
    actor === 'cloud' ? { scope: 'cloud-conversation' } : undefined,
  );
  const headers =
    actor === 'invocation'
      ? { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken }
      : { 'x-agent-key-secret': key.secret };
  const calls = [];
  let respond = () => draft;
  const service = createSearchAnswerPublicationProvider(
    {
      async attempt(command, caller, signal) {
        assert.equal(command.operation, 'search.answer.publication');
        await caller.assertCurrent();
        signal.throwIfAborted();
        calls.push({ input: command.input, caller });
        return { status: 'returned', value: respond(command.input, caller) };
      },
    },
    { messageStore, threadStore },
  );
  registerCallbackAuthHook(app, registry, { agentKeyRegistry });
  registerCallbackMessageSearchAnswerRoutes(app, { registry, service, threadStore, cloudReturnGrantStore });
  const selection = {
    threadId: origin.id,
    messageId: message.id,
    quote: 'Verified original',
    reason: 'Use the exact original words',
    contentRevision: messageContentRevision(message),
  };
  const prepare = (payload = {}, credentials = headers) =>
    app.inject({
      method: 'POST',
      url: '/api/callbacks/search-evidence/answer',
      headers: credentials,
      payload: { operationId: 'prepare-answer', q: 'answer', resultUnit: 'message', ...payload },
    });
  return {
    prepare,
    calls,
    auth,
    key,
    origin,
    destination,
    foreign,
    message,
    selection,
    cloudReturnGrantStore,
    setResponse(value) {
      respond = value;
    },
  };
}

test('answer prepare keeps time-default and exact invocation authority on the existing route', async (t) => {
  const f = await fixture(t);
  assert.equal(
    (await f.prepare({}, { 'x-invocation-id': f.auth.invocationId, 'x-callback-token': 'forged' })).statusCode,
    401,
  );
  assert.equal((await f.prepare({ destinationThreadId: f.destination.id, selections: [f.selection] })).statusCode, 403);
  assert.deepEqual(f.calls, []);
  f.setResponse((input) =>
    input.selections?.length
      ? draft
      : { kind: 'failure', error: 'selection_invalid', message: 'Choose original sources' },
  );
  assert.equal((await f.prepare()).statusCode, 409);
  const prepared = await f.prepare({ selections: [f.selection] });
  assert.equal(prepared.statusCode, 200, prepared.body);
  assert.equal(prepared.json().publicationRef, publicationRef);
  assert.deepEqual(prepared.json().response, result);
  const last = f.calls.at(-1);
  assert.equal(last.input.kind, 'prepare');
  assert.equal(last.input.input.sort, 'time');
  assert.deepEqual(last.input.selections, [f.selection]);
  assert.equal(last.caller.threadId, f.origin.id);
  assert.equal(last.caller.invocationId, f.auth.invocationId);
  assert.equal(last.caller.originTriggerMessageId, f.message.id);
  assert.equal(last.caller.publicReply, true);
  assert.equal(last.caller.userId, 'owner');
});

test('agent-key publication requires its own explicit readable destination', async (t) => {
  const f = await fixture(t, 'key');
  assert.equal((await f.prepare({ threadId: f.origin.id })).statusCode, 400);
  assert.equal((await f.prepare({ destinationThreadId: f.foreign.id })).statusCode, 403);
  assert.deepEqual(f.calls, []);
  const response = await f.prepare({ destinationThreadId: f.destination.id, selections: [f.selection] });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(f.calls[0].caller.threadId, f.destination.id);
  assert.equal(f.calls[0].caller.invocationId, f.key.agentKeyId);
  assert.equal(f.calls[0].caller.explicitPostProducer.kind, 'agent-key');
});

test('cloud source permission is added only after consuming and releasing the verified original use grant', async (t) => {
  const f = await fixture(t, 'cloud');
  const payload = { destinationThreadId: f.origin.id, replyTo: f.message.id, selections: [f.selection] };
  f.setResponse((_input, caller) =>
    caller.acceptedSource ? draft : { kind: 'failure', error: 'accepted_use_required' },
  );
  assert.equal((await f.prepare(payload)).statusCode, 403);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].caller.acceptedSource, undefined);
  const grant = await f.cloudReturnGrantStore.issue({
    userId: 'owner',
    threadId: f.origin.id,
    sourceMessageId: f.message.id,
    targetCatId: 'gpt-pro',
    dispatchInvocationId: 'cloud-return-purpose',
  });
  assert.equal(grant.ok, true, JSON.stringify(grant));
  const accepted = await f.prepare(payload);
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.calls.at(-1).caller.acceptedSource, { threadId: f.origin.id, messageId: f.message.id });
});
