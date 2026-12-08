import assert from 'node:assert/strict';
import test from 'node:test';
import { eventMemoryRevision } from '../../../dist/domains/memory/EventMemoryStore.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { createMemoryEventPageSource } from '../../../dist/domains/plugin/host-surface/memory/events/memory-event-page-source.js';

const instance = 'fixture-event-page';
const owner = 'fixture-owner';
const threadId = 'fixture-thread';
const eventId = 'fixture-event';
const messageId = 'fixture-message';
const event = {
  eventId,
  ownerUserId: owner,
  threadId,
  messageId,
  timestamp: 1,
  updatedAt: 1,
  type: 'signal',
  trigger: 'human_brake',
  cat: 'fixture-cat',
  summary: 'Original summary',
  cognitiveTransition: null,
  relatedHarness: null,
  confidence: 'high',
  status: 'active',
};
const revision = eventMemoryRevision(event);

function fixture() {
  let current = event;
  const sourceReads = [];
  const corrections = {
    proposalId: 'fixture-correction',
    eventId,
    ownerUserId: owner,
    status: 'pending',
    expectedRevision: revision,
    reason: 'outdated',
    suggestedPatch: { summary: 'Refined answer' },
    sourceCatId: 'fixture-cat',
    sourceThreadId: threadId,
    source: { threadId, messageId },
    createdAt: 2,
    dedupeEvidence: 'unprojected',
  };
  const port = createMemoryEventPageSource({
    pluginInstanceId: instance,
    assertActivation() {},
    events: {
      async getEvent(id, userId) {
        assert.equal(id, eventId);
        return current.ownerUserId === userId ? current : null;
      },
    },
    correctionProposalStore: {
      async countActionableForEvents(userId, ids) {
        return userId === owner && ids.includes(eventId)
          ? new Map([
              [eventId, 1],
              ['unrequested', 100],
            ])
          : new Map();
      },
      async listActionableForEvent(userId, id, limit) {
        assert.equal(limit, 100);
        return userId === owner && id === eventId ? [corrections] : [];
      },
    },
    sourceReaders: {
      threadStore: {
        get: (id) => (id === threadId ? { id, title: 'Fixture thread', createdBy: owner } : null),
        list: () => [],
      },
      messageStore: {
        getById(id) {
          sourceReads.push(id);
          return id === messageId
            ? {
                id,
                threadId,
                userId: owner,
                from: { kind: 'user', userId: owner },
                timestamp: 1,
                content: 'Unprojected message body',
              }
            : null;
        },
      },
    },
  });
  const run = (memoryEventPage, work, extras) =>
    withPluginCallContext(
      instance,
      {
        catId: 'user',
        userId: owner,
        threadId,
        invocationId: 'fixture-request',
        memoryEventPage,
        async assertCurrent() {},
        ...extras,
      },
      work,
    );
  return {
    port,
    run,
    sourceReads,
    corrections,
    setEvent: (record) => {
      current = record;
    },
  };
}

test('Event correction views expose only owned, admitted counts and proposal fields', async () => {
  const { port, run } = fixture();
  await run(
    { operation: 'event.view.list' },
    async () => {
      assert.deepEqual(await port.countCorrections({ eventIds: [eventId, 'without-corrections'] }), [
        { eventId, count: 1 },
        { eventId: 'without-corrections', count: 0 },
      ]);
      await assert.rejects(() => port.listCorrections({ eventId }), /memory_event_page_access_denied/);
    },
    { catId: 'fixture-cat' },
  );
  await run({ operation: 'event.view.detail', eventId }, async () => {
    await assert.rejects(() => port.listCorrections({ eventId: 'other-event' }), /memory_event_page_access_denied/);
    const proposals = await port.listCorrections({ eventId });
    assert.equal(proposals[0].proposalId, 'fixture-correction');
    assert.equal(proposals[0].dedupeEvidence, undefined);
    assert.equal(proposals[0].ownerUserId, undefined);
    assert.equal(proposals[0].eventId, undefined);
  });
  await run(
    { operation: 'event.view.detail', eventId },
    async () => {
      assert.deepEqual(await port.listCorrections({ eventId }), []);
    },
    { userId: 'foreign-owner' },
  );
});

test('Event source metadata proves the exact browser-granted owner, revision and current coordinate', async () => {
  const { port, run, sourceReads, setEvent } = fixture();
  const scope = { operation: 'event.view.source', eventId, revision };
  const coordinate = { eventId, threadId, messageId };
  await assert.rejects(
    run(scope, () => port.readSource(coordinate), { catId: 'fixture-cat' }),
    /memory_event_page_access_denied/,
  );
  await run(scope, async () => {
    await assert.rejects(
      () => port.readSource({ ...coordinate, eventId: 'other-event' }),
      /memory_event_page_access_denied/,
    );
    assert.deepEqual(await port.readSource({ ...coordinate, messageId: 'copied-message' }), {
      status: 'unavailable',
      sources: [],
    });
    assert.deepEqual(sourceReads, []);
    assert.deepEqual(await port.readSource(coordinate), {
      status: 'ready',
      sources: [{ label: 'Fixture thread', occurredAt: 1, speaker: '你', canOpen: true, threadId, messageId }],
    });
    setEvent({ ...event, summary: 'New revision' });
    assert.deepEqual(await port.readSource(coordinate), { status: 'unavailable', sources: [] });
    assert.deepEqual(sourceReads, [messageId]);
  });
});
