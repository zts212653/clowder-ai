import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { registerCallbackAuthHook, requireCallbackAuth } from '../dist/routes/callback-auth-prehandler.js';
import { registerCallbackRememberRoutes } from '../dist/routes/callback-remember-routes.js';

async function fixture(t) {
  const app = Fastify(),
    registry = new InvocationRegistry(),
    messages = new MessageStore(),
    calls = [],
    replies = {
      matter: { status: 200, body: { matterId: 'matter-1', revision: 2, outcome: 'applied' } },
      person_revision: {
        status: 200,
        body: { outcome: 'applied', event: { eventId: 'event-1', relationshipId: 'relationship-1' } },
      },
    };
  t.after(() => app.close());
  const source = messages.append({
    from: { kind: 'user', userId: 'owner' },
    userId: 'owner',
    threadId: 'thread',
    content: '请记下这几件事。',
    mentions: [],
    timestamp: Date.now(),
  });
  const auth = await registry.create('owner', 'codex-astra', 'thread', undefined, undefined, undefined, source.id);
  registerCallbackAuthHook(app, registry);
  for (const [target, path] of Object.entries({
    profile: 'propose-profile-update',
    taste: 'propose-taste',
    person: 'propose-person-memory',
    matter: 'memory-matters/write',
    person_defer: 'defer-person-memory',
    person_abstain: 'record-proactive-memory-abstention',
    person_revision: 'person-memory/amend-event',
  })) {
    app.post(`/api/callbacks/${path}`, async (request, reply) => {
      const caller = requireCallbackAuth(request, reply);
      if (!caller) return;
      calls.push({ target, body: request.body, owner: caller.userId, source: caller.originTriggerMessageId });
      if (target === 'person') return reply.code(422).send({ error: 'source_not_eligible' });
      if (target === 'matter') {
        const answer = typeof replies.matter === 'function' ? replies.matter(request.body) : replies.matter;
        return reply.code(answer.status).send(answer.body);
      }
      if (target === 'person_defer') return { receiptId: 'receipt-1', status: 'deferred' };
      if (target === 'person_abstain') return { status: 'recorded' };
      if (target === 'person_revision')
        return reply.code(replies.person_revision.status).send(replies.person_revision.body);
      return { proposalId: `${target}-1`, status: 'pending', messageId: `${target}-card` };
    });
  }
  registerCallbackRememberRoutes(app, {
    registry,
    messageStore: messages,
    socketManager: { broadcastToRoom() {}, emitToUser() {} },
  });
  const headers = { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken };
  const submit = (payload) => app.inject({ method: 'POST', url: '/api/callbacks/remember', headers, payload });
  const submitAs = (caller, payload) =>
    app.inject({
      method: 'POST',
      url: '/api/callbacks/remember',
      headers: { 'x-invocation-id': caller.invocationId, 'x-callback-token': caller.callbackToken },
      payload,
    });
  return { app, registry, messages, calls, replies, source, auth, submit, submitAs, headers };
}
const items = ['profile', 'taste', 'person', 'matter'].map((target) => ({
  itemId: target,
  target,
  payload: { marker: target },
}));

