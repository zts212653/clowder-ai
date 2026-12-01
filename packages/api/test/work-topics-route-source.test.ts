import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { WorkTopicDelivery } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { ThreadStore } from '../src/domains/cats/services/stores/ports/ThreadStore.js';
import { MemoryWorkTopicStore } from '../src/domains/work-topics/store/MemoryWorkTopicStore.js';
import type { TopicFileService } from '../src/domains/work-topics/topic-file-service.js';
import { WorkTopicService } from '../src/domains/work-topics/work-topic-service.js';
import type { DeliverySourceResolution } from '../src/domains/work-topics/work-topic-source-work.js';
import { workTopicRoutes } from '../src/routes/work-topics.js';

/**
 * HTTP-level contract for topic deliveries: the source lookup's
 * `SOURCE_LOOKUP_INCOMPLETE` must reach the client as a typed 503 and the file
 * service must never be asked to write a source-less ledger card.
 */
describe('work topic delivery route (source lookup)', () => {
  const threadStore = new ThreadStore();
  const store = new MemoryWorkTopicStore();
  const service = new WorkTopicService({ store, threadStore });
  let app: ReturnType<typeof Fastify>;
  let resolution: DeliverySourceResolution = { status: 'missing' };
  let saveCalls = 0;
  let savedInput: Record<string, unknown> | null = null;
  let topicSeq = 0;

  const deliveryResponse = (topicId: string): { delivery: WorkTopicDelivery; replayed: boolean } => ({
    delivery: {
      deliveryId: 'wtdel_test',
      topicId,
      ownerUserId: 'default-user',
      savedBy: { kind: 'human', actorId: 'default-user' },
      target: { kind: 'topic-file', relativePath: 'saved.txt', sha256: 'a'.repeat(64), size: 2 },
      title: 'saved.txt',
      mime: 'text/plain',
      createdAt: 1,
    },
    replayed: false,
  });

  before(async () => {
    app = Fastify();
    await app.register(workTopicRoutes, {
      workTopicService: service,
      threadStore,
      topicFileService: {
        saveDelivery: async (_userId: string, topicId: string, input: Record<string, unknown>) => {
          saveCalls += 1;
          savedInput = input;
          return deliveryResponse(topicId);
        },
      } as unknown as TopicFileService,
      resolveSourceWork: async () => resolution,
    });
    await app.ready();
  });

  after(async () => {
    await app.close();
  });

  async function createTopic(): Promise<string> {
    topicSeq += 1;
    const topic = await service.createTopic('default-user', { title: `route-topic-${topicSeq}` });
    return topic.id;
  }

  const body = (extra: Record<string, unknown> = {}) => ({
    contentBase64: 'aGk=',
    relativePath: 'saved.txt',
    ...extra,
  });

  it('answers 503 SOURCE_LOOKUP_INCOMPLETE and writes nothing', async () => {
    resolution = { status: 'incomplete' };
    const topicId = await createTopic();
    const callsBefore = saveCalls;
    const response = await app.inject({
      method: 'POST',
      url: `/api/work-topics/${topicId}/deliveries`,
      payload: body({ sourceWorkContentRef: 'work-incomplete' }),
    });
    assert.equal(response.statusCode, 503);
    const json = response.json() as { code?: string };
    assert.equal(json.code, 'SOURCE_LOOKUP_INCOMPLETE');
    assert.equal(saveCalls, callsBefore, 'the file service must not be called');
  });

  it('persists the resolved source coordinates when the lookup finishes', async () => {
    resolution = {
      status: 'found',
      coordinates: { threadId: 'thread-src', messageId: 'message-src', ownerRevision: 6 },
    };
    const topicId = await createTopic();
    const response = await app.inject({
      method: 'POST',
      url: `/api/work-topics/${topicId}/deliveries`,
      payload: body({ sourceWorkContentRef: 'work-found' }),
    });
    assert.equal(response.statusCode, 201);
    assert.deepEqual(savedInput, {
      contentBase64: 'aGk=',
      relativePath: 'saved.txt',
      sourceWorkContentRef: 'work-found',
      sourceThreadId: 'thread-src',
      sourceMessageId: 'message-src',
      sourceWorkOwnerRevision: 6,
    });
  });
});
