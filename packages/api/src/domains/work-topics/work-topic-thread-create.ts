import type { WorkTopic, WorkTopicDirectoryBinding } from '@cat-cafe/shared';
import { WORK_TOPIC_ERROR_CODES } from '@cat-cafe/shared';
import type { IThreadStore, Thread } from '../cats/services/stores/ports/ThreadStore.js';
import type { IWorkTopicStore, WorkTopicThreadCreateTicket } from './store/WorkTopicStore.js';
import { checkStartThread, resolveBindingEffectivePath, type StartThreadCheck } from './work-topic-directory-probe.js';
import { WorkTopicError } from './work-topic-errors.js';
import type { WorkTopicService } from './work-topic-service.js';

export interface TopicThreadCreationInput {
  readonly userId: string;
  readonly workTopicId: string;
  readonly directoryBindingId?: string;
  /** Optional bare path; when present it must equal the resolved topic path. */
  readonly projectPath?: string;
  readonly idempotencyKey?: string;
}

export interface TopicThreadCreationPlan {
  readonly topic: WorkTopic;
  readonly projectPath: string;
  readonly bindingId: string | null;
  /** Present when an earlier identical request already created the thread. */
  readonly replay: WorkTopicThreadCreateTicket | null;
}

export interface TopicThreadCreationDeps {
  readonly service: WorkTopicService;
  readonly store: IWorkTopicStore;
  readonly checkStart?: (path: string) => Promise<StartThreadCheck>;
}

function unavailable(reason: string, path: string): WorkTopicError {
  return new WorkTopicError(
    WORK_TOPIC_ERROR_CODES.DIRECTORY_UNAVAILABLE,
    'The directory cannot be used to start a conversation',
    { path, reason },
  );
}

function replayFromTicket(
  topic: WorkTopic,
  input: TopicThreadCreationInput,
  ticket: WorkTopicThreadCreateTicket,
): TopicThreadCreationPlan {
  const conflicts =
    ticket.workTopicId !== topic.id ||
    (input.directoryBindingId !== undefined && input.directoryBindingId !== ticket.requestedBindingId) ||
    (input.projectPath !== undefined && input.projectPath !== ticket.resolvedProjectPath);
  if (conflicts) {
    throw new WorkTopicError(
      WORK_TOPIC_ERROR_CODES.IDEMPOTENCY_CONFLICT,
      'This idempotency key already created a different conversation',
      { threadId: ticket.threadId, workTopicId: ticket.workTopicId },
    );
  }
  return { topic, projectPath: ticket.resolvedProjectPath, bindingId: ticket.requestedBindingId, replay: ticket };
}

/** Resolve the binding's effective directory (root + validated subPath), then admit execution. */
async function startPathForBinding(
  binding: WorkTopicDirectoryBinding,
  checkStart: (path: string) => Promise<StartThreadCheck>,
): Promise<StartThreadCheck> {
  const effective = await resolveBindingEffectivePath(binding);
  if (!effective.ok) return { ok: false, reason: effective.reason };
  return checkStart(effective.path);
}

/** Priority 1 explicit binding -> priority 2 topic default -> priority 3 lazy topic dir. */
async function resolveProjectPath(
  topic: WorkTopic,
  input: TopicThreadCreationInput,
  deps: TopicThreadCreationDeps,
  checkStart: (path: string) => Promise<StartThreadCheck>,
): Promise<{ projectPath: string; bindingId: string | null }> {
  if (input.directoryBindingId) {
    const binding = await deps.store.getDirectory(topic.id, input.directoryBindingId);
    if (!binding) {
      throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.DIRECTORY_NOT_FOUND, 'Directory binding not found');
    }
    const start = await startPathForBinding(binding, checkStart);
    if (!start.ok) throw unavailable(start.reason, binding.canonicalPath);
    return { projectPath: start.path, bindingId: binding.bindingId };
  }
  if (!topic.defaultBindingId) {
    const ensured = await deps.service.ensureTopicDirectory(topic);
    return { projectPath: ensured.spec.canonicalPath, bindingId: null };
  }
  const binding = await deps.store.getDirectory(topic.id, topic.defaultBindingId);
  if (!binding) {
    throw new WorkTopicError(
      WORK_TOPIC_ERROR_CODES.DEFAULT_DIRECTORY_UNAVAILABLE,
      'The default directory of this work topic is no longer bound',
      { bindingId: topic.defaultBindingId },
    );
  }
  const start = await startPathForBinding(binding, checkStart);
  if (!start.ok) {
    throw new WorkTopicError(
      WORK_TOPIC_ERROR_CODES.DEFAULT_DIRECTORY_UNAVAILABLE,
      'The default directory of this work topic is unavailable',
      { bindingId: binding.bindingId, path: binding.canonicalPath, reason: start.reason },
    );
  }
  return { projectPath: start.path, bindingId: binding.bindingId };
}

/**
 * Three-level path resolution + idempotency precheck for `POST /api/threads`.
 *
 * Priority: explicit binding -> topic default binding -> lazily created topic
 * directory. A stale default binding fails loudly instead of silently falling
 * back, so a conversation never lands in a directory the user did not choose.
 */