test('one request delegates four rows to the existing authenticated routes and preserves each original result', async (t) => {
  const f = await fixture(t);
  const response = await f.submit({ clientRequestId: 'remember-one', items });
  assert.equal(response.statusCode, 200, response.body);
  const result = response.json();
  assert.match(result.groupId, /^remember_[a-f0-9]{32}$/);
  assert.deepEqual(
    f.calls.map((c) => c.target),
    ['profile', 'taste', 'person', 'matter'],
  );
  assert.ok(f.calls.every((c) => c.owner === 'owner' && c.source === f.source.id));
  assert.deepEqual(
    result.results.map((r) => r.statusCode),
    [200, 200, 422, 200],
  );
  assert.equal(result.results[0].result.proposalId, 'profile-1');
  assert.equal(result.results[2].result.error, 'source_not_eligible');
  assert.equal(result.results[3].result.matterId, 'matter-1');
  const group = await f.messages.getById(result.messageId);
  assert.equal(group.threadId, 'thread');
  assert.equal(group.extra.rich.blocks[0].meta.memoryGroup.groupId, result.groupId);
  assert.equal(group.extra.rich.blocks[0].meta.memoryGroup.rows[0].proposalId, 'profile-1');
});
// 11-27 You 选 A：记忆回执收进同一轮的回复里，卡片要记下是哪一轮写的。只放在卡片数据里，不写 extra.stream，
// 免得把回执当成那一轮的回复（召回计数按 extra.stream 认回复）。
test('the group card names the turn that wrote it, without posing as that turn’s reply', async (t) => {
  const f = await fixture(t);
  const response = await f.submit({ clientRequestId: 'turn-bound', items: [items[3]] });
  assert.equal(response.statusCode, 200, response.body);
  const group = await f.messages.getById(response.json().messageId);
  assert.equal(group.extra.rich.blocks[0].meta.memoryGroup.turnInvocationId, f.auth.invocationId);
  assert.equal(group.extra.stream, undefined);
});

// 小团团审 #7494：同一个请求在下一轮原样重发、什么都没新写，回执不能跑到新回复下；结果真变了（另一轮补写成功）才跟着那一轮走。
test('replaying a request that wrote nothing new keeps the turn that wrote it; a retry that changed the outcome moves', async (t) => {
  const f = await fixture(t);
  const payload = { clientRequestId: 'same-request', items: [items[3]] };
  const first = await f.submit(payload);
  const card = async () => (await f.messages.getById(first.json().messageId)).extra.rich.blocks[0].meta.memoryGroup;
  const next = await f.registry.create('owner', 'codex-astra', 'thread', undefined, undefined, undefined, f.source.id);
  const replay = await f.submitAs(next, payload);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().messageId, first.json().messageId);
  assert.equal((await card()).turnInvocationId, f.auth.invocationId);

  f.replies.matter = { status: 404, body: { error: 'not_available' } };
  const failed = await f.submitAs(next, { clientRequestId: 'retry-later', items: [items[3]] });
  f.replies.matter = { status: 200, body: { matterId: 'matter-1', revision: 3, outcome: 'applied' } };
  const later = await f.registry.create('owner', 'codex-astra', 'thread', undefined, undefined, undefined, f.source.id);
  await f.submitAs(later, { clientRequestId: 'retry-later', items: [items[3]] });
  const retried = (await f.messages.getById(failed.json().messageId)).extra.rich.blocks[0].meta.memoryGroup;
  assert.equal(retried.rows[0].statusCode, 200);
  assert.equal(retried.turnInvocationId, later.invocationId);
});

// 小团团复审 #7494：人物事件第一次 applied、同请求重放 replayed——返回字段变了，但没有新写入，回执也不能挪。
test('a person event replayed by the same request keeps its card and its turn', async (t) => {
  const f = await fixture(t);
  const payload = {
    clientRequestId: 'event-again',
    items: [
      { itemId: 'revision', target: 'person_revision', payload: { action: 'amend_event', personId: 'person_1' } },
    ],
  };
  const first = await f.submit(payload);
  const before = structuredClone(
    (await f.messages.getById(first.json().messageId)).extra.rich.blocks[0].meta.memoryGroup,
  );
  f.replies.person_revision = {
    status: 200,
    body: { outcome: 'replayed', event: { eventId: 'event-1', relationshipId: 'relationship-1' } },
  };
  const next = await f.registry.create('owner', 'codex-astra', 'thread', undefined, undefined, undefined, f.source.id);
  await f.submitAs(next, payload);
  const after = (await f.messages.getById(first.json().messageId)).extra.rich.blocks[0].meta.memoryGroup;
  assert.deepEqual(after, before);
  assert.equal(after.turnInvocationId, f.auth.invocationId);
});

