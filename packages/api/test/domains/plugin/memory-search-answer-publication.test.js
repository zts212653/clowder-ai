import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { createMemorySearchAnswerPublication } from '../../../dist/domains/plugin/host-surface/memory/search/memory-search-answer-publication.js';

const instance = 'fixture-answer-publication';
const ownerUserId = 'fixture-owner';
const producer = { kind: 'invocation', id: 'fixture-invocation', catId: 'fixture-cat' };
const threadId = 'fixture-thread';
const publicationRef = `message-search-answer:${'1'.repeat(64)}`;
const blockId = `search-answer-${publicationRef.slice(-32)}`;
const response = {
  searchId: 'fixture-search',
  query: 'original query',
  results: [],
  meta: {
    scope: 'global',
    sort: 'time',
    requestedMode: 'lexical',
    effectiveMode: 'lexical',
    degraded: false,
    partial: true,
    hasMore: false,
    candidateLimit: 10,
    semanticCandidatesLimited: false,
    sourceCoverage: 'unknown',
    freshness: 'unknown',
    response: { budgetChars: 23000, serializedChars: 0, truncated: false, continuation: 'unavailable' },
  },
};
const responseJson = JSON.stringify(response);
const responseDigest = createHash('sha256').update(responseJson).digest('hex');
const binding = { v: 1, publicationRef, blockId, responseDigest };
const principal = { userId: ownerUserId, viewer: { type: 'cat', catId: producer.catId }, publicReply: true };
const card = { id: blockId, kind: 'card', v: 1, title: '', meta: { domain: 'message-search-answer', publicationRef } };

function fixture() {
  const writes = [];
  const selections = [];
  const messages = new Map();
  const port = createMemorySearchAnswerPublication({
    pluginInstanceId: instance,
    assertActivation() {},
    threadStore: {
      get: (id) => ({ id, title: id, createdBy: ownerUserId }),
      list: () => [threadId, 'fixture-forward-thread'].map((id) => ({ id, title: id, createdBy: ownerUserId })),
    },
    messageStore: {
      getById: (id) => messages.get(id) ?? null,
      getByIdempotencyKey: (owner, thread, key) =>
        [...messages.values()].find(
          (message) => message.userId === owner && message.threadId === thread && message.idempotencyKey === key,
        ) ?? null,
      attachMessageSearchAnswer(id, input) {
        writes.push([id, input]);
        const message = messages.get(id);
        message.extra = { ...message.extra, messageSearchAnswer: input.binding, rich: { v: 1, blocks: [card] } };
        return message;
      },
    },
    search: {
      async selectAnswer(query, selected, catId, actor) {
        selections.push([query, selected, catId, actor]);
        return response;
      },
      async readAnswerSnapshot(snapshot) {
        return { response: snapshot, changedSources: 0, decisionUpdated: false };
      },
    },
  });
  const run = (memorySearchAnswerPublication, work, overrides) =>
    withPluginCallContext(
      instance,
      {
        userId: ownerUserId,
        catId: producer.catId,
        invocationId: producer.id,
        threadId,
        memorySearchAnswerPublication,
        async assertCurrent() {},
        ...overrides,
      },
      work,
    );
  function message(id, overrides = {}) {
    const value = {
      id,
      userId: ownerUserId,
      threadId,
      content: 'accepted answer body',
      origin: 'callback',
      mentions: ['fixture-mention'],
      from: { kind: 'agent', catId: producer.catId },
      extra: { isExplicitPost: true, rich: { v: 1, blocks: [card] } },
      ...overrides,
    };
    messages.set(id, value);
    return value;
  }
  return { port, run, message, writes, selections };
}

test('accepted cloud grant and selected quote are used once in the same scoped preparation', async () => {
  const f = fixture();
  let accepted = 0;
  const selections = [
    { threadId, messageId: 'source', contentRevision: 'rev', quote: 'canonical quote', reason: 'chosen' },
  ];
  const { port, run } = f;
  await run(
    {
      kind: 'prepare',
      ownerUserId,
      threadId,
      producer,
      operationId: 'op-1',
      input: { query: response.query },
      acceptedUseRef: 'source',
      principal,
      selections,
      async authorizeAcceptedUse() {
        accepted++;
      },
    },
    async () => {
      const scope = await port.dispatchScope();
      assert.equal(scope.kind, 'prepare');
      assert.equal(scope.authorizeAcceptedUse, undefined);
      assert.deepEqual(scope.selections, selections);
      const [one, two] = await Promise.all([port.prepareSelectedAnswer(), port.prepareSelectedAnswer()]);
      assert.equal(one.kind, 'projection');
      assert.deepEqual(one, two);
      assert.equal(JSON.parse(one.responseJson).meta.response.budgetChars, 23000);
      assert.equal(accepted, 1);
      assert.deepEqual(f.selections, [[response.query, selections, producer.catId, principal]]);
    },
  );
});