export async function planThreadCreation(
  input: TopicThreadCreationInput,
  deps: TopicThreadCreationDeps,
): Promise<TopicThreadCreationPlan> {
  const checkStart = deps.checkStart ?? checkStartThread;
  const topic = await deps.service.requireTopic(input.userId, input.workTopicId);

  if (input.idempotencyKey) {
    const ticket = await deps.store.getThreadCreateTicket(input.userId, input.idempotencyKey);
    if (ticket) return replayFromTicket(topic, input, ticket);
  }

  const resolved = await resolveProjectPath(topic, input, deps, checkStart);
  if (input.projectPath !== undefined && input.projectPath !== resolved.projectPath) {
    throw new WorkTopicError(
      WORK_TOPIC_ERROR_CODES.INVALID_PATH,
      'projectPath conflicts with the directory resolved from this work topic',
      { requestedProjectPath: input.projectPath, resolvedProjectPath: resolved.projectPath },
    );
  }
  return { topic, projectPath: resolved.projectPath, bindingId: resolved.bindingId, replay: null };
}

export interface TopicThreadCreateDeps extends TopicThreadCreationDeps {
  readonly threadStore: IThreadStore;
}

export interface TopicThreadCreateInput extends TopicThreadCreationInput {
  readonly title?: string;
  readonly temporaryTitle?: string;
}

export type TopicThreadCreateOutcome =
  | { readonly kind: 'created'; readonly thread: Thread }
  | { readonly kind: 'replayed'; readonly thread: Thread }
  | { readonly kind: 'replay_unavailable' }
  | {
      readonly kind: 'path_conflict';
      readonly threadId: string;
      readonly projectPath: string;
      readonly expectedProjectPath: string;
    };

/** Admit the conversation (idempotent owned create or plain create) for a resolved plan. */
async function admitTopicThread(
  input: TopicThreadCreateInput,
  deps: TopicThreadCreateDeps,
  plan: TopicThreadCreationPlan,
): Promise<{ thread: Thread } | { replayUnavailable: true }> {
  try {
    if (input.idempotencyKey) {
      return {
        thread: await deps.threadStore.ensureOwnedThread({
          userId: input.userId,
          idempotencyKey: input.idempotencyKey,
          title: input.title ?? input.temporaryTitle ?? null,
          titleSource: input.title ? 'user' : 'temporary',
          participants: [],
          projectPath: plan.projectPath,
          workTopicId: plan.topic.id,
        }),
      };
    }
    const thread = await deps.threadStore.create(
      input.userId,
      input.title,
      plan.projectPath,
      undefined,
      undefined,
      undefined,
      { workTopicId: plan.topic.id },
    );
    if (!input.title && input.temporaryTitle) {
      await deps.threadStore.setAutomaticTitle(thread.id, input.temporaryTitle, 'temporary');
    }
    return { thread };
  } catch (error) {
    if ((error as { code?: unknown }).code === 'OWNER_ADMISSION_UNAVAILABLE') return { replayUnavailable: true };
    throw error;
  }
}

/**
 * Create (or replay) the conversation for a topic-thread request.
 *
 * Commit order is chosen for recoverability: create the conversation, persist the
 * idempotency ticket, then move membership. A crash or failure at any point leaves
 * enough durable evidence for the same key to finish the job instead of losing the
 * original directory decision:
 *
 * - ticket exists  -> replay the original thread and re-ensure membership;
 * - ticket missing but the thread was created by this same topic -> adopt the
 *   thread's frozen path (the first attempt's decision), then backfill the ticket.
 *
 * An idempotency key that points at a different topic, or at a thread that was not
 * created for this topic, is still a conflict.
 */
export async function createTopicThread(
  input: TopicThreadCreateInput,
  deps: TopicThreadCreateDeps,
): Promise<TopicThreadCreateOutcome> {
  const plan = await planThreadCreation(input, deps);
  if (plan.replay) {
    const existing = await deps.threadStore.get(plan.replay.threadId);
    if (!existing) return { kind: 'replay_unavailable' };
    // A previous attempt may have died before membership landed; add is idempotent.
    await deps.service.registerThreadMembership({
      userId: input.userId,
      topicId: plan.topic.id,
      threadId: existing.id,
      joinedAt: Date.now(),
    });
    return { kind: 'replayed', thread: existing };
  }

  const admitted = await admitTopicThread(input, deps, plan);
  if ('replayUnavailable' in admitted) return { kind: 'replay_unavailable' };
  const thread = admitted.thread;

  let resolvedProjectPath = plan.projectPath;
  let bindingId = plan.bindingId;
  const adopted = thread.projectPath !== plan.projectPath;
  if (adopted) {
    // Only a thread this topic created for the same idempotency key may be adopted.
    if (!input.idempotencyKey || thread.workTopicId !== plan.topic.id) {
      return {
        kind: 'path_conflict',
        threadId: thread.id,
        projectPath: thread.projectPath,
        expectedProjectPath: plan.projectPath,
      };
    }
    resolvedProjectPath = thread.projectPath;
    bindingId = input.directoryBindingId ?? null;
  }

  if (input.idempotencyKey) {
    await deps.store.putThreadCreateTicket(input.userId, input.idempotencyKey, {
      threadId: thread.id,
      workTopicId: plan.topic.id,
      requestedBindingId: bindingId,
      resolvedProjectPath,
    });
  }
  await deps.service.registerThreadMembership({
    userId: input.userId,
    topicId: plan.topic.id,
    threadId: thread.id,
    joinedAt: Date.now(),
  });
  return { kind: 'created', thread };
}