// 小团团复审 #7494：一张卡里各项可能写在不同轮次。第一轮 A 写进、B 失败；第二轮 A 只是重放、B 补上——
// 两项不在同一轮，整张卡不能冒认为哪一轮的写入，不带轮次（回执留在原处）；每一项记着自己是哪一轮写的。
const twoPages = [
  { itemId: 'a', target: 'matter', payload: { marker: 'a' } },
  { itemId: 'b', target: 'matter', payload: { marker: 'b' } },
];
const pageReply = (outcome) => (body) =>
  outcome[body.marker] === 'ok'
    ? { status: 200, body: { matterId: `matter-${body.marker}`, revision: 1, outcome: 'applied' } }
    : { status: 503, body: { error: 'not_available' } };
test('a card whose rows were written in different turns names no turn; each row keeps its own', async (t) => {
  const f = await fixture(t);
  const payload = { clientRequestId: 'two-pages', items: twoPages };
  f.replies.matter = pageReply({ a: 'ok', b: 'fail' });
  const first = await f.submit(payload);
  const card = async () => (await f.messages.getById(first.json().messageId)).extra.rich.blocks[0].meta.memoryGroup;
  assert.equal((await card()).turnInvocationId, f.auth.invocationId);
  f.replies.matter = pageReply({ a: 'ok', b: 'ok' });
  const next = await f.registry.create('owner', 'codex-astra', 'thread', undefined, undefined, undefined, f.source.id);
  await f.submitAs(next, payload);
  const after = await card();
  assert.deepEqual(
    after.rows.map((row) => [row.itemId, row.statusCode, row.turnInvocationId]),
    [
      ['a', 200, f.auth.invocationId],
      ['b', 200, next.invocationId],
    ],
  );
  assert.equal(after.turnInvocationId, undefined);
});

// 小团团复审 #7494：Redis 保存会重新编码、打乱字段顺序；结果相同就是相同，不能因为键的顺序被当成新结果而挪轮次。
const reencoded = (f, messageId, change = (group) => group) => {
  const reverse = (value) => Object.fromEntries(Object.entries(value).reverse());
  const rich = structuredClone(f.messages.getById(messageId).extra.rich);
  const group = change(rich.blocks[0].meta.memoryGroup);
  rich.blocks[0].meta.memoryGroup = reverse({ ...group, rows: group.rows.map(reverse) });
  f.messages.updateExtra(messageId, { rich });
};
test('the same answer after the store re-encoded the card is not a new outcome', async (t) => {
  const f = await fixture(t);
  const payload = { clientRequestId: 'reordered', items: twoPages };
  f.replies.matter = pageReply({ a: 'fail', b: 'fail' });
  const first = await f.submit(payload);
  const next = await f.registry.create('owner', 'codex-astra', 'thread', undefined, undefined, undefined, f.source.id);
  f.replies.matter = pageReply({ a: 'fail', b: 'ok' });
  await f.submitAs(next, payload);
  reencoded(f, first.json().messageId);
  await f.submitAs(next, payload);
  const card = f.messages.getById(first.json().messageId).extra.rich.blocks[0].meta.memoryGroup;
  assert.deepEqual(
    card.rows.map((row) => [row.itemId, row.turnInvocationId]),
    [
      ['a', f.auth.invocationId],
      ['b', next.invocationId],
    ],
  );
  assert.equal(card.turnInvocationId, undefined);
  // and a retry whose answers did not change writes nothing back, however the store ordered the card's keys
  reencoded(f, first.json().messageId);
  let writes = 0;
  const update = f.messages.updateExtra.bind(f.messages);
  f.messages.updateExtra = (...args) => {
    writes += 1;
    return update(...args);
  };
  await f.submitAs(next, payload);
  assert.equal(writes, 0);
});

test('an older card without turns gains none when the same failure is answered again after re-encoding', async (t) => {
  const f = await fixture(t);
  const payload = { clientRequestId: 'older-failure', items: [twoPages[0]] };
  f.replies.matter = pageReply({ a: 'fail' });
  const first = await f.submit(payload);
  reencoded(f, first.json().messageId, ({ turnInvocationId: _card, ...group }) => ({
    ...group,
    rows: group.rows.map(({ turnInvocationId: _row, ...row }) => row),
  }));
  await f.submit(payload);
  const card = f.messages.getById(first.json().messageId).extra.rich.blocks[0].meta.memoryGroup;
  assert.equal(card.turnInvocationId, undefined);
  assert.equal(card.rows[0].turnInvocationId, undefined);
});

