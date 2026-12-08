import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { createMemoryPeopleReadPort } from '../../../dist/domains/plugin/host-surface/memory/people/memory-people-read.js';

test('people compatibility reads use only the authenticated owner and fixed legacy key families', async () => {
  const pluginInstanceId = 'plugin-instance';
  const owner = 'owner:guest';
  const calls = [];
  let active = true;
  let revokeOnRead = false;
  const ownerPerson = JSON.stringify({ ownerUserId: owner, personId: 'person:1' });
  const port = createMemoryPeopleReadPort({
    pluginInstanceId,
    assertActivation() {
      if (!active) throw new Error('activation revoked');
    },
    redis: {
      async get(key) {
        calls.push(['get', key]);
        if (revokeOnRead) active = false;
        return key === 'person-memory:person:owner%3Aguest:person%3A1' ? ownerPerson : null;
      },
      async smembers(key) {
        calls.push(['smembers', key]);
        return ['person:1'];
      },
      async zrange(key, first, last) {
        calls.push(['zrange', key, first, last]);
        return ['older', 'newer'];
      },
    },
  });
  const person = { family: 'person', id: 'person:1' };
  const call = (userId, read) =>
    withPluginCallContext(
      pluginInstanceId,
      {
        userId,
        catId: 'codex',
        threadId: 'thread',
        invocationId: 'invocation',
        assertCurrent: async () => {},
      },
      read,
    );

  await assert.rejects(port.get(person), /memory_people_access_denied/);
  assert.equal(calls.length, 0);
  await call(owner, async () => {
    assert.equal(await port.get(person), ownerPerson);
    await assert.rejects(port.get({ ...person, ownerUserId: 'other' }));
    await assert.rejects(port.get({ family: 'candidateOwner', id: 'person:1' }));
    assert.deepEqual(await port.members({ family: 'alias', id: '  ＴＥＳＴ  ' }), ['person:1']);
    assert.deepEqual(await port.members({ family: 'personClaims', id: 'person:1' }), ['older', 'newer']);
  });
  assert.equal(await call('other', () => port.get(person)), null);
  assert.deepEqual(calls, [
    ['get', 'person-memory:person:owner%3Aguest:person%3A1'],
    ['smembers', 'person-memory:alias:owner%3Aguest:dGVzdA'],
    ['zrange', 'person-memory:person-claims:owner%3Aguest:person%3A1', 0, -1],
    ['get', 'person-memory:person:other:person%3A1'],
  ]);
  revokeOnRead = true;
  await assert.rejects(
    call(owner, () => port.get(person)),
    /activation revoked/,
  );
});

test('only the configured private owner scans people and projects an exact delivered owner source', async () => {
  const pluginInstanceId = 'people-owner';
  const owner = 'owner-*';
  const threadStore = new ThreadStore();
  const messageStore = new MessageStore();
  const thread = threadStore.create(owner, 'History');
  const foreign = threadStore.create('other', 'Private');
  const append = (target, attrs = {}) =>
    messageStore.append({
      userId: owner,
      threadId: target.id,
      from: { kind: 'user', userId: owner },
      mentions: [],
      content: 'Canonical historical message',
      timestamp: 100,
      ...attrs,
    });
  const message = append(thread, {
    extra: { rich: { blocks: [{ id: 'widget', kind: 'html_widget', v: 1, html: '<p>fixture</p>' }] } },
  });
  const otherThreadMessage = append(foreign);
  const queued = append(thread, { deliveryStatus: 'queued' });
  const raw = JSON.stringify({ ownerUserId: owner });
  const fakePrefix = 'fixture[legacy]:';
  const key = 'person-memory:person:owner-*:person_demo';
  let scanned = 0;
  const port = createMemoryPeopleReadPort({
    pluginInstanceId,
    ownerUserId: owner,
    ownerSourceReaders: { threadStore, messageStore },
    assertActivation() {},
    redis: {
      options: { keyPrefix: fakePrefix },
      async scan(...args) {
        scanned++;
        assert.deepEqual(args, [
          scanned === 1 ? '0' : '7',
          'MATCH',
          'fixture\\[legacy\\]:person-memory:person:owner-\\*:*',
          'COUNT',
          100,
        ]);
        return scanned === 1
          ? ['7', [fakePrefix + key, fakePrefix + 'person-memory:person:other:person_demo', fakePrefix + key]]
          : ['0', []];
      },
      async mget(...keys) {
        assert.deepEqual(keys, [key]);
        return [raw];
      },
      async smembers(key) {
        assert.equal(key, 'person-memory:target-candidates:owner-*:person_demo');
        return ['person_candidate_pending'];
      },
    },
  });
  const verified = {
    userId: owner,
    catId: 'user',
    threadId: thread.id,
    invocationId: 'owner-read',
    memoryPrivateOwnerAccess: true,
    assertCurrent: async () => {},
  };
  await withPluginCallContext(pluginInstanceId, { ...verified, memoryPrivateOwnerAccess: false }, async () => {
    await assert.rejects(port.scanPeople({}), /memory_people_owner_access_denied/);
    await assert.rejects(
      port.readOwnerMessage({ threadId: thread.id, messageId: message.id }),
      /memory_people_owner_access_denied/,
    );
  });
  await withPluginCallContext(pluginInstanceId, verified, async () => {
    await assert.rejects(port.scanPeople({ cursor: '-1' }));
    assert.deepEqual(await port.scanPeople({}), { nextCursor: '7', records: [raw] });
    assert.deepEqual(await port.scanPeople({ cursor: '7' }), { nextCursor: null, records: [] });
    assert.deepEqual(await port.members({ family: 'targetCandidates', id: 'person_demo' }), [
      'person_candidate_pending',
    ]);
    const source = await port.readOwnerMessage({
      threadId: thread.id,
      messageId: message.id,
      attachmentLocator: { surface: 'rich_block', index: 0 },
    });
    assert.equal(source.status, 'ready');
    assert.equal(source.title, 'History');
    assert.deepEqual(source.selectedAttachment, { id: 'widget', kind: 'html_widget', v: 1, html: '<p>fixture</p>' });
    assert.deepEqual(await port.readOwnerMessage({ threadId: foreign.id, messageId: otherThreadMessage.id }), {
      status: 'unavailable',
      reason: 'thread_unavailable',
    });
    assert.deepEqual(await port.readOwnerMessage({ threadId: thread.id, messageId: otherThreadMessage.id }), {
      status: 'unavailable',
      reason: 'message_thread_changed',
    });
    assert.deepEqual(await port.readOwnerMessage({ threadId: thread.id, messageId: queued.id }), {
      status: 'unavailable',
      reason: 'message_not_delivered',
    });
  });
});
