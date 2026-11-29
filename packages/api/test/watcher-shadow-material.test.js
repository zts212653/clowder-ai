import assert from 'node:assert/strict';
import { test } from 'node:test';
import { watcherPanelContext } from '../dist/domains/concierge/watcher/panel/watcher-panel-context.js';
import { shadowIntentMaterial } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-material.js';
import { watcherWorld } from './helpers/watcher-world.js';

async function world() {
  const w = await watcherWorld();
  const pub = await w.messages.append({
    userId: 'watcher-owner',
    threadId: w.thread.id,
    from: { kind: 'user', userId: 'watcher-owner' },
    content: 'public original',
    mentions: [],
    timestamp: Date.now() - 5,
  });
  const secret = await w.messages.append({
    userId: 'watcher-owner',
    threadId: w.thread.id,
    from: { kind: 'agent', catId: 'codex' },
    visibility: 'whisper',
    whisperTo: ['gpt52'],
    content: 'private must not travel',
    mentions: [],
    timestamp: Date.now() - 4,
  });
  const [source] = await w.work('x'.repeat(6001) + 'the deciding fact after6000');
  const cutoff = await w.messages.getById(source.responseSettlement.messageId);
  return { ...w, pub, secret, source, cutoff };
}
test('case materials obey real watcher public visibility and freeze the complete cutoff', async () => {
  const w = await world(),
    m = await shadowIntentMaterial(w.messages, w.source, w.cutoff);
  const prompt = await watcherPanelContext({
    messages: w.messages,
    userId: 'watcher-owner',
    threadId: w.thread.id,
    cutoffAt: w.source.responseSettlement.settledAt,
  });
  assert.ok(!prompt.body.includes('private must not travel'));
  assert.ok(!m.previous.some((x) => x.messageId === w.secret.id), 'whisper is not watcher material');
  assert.equal(m.cutoff.content, w.cutoff.content, 'cutoff cannot lose the decisive tail');
});
test('nested remember references retain originals and disclose missing as-of material', async () => {
  const w = await world(),
    frozen = [structuredClone(w.pub), structuredClone(w.cutoff)];
  const payload = {
    items: [{ payload: { sourceMessageId: w.pub.id } }, { payload: { sourceMessageId: 'missing-original' } }],
  };
  const m = await shadowIntentMaterial(w.messages, w.source, w.cutoff, payload, frozen);
  assert.equal(m.citedOriginals?.find((x) => x.messageId === w.pub.id)?.content, 'public original');
  assert.ok(m.missingSources?.some((x) => x.messageId === 'missing-original'));
  w.cutoff.content = 'later changed';
  w.pub.content = 'later changed';
  assert.equal(
    (await w.messages.getById(w.pub.id)).content,
    'later changed',
    'the real source changed after the snapshot',
  );
  assert.equal(m.cutoff.content, frozen[1].content);
  assert.equal(m.citedOriginals.find((x) => x.messageId === w.pub.id).content, 'public original');
});

test('a reply starting before cutoff but settling later is not cutoff material', async () => {
  const w = await world(),
    at = w.source.responseSettlement.settledAt;
  const late = await w.messages.append({
    userId: 'watcher-owner',
    threadId: w.thread.id,
    from: { kind: 'agent', catId: 'gpt52' },
    content: 'future completed answer',
    mentions: [],
    timestamp: at - 30000,
  });
  await w.executions.createRunning({
    userId: 'watcher-owner',
    threadId: w.thread.id,
    catId: 'gpt52',
    invocationId: 'parallel-late',
    parentInvocationId: 'p-late',
    executionKind: 'ordinary',
    startedAt: at - 30000,
  });
  await w.executions.transitionTerminal('parallel-late', { status: 'succeeded', endedAt: at + 61000 });
  await w.executions.markResponseSettled('parallel-late', {
    kind: 'message',
    messageId: late.id,
    settledAt: at + 61000,
  });
  const normal = await w.messages.append({
    userId: 'watcher-owner',
    threadId: w.thread.id,
    from: { kind: 'agent', catId: 'gpt52' },
    content: 'settled normal reply',
    mentions: [],
    timestamp: at - 20000,
  });
  await w.executions.createRunning({
    userId: 'watcher-owner',
    threadId: w.thread.id,
    catId: 'gpt52',
    invocationId: 'parallel-normal',
    parentInvocationId: 'p-normal',
    executionKind: 'ordinary',
    startedAt: at - 30000,
  });
  await w.executions.transitionTerminal('parallel-normal', { status: 'succeeded', endedAt: at - 10000 });
  await w.executions.markResponseSettled('parallel-normal', {
    kind: 'message',
    messageId: normal.id,
    settledAt: at - 10000,
  });
  const m = await shadowIntentMaterial(
    w.messages,
    w.source,
    w.cutoff,
    { items: [{ payload: { sourceMessageId: late.id } }, { payload: { sourceMessageId: normal.id } }] },
    undefined,
    w.executions,
  );
  assert.ok(!m.previous.some((x) => x.messageId === late.id));
  assert.equal(m.citedOriginals.find((x) => x.messageId === normal.id)?.content, 'settled normal reply');
  assert.ok(!m.citedOriginals?.some((x) => x.messageId === late.id));
  assert.ok(m.missingSources?.some((x) => x.messageId === late.id && x.reason === 'response_settled_after_cutoff'));
  assert.equal(m.cutoff.content, w.cutoff.content, 'the settled source reply is the normal control');
});

test('the complete source cutoff is frozen beyond the prompt body cap too', async () => {
  const w = await world();
  w.cutoff.content = 'x'.repeat(14000) + 'immutable tail';
  const m = await shadowIntentMaterial(w.messages, w.source, w.cutoff);
  assert.equal(m.cutoff.content, w.cutoff.content);
  assert.equal(m.cutoff.truncated, false);
});