test('five rows and duplicate item ids are rejected before any original submit', async (t) => {
  const f = await fixture(t);
  for (const bad of [
    [...items, { ...items[0], itemId: 'fifth' }],
    [items[0], items[0]],
  ]) {
    const response = await f.submit({ clientRequestId: 'invalid', items: bad });
    assert.equal(response.statusCode, 400, response.body);
  }
  assert.equal(f.calls.length, 0);
});

test('a person event revision publishes the original subject and result references needed by its owner UI', async (t) => {
  const f = await fixture(t);
  const response = await f.submit({
    clientRequestId: 'event-revision',
    items: [
      { itemId: 'revision', target: 'person_revision', payload: { action: 'amend_event', personId: 'person_1' } },
    ],
  });
  assert.equal(response.statusCode, 200, response.body);
  const group = await f.messages.getById(response.json().messageId);
  assert.deepEqual(group.extra.rich.blocks[0].meta.memoryGroup.rows[0], {
    itemId: 'revision',
    target: 'person_revision',
    statusCode: 200,
    status: 'applied',
    personId: 'person_1',
    resultRef: 'event-1',
    turnInvocationId: f.auth.invocationId,
  });
});
test('the thin route does not create another authority or accept an unauthenticated caller', async (t) => {
  const f = await fixture(t);
  const response = await f.app.inject({
    method: 'POST',
    url: '/api/callbacks/remember',
    payload: { clientRequestId: 'no-auth', items },
  });
  assert.equal(response.statusCode, 401, response.body);
  assert.equal(f.calls.length, 0);
});

test('permission to call remember does not bypass the original route allowlist', async (t) => {
  const f = await fixture(t);
  const limited = await f.registry.create(
    'owner',
    'codex-astra',
    'thread',
    undefined,
    undefined,
    { mode: 'callback_allowlist', allowedCallbackRoutes: ['POST /api/callbacks/remember'] },
    f.source.id,
  );
  const response = await f.app.inject({
    method: 'POST',
    url: '/api/callbacks/remember',
    headers: { 'x-invocation-id': limited.invocationId, 'x-callback-token': limited.callbackToken },
    payload: { clientRequestId: 'limited', items: [items[0]] },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().results[0].statusCode, 403);
  assert.equal(response.json().results[0].result.error, 'tool_policy_violation');
  assert.equal(f.calls.length, 0);
});

// 11-13 You：旧写工具撤掉、全走 remember。暂缓与放弃原本不出卡，走 remember 也不能多一张卡。
test('quiet person outcomes are recorded without posting a group card', async (t) => {
  const f = await fixture(t);
  const before = f.messages.getByThread('thread').length;
  const response = await f.submit({
    clientRequestId: 'quiet-only',
    items: [
      { itemId: 'later', target: 'person_defer', payload: { marker: 'defer' } },
      { itemId: 'skip', target: 'person_abstain', payload: { marker: 'abstain' } },
    ],
  });
  assert.equal(response.statusCode, 200, response.body);
  const result = response.json();
  assert.deepEqual(
    f.calls.map((c) => c.target),
    ['person_defer', 'person_abstain'],
  );
  assert.deepEqual(
    result.results.map((r) => r.statusCode),
    [200, 200],
  );
  assert.equal(result.messageId, undefined);
  assert.equal(f.messages.getByThread('thread').length, before);
});

test('a mixed request shows only the visible rows on its group card', async (t) => {
  const f = await fixture(t);
  const response = await f.submit({
    clientRequestId: 'mixed',
    items: [items[0], { itemId: 'skip', target: 'person_abstain', payload: { marker: 'abstain' } }],
  });
  assert.equal(response.statusCode, 200, response.body);
  const result = response.json();
  assert.equal(result.results.length, 2);
  const group = await f.messages.getById(result.messageId);
  assert.deepEqual(
    group.extra.rich.blocks[0].meta.memoryGroup.rows.map((row) => row.target),
    ['profile'],
  );
  assert.equal(group.content, '这次提交的 1 项记忆');
});
