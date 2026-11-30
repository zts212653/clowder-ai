import type { WorkTopic, WorkTopicDirectoryBinding } from '@cat-cafe/shared';
import { WORK_TOPIC_ERROR_CODES } from '@cat-cafe/shared';
import { ownedThreadFromSeed } from '../cats/services/stores/ports/OwnedThreadSeed.js';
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
  /**
   * Set when the deterministic owned thread already exists for this key and was
   * created by this topic, but its ticket is missing (a first attempt failed
   * between thread creation and ticket persistence). Recovering from the thread
   * itself keeps a later directory change from turning the retry into a 404.
   */
  readonly recoveredThreadId?: string;
  /** The user moved the conversation out afterwards: recovery must not re-add it. */
  readonly recoveredDetached?: boolean;
}

export interface TopicThreadCreationDeps {
  readonly service: WorkTopicService;
  readonly store: IWorkTopicStore;
  readonly checkStart?: (path: string) => Promise<StartThreadCheck>;
  /** Needed to recover a partial commit from the deterministic owned thread id. */
  readonly threadStore?: IThreadStore;
}

function unavailable(reason: string, path: string): WorkTopicError {
  return new WorkTopicError(
    WORK_TOPIC_ERROR_CODES.DIRECTORY_UNAVAILABLE,
    'The directory cannot be used to start a conversation',
    { path, reason },
  );
}

/** Windows path comparisons are case-insensitive; the durable decision is a path. */
function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * Validate a retry against the directory decision the first attempt actually made.
 *
 * The durable decision is the resolved PATH, not a binding id: a key is allowed to
 * arrive with a different binding that still resolves to the same frozen directory,
 * and a binding that now resolves elsewhere is a conflict instead of a silent 200.
 */
