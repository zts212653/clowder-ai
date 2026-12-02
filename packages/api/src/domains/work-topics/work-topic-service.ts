import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import type {
  WorkTopic,
  WorkTopicAgentContext,
  WorkTopicDetailResponse,
  WorkTopicDirectoryBinding,
  WorkTopicDirectoryProbe,
  WorkTopicDirectorySpec,
  WorkTopicStatus,
  WorkTopicSummary,
} from '@cat-cafe/shared';
import { WORK_TOPIC_ERROR_CODES, WORK_TOPIC_MAX_DIRECTORIES, WORK_TOPIC_MAX_MEMBERS } from '@cat-cafe/shared';
import type { IThreadStore, Thread } from '../cats/services/stores/ports/ThreadStore.js';
import type {
  IWorkTopicStore,
  MemberMutationResult,
  WorkTopicStoreListOptions,
  WorkTopicTicketCommit,
} from './store/WorkTopicStore.js';
import { buildAgentContextSnapshot } from './work-topic-agent-context.js';
import {
  defaultWorkspaceRoot,
  describeTopicDirectory,
  ensureTopicDirectory as materializeTopicDirectory,
  type TopicWorkspaceRootResolver,
} from './work-topic-directory.js';
import {
  probeDirectoryBinding,
  resolveBindingEffectivePath,
  type WorkTopicProbeDeps,
} from './work-topic-directory-probe.js';
import { topicNotFound, WorkTopicError } from './work-topic-errors.js';
import { resolveContextWorkingDirectory } from './work-topic-working-directory.js';

export interface WorkTopicServiceDeps {
  readonly store: IWorkTopicStore;
  readonly threadStore: IThreadStore;
  readonly now?: () => number;
  readonly idFactory?: (prefix: string) => string;
  readonly resolveWorkspaceRoot?: TopicWorkspaceRootResolver;
  readonly probeDeps?: WorkTopicProbeDeps;
}

/**
 * WorkTopic domain service: ownership, directory bindings, membership and the
 * read-only agent snapshot. Persistence goes through `IWorkTopicStore` only;
 * this class never touches F063 linked roots or conversation `projectPath`.
 */
export class WorkTopicService {
  private readonly store: IWorkTopicStore;
  private readonly threadStore: IThreadStore;
  private readonly now: () => number;
  private readonly idFactory: (prefix: string) => string;
  private readonly resolveWorkspaceRoot: TopicWorkspaceRootResolver;
  private readonly probeDeps?: WorkTopicProbeDeps;

  constructor(deps: WorkTopicServiceDeps) {
    this.store = deps.store;
    this.threadStore = deps.threadStore;
    this.now = deps.now ?? (() => Date.now());
    this.idFactory = deps.idFactory ?? ((prefix) => `${prefix}_${randomUUID()}`);
    this.resolveWorkspaceRoot = deps.resolveWorkspaceRoot ?? defaultWorkspaceRoot;
    this.probeDeps = deps.probeDeps;
  }

  // -------------------------------------------------------------------------
  // Topic records
  // -------------------------------------------------------------------------

  async createTopic(
    userId: string,
    input: { title: string; objective?: string; directories?: readonly { path: string; label?: string }[] },
  ): Promise<WorkTopic> {
    const at = this.now();
    const topic: WorkTopic = {
      id: this.idFactory('wtopic'),
      ownerUserId: userId,
      title: input.title,
      ...(input.objective ? { objective: input.objective } : {}),
      status: 'active',
      membershipVersion: 0,
      createdAt: at,
      updatedAt: at,
    };
    await this.store.createTopic(topic);
    for (const directory of input.directories ?? []) await this.bindDirectory(userId, topic.id, directory);
    return (await this.store.getTopic(topic.id)) ?? topic;
  }

  async listTopics(userId: string, options?: WorkTopicStoreListOptions): Promise<WorkTopicSummary[]> {
    const topics = await this.store.listTopics(userId, options);
    const summaries: WorkTopicSummary[] = [];
    for (const topic of topics) {
      const [threadIds, directories] = await Promise.all([
        this.store.listMembers(userId, topic.id),
        this.store.listDirectories(topic.id),
      ]);
      summaries.push({ topic, threadCount: threadIds.length, directoryCount: directories.length });
    }
    return summaries;
  }

  /** Owner-only; a foreign or unknown id answers the same 404 so existence is not probeable. */
  async requireTopic(userId: string, topicId: string, options?: { allowArchived?: boolean }): Promise<WorkTopic> {
    const topic = await this.store.getTopic(topicId);
    if (!topic || topic.ownerUserId !== userId) throw topicNotFound();
    if (topic.status === 'archived' && !options?.allowArchived) {
      throw new WorkTopicError(
        WORK_TOPIC_ERROR_CODES.TOPIC_ARCHIVED,
        'Work topic is archived; restore it before making changes',
      );
    }
    return topic;
  }