test('publishing uses the exact accepted message and digest through the dedicated Native binding', async () => {
  const f = fixture();
  const message = f.message('fixture-post');
  f.message('other-post');
  const target = { ownerUserId, threadId, publicationRef, blockId, target: { kind: 'message', id: message.id } };
  const attach = { ownerUserId, threadId, catId: producer.catId, messageId: message.id, binding };
  await f.run(
    { kind: 'publish_post', ownerUserId, threadId, producer, request: { publicationRef }, messageId: message.id },
    async () => {
      assert.equal(await f.port.attachAnswerMessage(attach), false);
      assert.equal(await f.port.readAnswerMessage({ ...target, target: { kind: 'message', id: 'other-post' } }), null);
      assert.equal((await f.port.readAnswerMessage(target)).hasCandidateCard, true);
      assert.equal(
        (await f.port.projectAnswerSnapshot({ ownerUserId, publicationRef, responseJson, purpose: 'bind' })).kind,
        'projection',
      );
      assert.equal(
        await f.port.attachAnswerMessage({ ...attach, binding: { ...binding, responseDigest: '2'.repeat(64) } }),
        false,
      );
      assert.equal(await f.port.attachAnswerMessage(attach), true);
    },
  );
  assert.equal(f.writes.length, 1);
  assert.deepEqual(message.mentions, ['fixture-mention']);
  assert.equal(message.content, 'accepted answer body');
});
test('an exact forward needs the original canonical card and expires when its source disappears', async () => {
  const f = fixture();
  const original = f.message('original', {
    extra: { isExplicitPost: true, rich: { v: 1, blocks: [card] }, messageSearchAnswer: binding },
  });
  const forwarded = f.message('forwarded', {
    threadId: 'fixture-forward-thread',
    extra: {
      isExplicitPost: true,
      rich: { v: 1, blocks: [card] },
      messageSearchAnswer: { ...binding, forwardedFromMessageId: original.id },
    },
  });
  const target = f.message('new-post');
  const source = { messageId: forwarded.id, blockId };
  await f.run(
    {
      kind: 'publish_post',
      ownerUserId,
      threadId,
      producer,
      request: { publicationRef, source },
      messageId: target.id,
    },
    async () => {
      assert.equal(
        (
          await f.port.readAnswerMessage({
            ownerUserId,
            threadId,
            publicationRef,
            blockId,
            target: { kind: 'message', id: target.id },
          })
        ).id,
        target.id,
      );
      const proof = {
        ownerUserId,
        publicationRef,
        responseJson,
        source,
        targetThreadId: original.threadId,
        boundMessageId: original.id,
        boundBlockId: blockId,
        responseDigest,
      };
      const attach = {
        ownerUserId,
        threadId,
        catId: producer.catId,
        messageId: target.id,
        binding: { ...binding, forwardedFromMessageId: original.id },
      };
      assert.equal(await f.port.attachAnswerMessage(attach), false);
      assert.equal(await f.port.proveForwardedAnswer({ ...proof, source: { messageId: original.id, blockId } }), false);
      assert.equal(await f.port.proveForwardedAnswer({ ...proof, boundMessageId: forwarded.id }), false);
      assert.equal(await f.port.proveForwardedAnswer(proof), true);
      original.deletedAt = 42;
      assert.equal(await f.port.attachAnswerMessage(attach), false);
      original.deletedAt = undefined;
      assert.equal(await f.port.proveForwardedAnswer(proof), true);
      assert.equal(await f.port.attachAnswerMessage(attach), true);
    },
  );
  assert.equal(f.writes.length, 1);
  assert.equal(target.extra.messageSearchAnswer.forwardedFromMessageId, original.id);
});

test('recovery only attaches original completed responses and observes already bound explicit posts', async () => {
  const f = fixture();
  const pendingPost = f.message('pending-explicit');
  const observedPost = f.message('bound-explicit', {
    deletedAt: 42,
    extra: { isExplicitPost: true, rich: { v: 1, blocks: [card] }, messageSearchAnswer: binding },
  });
  const original = f.message('original-response', {
    origin: 'stream',
    extra: undefined,
    lifecycle: { kind: 'response', status: 'completed', invocationId: producer.id },
    idempotencyKey: `message-lifecycle-response:${producer.id}`,
  });
  const pending = f.message('pending-response', {
    origin: 'stream',
    extra: undefined,
    lifecycle: { kind: 'response', status: 'active', invocationId: 'uncompleted-invocation' },
    idempotencyKey: 'message-lifecycle-response:uncompleted-invocation',
  });
  const coordinate = { ownerUserId, threadId, publicationRef, blockId };
  const readMessage = (id) => f.port.readAnswerMessage({ ...coordinate, target: { kind: 'message', id } });
  await assert.rejects(
    f.run({ kind: 'recover' }, () => f.port.dispatchScope()),
    /memory_search_answer_publication_access_denied/,
  );
  await f.run(
    { kind: 'recover' },
    async () => {
      assert.deepEqual(await f.port.dispatchScope(), { kind: 'recover' });
      assert.equal(await readMessage(pendingPost.id), null);
      assert.equal(await readMessage(pending.id), null);
      const observed = await readMessage(observedPost.id);
      assert.equal(observed.readable, false);
      assert.deepEqual(observed.binding, binding);
      const write = { ownerUserId, threadId, catId: producer.catId, binding };
      assert.equal(await f.port.attachAnswerMessage({ ...write, messageId: observedPost.id }), false);
      assert.equal(
        await f.port.readAnswerMessage({ ...coordinate, target: { kind: 'response', invocationId: 'unrelated' } }),
        null,
      );
      const accepted = await f.port.readAnswerMessage({
        ...coordinate,
        target: { kind: 'response', invocationId: producer.id },
      });
      assert.equal(accepted.id, original.id);
      assert.deepEqual(accepted.response, { invocationId: producer.id, completed: true });
      assert.equal(
        (await f.port.projectAnswerSnapshot({ ownerUserId, publicationRef, responseJson, purpose: 'bind' })).kind,
        'projection',
      );
      assert.equal(await f.port.attachAnswerMessage({ ...write, messageId: original.id }), true);
    },
    { catId: 'user', userId: 'system' },
  );
  assert.deepEqual(
    f.writes.map(([id]) => id),
    [original.id],
  );
});