async function assertRequestMatchesPath(
  topic: WorkTopic,
  input: TopicThreadCreationInput,
  deps: { store: IWorkTopicStore },
  resolvedProjectPath: string,
  context: { threadId: string; workTopicId: string },
  snapshot?: { requestedBindingId: string | null },
): Promise<void> {
  const conflict = () =>
    new WorkTopicError(
      WORK_TOPIC_ERROR_CODES.IDEMPOTENCY_CONFLICT,
      'This idempotency key already created a different conversation',
      context,
    );
  if (input.projectPath !== undefined && !samePath(input.projectPath, resolvedProjectPath)) throw conflict();
  if (input.directoryBindingId === undefined) return;
  // Compare the FIRST-REQUEST SNAPSHOT first: the same binding id is the same
  // request even after a reconnect moved that binding to another path (the
  // frozen path is the durable decision, the binding id is what was asked).
  if (snapshot?.requestedBindingId !== null && input.directoryBindingId === snapshot?.requestedBindingId) return;
  const binding = await deps.store.getDirectory(topic.id, input.directoryBindingId);
  if (!binding) throw conflict();
  const effective = await resolveBindingEffectivePath(binding);
  if (!effective.ok || !samePath(effective.path, resolvedProjectPath)) throw conflict();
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
async function planFromExistingRequest(
  input: TopicThreadCreationInput,
  deps: TopicThreadCreationDeps,
  topic: WorkTopic,
): Promise<TopicThreadCreationPlan | null> {
  if (!input.idempotencyKey) return null;
  const ticket = await deps.store.getThreadCreateTicket(input.userId, input.idempotencyKey);
  if (ticket) {
    if (ticket.workTopicId !== topic.id) {
      throw new WorkTopicError(
        WORK_TOPIC_ERROR_CODES.IDEMPOTENCY_CONFLICT,
        'This idempotency key already created a different conversation',
        { threadId: ticket.threadId, workTopicId: ticket.workTopicId },
      );
    }
    await assertRequestMatchesPath(
      topic,
      input,
      deps,
      ticket.resolvedProjectPath,
      { threadId: ticket.threadId, workTopicId: ticket.workTopicId },
      { requestedBindingId: ticket.requestedBindingId },
    );
    return { topic, projectPath: ticket.resolvedProjectPath, bindingId: ticket.requestedBindingId, replay: ticket };
  }

  // No ticket: the first attempt may have died after creating the conversation.
  // The deterministic owned-thread id is durable evidence, so recover without
  // resolving directories again; the thread also carries the first request's
  // binding id, so a reconnected binding still matches the same request.
  const ownedId = ownedThreadFromSeed({
    userId: input.userId,
    idempotencyKey: input.idempotencyKey,
    title: null,
    participants: [],
  }).id;
  const owned = deps.threadStore ? await deps.threadStore.get(ownedId) : null;
  if (!owned || owned.deletedAt) return null;
  // Identity comes from the immutable creation origin, never from the mutable
  // `workTopicId` (which a user move-out clears).
  const origin = owned.workTopicOriginId ?? owned.workTopicId ?? null;
  if (!origin) return null;
  if (origin !== topic.id) {
    throw new WorkTopicError(
      WORK_TOPIC_ERROR_CODES.IDEMPOTENCY_CONFLICT,
      'This idempotency key already created a conversation in another work topic',
      { threadId: owned.id, workTopicId: origin },
    );
  }
  await assertRequestMatchesPath(
    topic,
    input,
    deps,
    owned.projectPath,
    { threadId: owned.id, workTopicId: topic.id },
    { requestedBindingId: owned.workTopicBindingId ?? null },
  );
  return {
    topic,
    projectPath: owned.projectPath,
    bindingId: input.directoryBindingId ?? null,
    replay: null,
    recoveredThreadId: owned.id,
    ...(owned.workTopicId === topic.id ? {} : { recoveredDetached: true }),
  };
}

export async function planThreadCreation(
  input: TopicThreadCreationInput,
  deps: TopicThreadCreationDeps,
): Promise<TopicThreadCreationPlan> {
  const checkStart = deps.checkStart ?? checkStartThread;
  const topic = await deps.service.requireTopic(input.userId, input.workTopicId);
  const existing = await planFromExistingRequest(input, deps, topic);
  if (existing) return existing;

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
          workTopicOriginId: plan.topic.id,
          ...(plan.bindingId ? { workTopicBindingId: plan.bindingId } : {}),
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
      {
        workTopicId: plan.topic.id,
        workTopicOriginId: plan.topic.id,
        ...(plan.bindingId ? { workTopicBindingId: plan.bindingId } : {}),
      },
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

/** Persist the ticket; `state` decides whether a later replay may repair or is read-only. */
async function writeTicket(
  deps: TopicThreadCreateDeps,
  userId: string,
  idempotencyKey: string,
  ticket: WorkTopicThreadCreateTicket,
): Promise<boolean> {
  return deps.store.putThreadCreateTicket(userId, idempotencyKey, ticket);
}

/**
 * Create (or replay) the conversation for a topic-thread request.
 *
 * The ticket persists the original request AND its completion state:
 *
 * - `pending`  -> the first attempt stopped before membership committed; a retry
 *                 repairs membership and marks the ticket committed.
 * - `committed`-> replay is READ-ONLY. A later user action (moving the
 *                 conversation out of the topic, renaming, ...) is never undone.
 * - missing but the deterministic owned thread exists for this topic -> recover
 *                 from the thread, backfill a committed ticket, and never 404 just
 *                 because the original directory binding was removed meanwhile.
 *
 * An idempotency key that points at a different topic, or at a thread that was not
 * created for this topic, is still a conflict.
 */
export async function createTopicThread(
  input: TopicThreadCreateInput,
  deps: TopicThreadCreateDeps,
): Promise<TopicThreadCreateOutcome> {
  const plan = await planThreadCreation(input, deps);
  const replayed = (await replayTicket(input, deps, plan)) ?? (await recoverOwnedThread(input, deps, plan));
  if (replayed) return replayed;

  const admitted = await admitTopicThread(input, deps, plan);
  if ('replayUnavailable' in admitted) return { kind: 'replay_unavailable' };
  const thread = admitted.thread;
  const frozen = resolveAdoptedPath(input, plan, thread);
  if ('conflict' in frozen) return frozen.conflict;
  return commitCreatedThread(input, deps, plan, thread, frozen);
}

/**
 * A thread this topic created for the same key may already carry the frozen path
 * of an earlier attempt; anything else is a genuine path conflict.
 */
function resolveAdoptedPath(
  input: TopicThreadCreateInput,
  plan: TopicThreadCreationPlan,
  thread: Thread,
): { resolvedProjectPath: string; bindingId: string | null } | { conflict: TopicThreadCreateOutcome } {
  if (thread.projectPath === plan.projectPath) {
    return { resolvedProjectPath: plan.projectPath, bindingId: plan.bindingId };
  }
  if (!input.idempotencyKey || thread.workTopicId !== plan.topic.id) {
    return {
      conflict: {
        kind: 'path_conflict',
        threadId: thread.id,
        projectPath: thread.projectPath,
        expectedProjectPath: plan.projectPath,
      },
    };
  }
  return { resolvedProjectPath: thread.projectPath, bindingId: input.directoryBindingId ?? null };
}

/** Persist `pending`, then commit membership + `committed` in ONE store change. */
async function commitCreatedThread(
  input: TopicThreadCreateInput,
  deps: TopicThreadCreateDeps,
  plan: TopicThreadCreationPlan,
  thread: Thread,
  frozen: { resolvedProjectPath: string; bindingId: string | null },
): Promise<TopicThreadCreateOutcome> {
  const ticket: WorkTopicThreadCreateTicket = {
    threadId: thread.id,
    workTopicId: plan.topic.id,
    requestedBindingId: frozen.bindingId,
    resolvedProjectPath: frozen.resolvedProjectPath,
    state: 'pending',
    requestedTitle: input.title ?? null,
  };
  if (input.idempotencyKey) {
    const wrote = await writeTicket(deps, input.userId, input.idempotencyKey, ticket);
    if (!wrote) {
      // A concurrent request already committed this key: never reopen it.
      const committed = await deps.store.getThreadCreateTicket(input.userId, input.idempotencyKey);
      if (committed?.threadId === thread.id) return { kind: 'replayed', thread };
      throw new WorkTopicError(
        WORK_TOPIC_ERROR_CODES.IDEMPOTENCY_CONFLICT,
        'This idempotency key already created a different conversation',
        { threadId: committed?.threadId ?? null, workTopicId: plan.topic.id },
      );
    }
  }
  const membership = await deps.service.registerThreadMembership({
    userId: input.userId,
    topicId: plan.topic.id,
    threadId: thread.id,
    joinedAt: Date.now(),
    ...(input.idempotencyKey
      ? {
          commitTicket: {
            userId: input.userId,
            idempotencyKey: input.idempotencyKey,
            ticket: { ...ticket, state: 'committed' as const },
          },
        }
      : {}),
  });
  // A committed ticket is final: the store skipped the member write, so this is
  // a replay of a completed request, not a fresh membership.
  if (membership.ok && membership.ticketAlreadyCommitted) return { kind: 'replayed', thread };
  return { kind: 'created', thread };
}
/** Replay an existing ticket: pending repairs membership, committed is read-only. */
async function replayTicket(
  input: TopicThreadCreateInput,
  deps: TopicThreadCreateDeps,
  plan: TopicThreadCreationPlan,
): Promise<TopicThreadCreateOutcome | null> {
  if (!plan.replay) return null;
  const existing = await deps.threadStore.get(plan.replay.threadId);
  if (!existing) return { kind: 'replay_unavailable' };
  if (plan.replay.state !== 'pending') return { kind: 'replayed', thread: existing };
  await deps.service.registerThreadMembership({
    userId: input.userId,
    topicId: plan.topic.id,
    threadId: existing.id,
    joinedAt: Date.now(),
    ...(input.idempotencyKey
      ? {
          commitTicket: {
            userId: input.userId,
            idempotencyKey: input.idempotencyKey,
            ticket: { ...plan.replay, state: 'committed' as const },
          },
        }
      : {}),
  });
  return { kind: 'replayed', thread: existing };
}

/** Finish a first attempt that died before its ticket was persisted. */
async function recoverOwnedThread(
  input: TopicThreadCreateInput,
  deps: TopicThreadCreateDeps,
  plan: TopicThreadCreationPlan,
): Promise<TopicThreadCreateOutcome | null> {
  if (!plan.recoveredThreadId) return null;
  const existing = await deps.threadStore.get(plan.recoveredThreadId);
  if (!existing) return { kind: 'replay_unavailable' };
  if (plan.recoveredDetached) {
    // The user moved it out after the first attempt died: keep that decision and
    // only make the ticket final so later retries stay read-only.
    if (input.idempotencyKey) {
      await writeTicket(deps, input.userId, input.idempotencyKey, {
        threadId: existing.id,
        workTopicId: plan.topic.id,
        requestedBindingId: existing.workTopicBindingId ?? plan.bindingId,
        resolvedProjectPath: existing.projectPath,
        state: 'committed',
        requestedTitle: input.title ?? null,
      }).catch(() => false);
    }
    return { kind: 'replayed', thread: existing };
  }
  await deps.service.registerThreadMembership({
    userId: input.userId,
    topicId: plan.topic.id,
    threadId: existing.id,
    joinedAt: Date.now(),
    ...(input.idempotencyKey
      ? {
          commitTicket: {
            userId: input.userId,
            idempotencyKey: input.idempotencyKey,
            ticket: {
              threadId: existing.id,
              workTopicId: plan.topic.id,
              requestedBindingId: plan.bindingId,
              resolvedProjectPath: existing.projectPath,
              state: 'committed' as const,
              requestedTitle: input.title ?? null,
            },
          },
        }
      : {}),
  });
  return { kind: 'replayed', thread: existing };
}