  async getDetail(userId: string, topicId: string): Promise<WorkTopicDetailResponse> {
    const topic = await this.requireTopic(userId, topicId, { allowArchived: true });
    const [bindings, threadIds] = await Promise.all([
      this.store.listDirectories(topic.id),
      this.store.listMembers(userId, topic.id),
    ]);
    const directories = await Promise.all(
      bindings.map((binding) => this.probe(binding, topic.defaultBindingId === binding.bindingId)),
    );
    return {
      topic,
      directories,
      threadIds,
      topicDirectory: await describeTopicDirectory(topic, this.resolveWorkspaceRoot),
    };
  }

  async updateTopic(
    userId: string,
    topicId: string,
    patch: { title?: string; objective?: string | null; defaultBindingId?: string | null; status?: WorkTopicStatus },
  ): Promise<WorkTopic> {
    const topic = await this.requireTopic(userId, topicId, { allowArchived: true });
    if (patch.defaultBindingId) {
      const binding = await this.store.getDirectory(topic.id, patch.defaultBindingId);
      if (!binding) {
        throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.DIRECTORY_NOT_FOUND, 'Directory binding not found');
      }
    }
    const at = this.now();
    const archived = (patch.status ?? topic.status) === 'archived';
    const merged: WorkTopic = {
      ...topic,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.objective !== undefined ? { objective: patch.objective ?? undefined } : {}),
      ...(patch.defaultBindingId !== undefined ? { defaultBindingId: patch.defaultBindingId } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      archivedAt: archived ? (topic.archivedAt ?? at) : null,
      updatedAt: at,
    };
    await this.store.saveTopic(merged);
    return (await this.store.getTopic(topic.id)) ?? merged;
  }

  // -------------------------------------------------------------------------
  // Directory bindings
  // -------------------------------------------------------------------------

  private async probe(binding: WorkTopicDirectoryBinding, isDefault: boolean): Promise<WorkTopicDirectoryProbe> {
    return probeDirectoryBinding({
      binding,
      isDefaultForNewThreads: isDefault,
      ...(this.probeDeps ? { deps: this.probeDeps } : {}),
    });
  }

  /** realpath + directory check; the stored `canonicalPath` is deduplicated per topic. */
  private async resolveAbsoluteDirectory(rawPath: string): Promise<string> {
    let canonical: string;
    try {
      canonical = await realpath(rawPath);
    } catch {
      throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.INVALID_PATH, 'Path does not exist or is not accessible');
    }
    const effective = await resolveBindingEffectivePath({
      bindingId: 'probe',
      topicId: 'probe',
      label: 'probe',
      canonicalPath: canonical,
      createdAt: 0,
      updatedAt: 0,
    });
    if (!effective.ok) {
      throw new WorkTopicError(
        WORK_TOPIC_ERROR_CODES.INVALID_PATH,
        effective.reason === 'not_directory' ? 'Path is not a directory' : 'Path is not an accessible directory',
      );
    }
    return canonical;
  }

  /** Binding an existing directory never creates a global linked root. */
  async bindDirectory(
    userId: string,
    topicId: string,
    input: { path: string; label?: string; subPath?: string },
  ): Promise<WorkTopicDirectoryProbe> {
    const topic = await this.requireTopic(userId, topicId);
    const bindings = await this.store.listDirectories(topic.id);
    if (bindings.length >= WORK_TOPIC_MAX_DIRECTORIES) {
      throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.MEMBERSHIP_LIMIT, 'Directory binding limit reached');
    }
    const canonicalPath = await this.resolveAbsoluteDirectory(input.path);
    const duplicate = bindings.find((binding) => binding.canonicalPath === canonicalPath);
    if (duplicate) {
      throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.DIRECTORY_DUPLICATE, 'Directory is already bound to this topic', {
        existingBindingId: duplicate.bindingId,
      });
    }
    const at = this.now();
    const binding: WorkTopicDirectoryBinding = {
      bindingId: this.idFactory('wtbind'),
      topicId: topic.id,
      label: input.label ?? canonicalPath.split(/[\\/]/).filter(Boolean).pop() ?? canonicalPath,
      canonicalPath,
      ...(input.subPath ? { subPath: input.subPath } : {}),
      createdAt: at,
      updatedAt: at,
    };
    await this.store.putDirectory(binding);
    await this.store.saveTopic({ ...topic, updatedAt: at });
    return this.probe(binding, topic.defaultBindingId === binding.bindingId);
  }

  /** Reconnect/rename keeps the same `bindingId`; the old path is never deleted. */
  async updateDirectory(
    userId: string,
    topicId: string,
    bindingId: string,
    input: { path?: string; label?: string; subPath?: string | null },
  ): Promise<WorkTopicDirectoryProbe> {
    const topic = await this.requireTopic(userId, topicId);
    const binding = await this.store.getDirectory(topic.id, bindingId);
    if (!binding) throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.DIRECTORY_NOT_FOUND, 'Directory binding not found');
    const canonicalPath =
      input.path === undefined ? binding.canonicalPath : await this.resolveAbsoluteDirectory(input.path);
    if (canonicalPath !== binding.canonicalPath) {
      const duplicate = (await this.store.listDirectories(topic.id)).find(
        (candidate) => candidate.bindingId !== bindingId && candidate.canonicalPath === canonicalPath,
      );
      if (duplicate) {
        throw new WorkTopicError(
          WORK_TOPIC_ERROR_CODES.DIRECTORY_DUPLICATE,
          'Directory is already bound to this topic',
          { existingBindingId: duplicate.bindingId },
        );
      }
    }
    const subPath = input.subPath === undefined ? binding.subPath : (input.subPath ?? undefined);
    const next: WorkTopicDirectoryBinding = {
      bindingId: binding.bindingId,
      topicId: binding.topicId,
      label: input.label ?? binding.label,
      canonicalPath,
      ...(subPath ? { subPath } : {}),
      ...(binding.workspaceRootId ? { workspaceRootId: binding.workspaceRootId } : {}),
      createdAt: binding.createdAt,
      updatedAt: this.now(),
    };
    await this.store.putDirectory(next);
    return this.probe(next, topic.defaultBindingId === next.bindingId);
  }

  /** Removing a binding never deletes files, linked roots, or other topics. */
  async unbindDirectory(userId: string, topicId: string, bindingId: string): Promise<void> {
    const topic = await this.requireTopic(userId, topicId, { allowArchived: true });
    const removed = await this.store.deleteDirectory(topic.id, bindingId);
    if (!removed) throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.DIRECTORY_NOT_FOUND, 'Directory binding not found');
    if (topic.defaultBindingId === bindingId) {
      await this.store.saveTopic({ ...topic, defaultBindingId: null, updatedAt: this.now() });
    }
  }

  // -------------------------------------------------------------------------
  // Membership
  // -------------------------------------------------------------------------

  async attachThread(
    userId: string,
    topicId: string,
    threadId: string,
    options?: { confirmTransfer?: boolean },
  ): Promise<{ topicId: string; previousTopicId: string | null }> {
    const topic = await this.requireTopic(userId, topicId);
    const thread = await this.threadStore.get(threadId);
    if (!thread || thread.deletedAt || thread.createdBy !== userId) {
      throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.THREAD_NOT_FOUND, 'Conversation not found');
    }
    const previousTopicId = thread.workTopicId ?? null;
    if (previousTopicId === topic.id) return { topicId: topic.id, previousTopicId };
    if (previousTopicId && !options?.confirmTransfer) {
      const previous = await this.store.getTopic(previousTopicId);
      throw new WorkTopicError(
        WORK_TOPIC_ERROR_CODES.TRANSFER_CONFIRMATION_REQUIRED,
        'Conversation already belongs to another work topic',
        {
          threadId,
          fromTopicId: previousTopicId,
          fromTopicTitle: previous?.title ?? previousTopicId,
          toTopicId: topic.id,
        },
      );
    }
    const members = await this.store.listMembers(userId, topic.id);
    if (!members.includes(threadId) && members.length >= WORK_TOPIC_MAX_MEMBERS) {
      throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.MEMBERSHIP_LIMIT, 'Work topic member limit reached');
    }
    // One atomic change moves membership, version and the reverse projection.
    const previousTopic = previousTopicId ? await this.store.getTopic(previousTopicId) : null;
    const result = previousTopicId
      ? await this.store.transferMember({
          userId,
          threadId,
          fromTopicId: previousTopicId,
          toTopicId: topic.id,
          at: this.now(),
        })
      : await this.store.mutateMember({ userId, topicId: topic.id, threadId, at: this.now(), mode: 'add' });
    await this.applyProjection(threadId, topic.id, result, previousTopic ? 'transfer' : 'add');
    return { topicId: topic.id, previousTopicId };
  }

  async detachThread(userId: string, topicId: string, threadId: string): Promise<void> {
    const topic = await this.requireTopic(userId, topicId, { allowArchived: true });
    const thread = await this.threadStore.get(threadId);
    if (!thread || thread.createdBy !== userId) {
      throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.THREAD_NOT_FOUND, 'Conversation not found');
    }
    const result = await this.store.mutateMember({
      userId,
      topicId: topic.id,
      threadId,
      at: this.now(),
      mode: 'remove',
    });
    await this.applyProjection(threadId, topic.id, result, 'remove');
  }

  /** Adds topic membership and the reverse `Thread.workTopicId` projection together. */
  async registerThreadMembership(input: {
    userId: string;
    topicId: string;
    threadId: string;
    joinedAt: number;
    /** When given, the creation ticket is committed in the same store change. */
    commitTicket?: WorkTopicTicketCommit;
  }): Promise<MemberMutationResult> {
    const result = await this.store.mutateMember({
      userId: input.userId,
      topicId: input.topicId,
      threadId: input.threadId,
      at: input.joinedAt,
      mode: 'add',
      ...(input.commitTicket ? { commitTicket: input.commitTicket } : {}),
    });
    await this.applyProjection(input.threadId, input.topicId, result, 'add');
    return result;
  }

  /**
   * Apply the reverse projection only for stores that do not own it.
   *
   * `RedisWorkTopicStore` writes `Thread.workTopicId` inside the same Lua change,
   * so this method is a no-op there; the memory port is test-only and cannot be
   * atomic across two in-memory stores.
   */
  private async applyProjection(
    threadId: string,
    topicId: string,
    result: MemberMutationResult,
    operation: 'add' | 'remove' | 'transfer',
  ): Promise<void> {
    if (!result.ok) {
      if (result.reason === 'topic_missing') throw topicNotFound();
      if (result.reason === 'thread_missing') {
        throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.THREAD_NOT_FOUND, 'Conversation not found', { threadId });
      }
      if (result.reason === 'transfer_stale') {
        // The conversation moved between the read and the write (or a parallel
        // transfer won): fail closed instead of creating a second ownership.
        throw new WorkTopicError(
          WORK_TOPIC_ERROR_CODES.THREAD_ALREADY_IN_TOPIC,
          'Conversation is no longer in the expected work topic',
          { threadId, topicId, currentTopicId: result.currentTopicId ?? null },
        );
      }
      throw new WorkTopicError(
        WORK_TOPIC_ERROR_CODES.THREAD_ALREADY_IN_TOPIC,
        'Conversation belongs to another work topic',
        { threadId, topicId, currentTopicId: result.currentTopicId ?? null },
      );
    }
    if (this.store.ownsThreadProjection) return;
    await this.threadStore.updateWorkTopicId(threadId, operation === 'remove' ? null : topicId);
  }

  // -------------------------------------------------------------------------
  // Topic-private directory + agent context
  // -------------------------------------------------------------------------

  async ensureTopicDirectory(topic: WorkTopic): Promise<{ topic: WorkTopic; spec: WorkTopicDirectorySpec }> {
    const ensured = await materializeTopicDirectory(topic, this.resolveWorkspaceRoot, this.now);
    if (ensured.topic !== topic) await this.store.saveTopic(ensured.topic);
    return ensured;
  }

  /**
   * Read-only snapshot; `null` means "inject nothing" (ungrouped/archived/foreign).
   *
   * `options.frozenWorkingDirectory` is the value the provider launch actually
   * froze. When the caller supplies it (even `null`) this method never re-derives
   * a cwd, so the prompt cannot disagree with the process it describes.
   */
  async buildAgentContext(
    userId: string,
    thread: Pick<
      Thread,
      'id' | 'workTopicId' | 'createdBy' | 'projectPath' | 'systemKind' | 'deletedAt' | 'bootcampState'
    >,
    options?: { readonly frozenWorkingDirectory?: string | null },
  ): Promise<WorkTopicAgentContext | null> {
    const topicId = thread.workTopicId;
    if (!topicId || thread.createdBy !== userId) return null;
    const topic = await this.store.getTopic(topicId);
    if (!topic || topic.ownerUserId !== userId || topic.status !== 'active') return null;
    const bindings = await this.store.listDirectories(topic.id);
    const currentThreadWorkingDirectory =
      options && 'frozenWorkingDirectory' in options
        ? (options.frozenWorkingDirectory ?? null)
        : await resolveContextWorkingDirectory(userId, thread);
    return buildAgentContextSnapshot({
      topic,
      bindings,
      currentThreadWorkingDirectory,
    });
  }
}
