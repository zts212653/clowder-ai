import { createReadStream } from 'node:fs';
import {
  attachWorkTopicThreadSchema,
  bindWorkTopicDirectorySchema,
  createWorkTopicSchema,
  fromAttentionGroupSchema,
  listWorkTopicsQuerySchema,
  type SaveWorkTopicDeliveryInput,
  saveWorkTopicDeliverySchema,
  updateWorkTopicDirectorySchema,
  updateWorkTopicSchema,
  WORK_TOPIC_ERROR_CODES,
  type WorkTopicFromGroupPreview,
  type WorkTopicFromGroupResult,
  workTopicFilesQuerySchema,
} from '@cat-cafe/shared';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import { resolveThreadAttentionGroups } from '../domains/thread-navigation/thread-attention-group-metadata.js';
import type { TopicFileService } from '../domains/work-topics/topic-file-service.js';
import { isWorkTopicError } from '../domains/work-topics/work-topic-errors.js';
import type { WorkTopicService } from '../domains/work-topics/work-topic-service.js';
import { type DeliverySourceResolution, enrichDeliverySource } from '../domains/work-topics/work-topic-source-work.js';
import { WorkspaceSecurityError } from '../domains/workspace/workspace-security-error.js';
import { resolveUserId } from '../utils/request-identity.js';

export interface WorkTopicRoutesOptions {
  workTopicService: WorkTopicService;
  topicFileService: TopicFileService;
  threadStore: IThreadStore;
  /**
   * Resolve the source work behind a `sourceWorkContentRef` (owner-scoped).
   *
   * A save may name only the contentRef; the delivery card must still keep the
   * original conversation/message jump and the saved version, so the Host resolves
   * them from the topic's own collected works at save time.
   */
  resolveSourceWork?: (input: {
    userId: string;
    topicId: string;
    contentRef: string;
  }) => Promise<DeliverySourceResolution>;
}

/** Uniform failure body; caller assigns `reply.status(...)` inside `fail`. */
function fail(reply: FastifyReply, error: unknown): { error: string; code?: string; details?: unknown } {
  if (isWorkTopicError(error)) {
    reply.status(error.statusCode);
    return { error: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) };
  }
  if (error instanceof WorkspaceSecurityError) {
    reply.status(400);
    return { error: error.message, code: WORK_TOPIC_ERROR_CODES.INVALID_PATH };
  }
  throw error;
}

interface GroupPlan {
  readonly threads: WorkTopicFromGroupPreview['threads'];
  readonly skipped: WorkTopicFromGroupPreview['skipped'];
  /** Members not yet in any topic; only these are attached on confirm. */
  readonly attachable: string[];
}

/** Never silently steals a conversation that already belongs to another topic. */
async function planGroupUpgrade(threadStore: IThreadStore, threadIds: readonly string[]): Promise<GroupPlan> {
  const threads: Array<{ threadId: string; title: string }> = [];
  const skipped: Array<{ threadId: string; reason: 'already_in_topic'; currentTopicId: string }> = [];
  const attachable: string[] = [];
  for (const threadId of threadIds) {
    const thread = await threadStore.get(threadId);
    if (!thread) continue;
    threads.push({ threadId, title: thread.title ?? threadId });
    if (thread.workTopicId) skipped.push({ threadId, reason: 'already_in_topic', currentTopicId: thread.workTopicId });
    else attachable.push(threadId);
  }
  return { threads, skipped, attachable };
}

/**
 * WorkTopic REST surface (spec §9.1).
 *
 * Every handler resolves the authenticated user first; foreign topics answer
 * `404` through `requireTopic`, so existence is never probeable.
 */
export const workTopicRoutes: FastifyPluginAsync<WorkTopicRoutesOptions> = async (app, opts) => {
  const { workTopicService, topicFileService } = opts;

  const currentUser = (request: FastifyRequest): string =>
    resolveUserId(request, { defaultUserId: 'default-user' }) ?? 'default-user';

  app.get('/api/work-topics', async (request) => {
    const userId = currentUser(request);
    const parsed = listWorkTopicsQuerySchema.safeParse(request.query ?? {});
    const status = parsed.success ? (parsed.data.status ?? 'active') : 'active';
    return { topics: await workTopicService.listTopics(userId, { status }) };
  });

  app.post('/api/work-topics', async (request, reply) => {
    const parsed = createWorkTopicSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parsed.error.issues };
    }
    const userId = currentUser(request);
    try {
      const topic = await workTopicService.createTopic(userId, parsed.data);
      reply.status(201);
      return topic;
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/work-topics/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await workTopicService.getDetail(currentUser(request), id);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch('/api/work-topics/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = updateWorkTopicSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parsed.error.issues };
    }
    try {
      return await workTopicService.updateTopic(currentUser(request), id, parsed.data);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/work-topics/:id/directories', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = bindWorkTopicDirectorySchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parsed.error.issues };
    }
    try {
      const probe = await workTopicService.bindDirectory(currentUser(request), id, parsed.data);
      reply.status(201);
      return probe;
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch('/api/work-topics/:id/directories/:bindingId', async (request, reply) => {
    const { id, bindingId } = request.params as { id: string; bindingId: string };
    const parsed = updateWorkTopicDirectorySchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parsed.error.issues };
    }
    try {
      return await workTopicService.updateDirectory(currentUser(request), id, bindingId, parsed.data);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete('/api/work-topics/:id/directories/:bindingId', async (request, reply) => {
    const { id, bindingId } = request.params as { id: string; bindingId: string };
    try {
      await workTopicService.unbindDirectory(currentUser(request), id, bindingId);
      return { ok: true };
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/work-topics/:id/threads', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = attachWorkTopicThreadSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parsed.error.issues };
    }
    try {
      const result = await workTopicService.attachThread(currentUser(request), id, parsed.data.threadId, {
        confirmTransfer: parsed.data.confirmTransfer === true,
      });
      return { ok: true, ...result };
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete('/api/work-topics/:id/threads/:threadId', async (request, reply) => {
    const { id, threadId } = request.params as { id: string; threadId: string };
    try {
      await workTopicService.detachThread(currentUser(request), id, threadId);
      return { ok: true };
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** Upgrade an existing manual attention group into a work topic; members stay untouched. */
  app.post('/api/work-topics/from-attention-group', async (request, reply) => {
    const parsed = fromAttentionGroupSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parsed.error.issues };
    }
    const userId = currentUser(request);
    const groups = await resolveThreadAttentionGroups(opts.threadStore, userId);
    const group = groups.find((candidate) => candidate.id === parsed.data.groupId);
    if (!group) {
      reply.status(404);
      return { error: 'Attention group not found', code: WORK_TOPIC_ERROR_CODES.ATTENTION_GROUP_NOT_FOUND };
    }
    const threadIds = group.threadIds;
    const plan = await planGroupUpgrade(opts.threadStore, threadIds);
    if (parsed.data.dryRun) {
      const preview: WorkTopicFromGroupResult = {
        topic: null,
        preview: { groupId: group.id, threads: plan.threads, skipped: plan.skipped },
        attachedThreadIds: [],
      };
      return preview;
    }
    try {
      const topic = await workTopicService.createTopic(userId, {
        title: parsed.data.title,
        ...(parsed.data.objective ? { objective: parsed.data.objective } : {}),
      });
      const attachedThreadIds: string[] = [];
      for (const threadId of plan.attachable) {
        await workTopicService.registerThreadMembership({
          userId,
          topicId: topic.id,
          threadId,
          joinedAt: Date.now(),
        });
        attachedThreadIds.push(threadId);
      }
      reply.status(201);
      const result: WorkTopicFromGroupResult = {
        topic,
        preview: { groupId: group.id, threads: plan.threads, skipped: plan.skipped },
        attachedThreadIds,
      };
      return result;
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/work-topics/:id/files', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = workTopicFilesQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid query', details: parsed.error.issues };
    }
    try {
      return await topicFileService.listFiles(currentUser(request), id, parsed.data.path);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/work-topics/:id/files/content', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = workTopicFilesQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success || !parsed.data.path) {
      reply.status(400);
      return { error: 'A path query parameter is required' };
    }
    try {
      const file = await topicFileService.resolveFile(currentUser(request), id, parsed.data.path);
      reply.header('content-type', 'application/octet-stream');
      reply.header('content-length', String(file.size));
      return reply.send(createReadStream(file.path));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/work-topics/:id/deliveries', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const topic = await workTopicService.requireTopic(currentUser(request), id, { allowArchived: true });
      return { deliveries: await opts.topicFileService.listDeliveries(topic.id) };
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/work-topics/:id/deliveries', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = saveWorkTopicDeliverySchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parsed.error.issues };
    }
    const userId = currentUser(request);
    const input: SaveWorkTopicDeliveryInput = parsed.data;
    try {
      // Enrichment can fail (SOURCE_LOOKUP_INCOMPLETE); it stays inside the same
      // try so the route's uniform error mapping answers it.
      const enriched = await enrichDeliverySource(input, (contentRef) =>
        opts.resolveSourceWork
          ? opts.resolveSourceWork({ userId, topicId: id, contentRef })
          : Promise.resolve({ status: 'missing' as const }),
      );
      const result = await topicFileService.saveDelivery(userId, id, enriched);
      reply.status(result.replayed ? 200 : 201);
      return result;
    } catch (error) {
      return fail(reply, error);
    }
  });

  // Guard: a stray `/from-attention-group` lookup must not be read as a topic id.
  app.get('/api/work-topics/:id/threads', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const detail = await workTopicService.getDetail(currentUser(request), id);
      return { threadIds: detail.threadIds };
    } catch (error) {
      return fail(reply, error);
    }
  });
};
