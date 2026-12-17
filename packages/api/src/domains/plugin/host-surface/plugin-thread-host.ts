import { validateNewProjectPath } from '../../../utils/persistent-project-path.js';
import { getRichBlockBuffer } from '../../cats/services/agents/invocation/RichBlockBuffer.js';
import { contextEpochScopeKey } from '../../cats/services/session/context/ContextEpochOwner.js';
import { resolveThreadAccess } from '../../cats/services/session/thread-access-policy.js';
import type { IContextEpochStore } from '../../cats/services/stores/ports/ContextEpochStore.js';
import type { IInvocationRecordStore } from '../../cats/services/stores/ports/InvocationRecordStore.js';
import type { IThreadStore, Thread } from '../../cats/services/stores/ports/ThreadStore.js';
import type { ITurnExecutionStore } from '../../cats/services/stores/ports/TurnExecutionStore.js';
import { canAccessThread } from '../../guides/guide-state-access.js';
import { currentPluginCallContext } from '../carrier/plugin-call-context.js';
import { ExternalPluginRuntimeError } from '../external-runtime/types.js';
import {
  type PluginMessageNavigationRequest,
  type PluginMessageNavigationResult,
  readPluginMessageNavigation,
} from './conversation/plugin-message-navigation.js';
import {
  createPluginThreadHistory,
  type PluginThreadHistoryRequest,
  type PluginThreadHistoryResult,
  parsePluginThreadHistoryRequest,
} from './conversation/plugin-thread-history.js';
import {
  type PluginThreadTimelineRequest,
  type PluginThreadTimelineResult,
  readScopedPluginTimeline,
} from './conversation/plugin-thread-timeline.js';
import {
  boundedLimit,
  type PluginThreadCats,
  type PluginThreadMessage,
  type PluginThreadProjectionDeps,
  type PluginThreadSummary,
  projectionUnavailable,
  projectThread,
  projectThreadCats,
  projectThreadMessages,
  routableParticipantCatIds,
  validatePreferredCats,
} from './plugin-thread-projections.js';

export type { PluginThreadCats, PluginThreadMessage, PluginThreadSummary } from './plugin-thread-projections.js';

const MAX_THREAD_ID_LENGTH = 500;
const MAX_THREAD_TITLE_LENGTH = 200;
const MAX_THREAD_CANDIDATES = 5_000;
export interface PluginThreadListCursor {
  readonly lastActiveAt: number;
  readonly id: string;
}

export interface PluginThreadListOptions {
  readonly limit?: number;
  readonly before?: PluginThreadListCursor;
  /** Exact owner-visible candidates. This mode is complete for the supplied ids
   * and must not be combined with directory pagination. */
  readonly threadIds?: readonly string[];
  readonly includeStoredContext?: true;
}

export type PluginInvocationBinding = { kind: 'owned'; threadId: string } | { kind: 'foreign' | 'unverified' };
export interface PluginThreadInvocationSource {
  readonly invocations: Pick<IInvocationRecordStore, 'get'>;
  readonly turns: Pick<ITurnExecutionStore, 'get'>;
  readonly epochs?: Pick<IContextEpochStore, 'get'>;
}

export interface PluginThreadHost {
  get(threadId: string): Promise<PluginThreadSummary | null>;
  invocationBinding?(invocationId: string): Promise<PluginInvocationBinding>;
  activeInvocation?(): Promise<{ readonly contextEpoch: number; readonly richBlockKinds: readonly string[] } | null>;
  /** Live keyset pagination: pass the last row's coordinates; a short/empty page ends traversal. */
  list(options?: PluginThreadListOptions): Promise<readonly PluginThreadSummary[]>;
  readMessages(
    threadId: string,
    options: {
      readonly before?: { readonly timestamp: number; readonly id: string };
      readonly limit: number;
      readonly includeStoredContent?: true;
    },
  ): Promise<readonly PluginThreadMessage[]>;
  readonly scopedTimeline?: true;
  readonly historyVisibilityBatch?: true;
  history?(
    threadId: string,
    request: PluginThreadHistoryRequest | PluginThreadTimelineRequest | PluginMessageNavigationRequest,
  ): Promise<PluginThreadHistoryResult | PluginThreadTimelineResult | PluginMessageNavigationResult>;
  getCats(threadId: string): Promise<PluginThreadCats>;
  create(input: {
    readonly title: string;
    readonly parentThreadId?: string;
    readonly projectRef?: string;
    readonly participants?: readonly string[];
  }): Promise<PluginThreadSummary>;
  update(
    threadId: string,
    patch: { readonly title?: string; readonly preferredCats?: readonly string[] },
  ): Promise<PluginThreadSummary>;
  /**
   * Add the routable subset of `catIds`. Known-but-unavailable members are skipped
   * instead of failing the batch; an all-unavailable batch is an intentional
   * successful no-op. The returned summary is the thread state, not a per-id join
   * result, so callers must compare `getCats(threadId).notRoutable` with their
   * requested list before reporting every member as joined.
   */
  addParticipants(input: {
    readonly threadId: string;
    readonly catIds: readonly string[];
  }): Promise<PluginThreadSummary>;
}

export interface PluginThreadHostDeps extends PluginThreadProjectionDeps {
  readonly threadDeepLinkUrl: (threadId: string) => string;
  readonly pluginId: string;
  readonly ownerUserId: string;
  readonly projectPath: string;
  readonly threadStore: IThreadStore;
  readonly assertCurrent?: () => void;
  readonly pluginInstanceId?: string;
  readonly invocationSource?: PluginThreadInvocationSource;
}

export function createUnavailablePluginThreadHost(): PluginThreadHost {
  const unavailable = async (): Promise<never> => {
    throw new ExternalPluginRuntimeError('UNSUPPORTED_TRANSPORT', 'Host thread services are unavailable');
  };
  return {
    get: unavailable,
    list: unavailable,
    readMessages: unavailable,
    getCats: unavailable,
    create: unavailable,
    update: unavailable,
    addParticipants: unavailable,
  };
}

function boundedString(value: unknown, field: string, maximum: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maximum || value.trim() !== value) {
    throw new TypeError(`${field} must be 1..${maximum} non-whitespace-trimmed characters`);
  }
  return value;
}

function title(value: unknown): string {
  return boundedString(value, 'thread title', MAX_THREAD_TITLE_LENGTH);
}

function threadId(value: unknown): string {
  return boundedString(value, 'threadId', MAX_THREAD_ID_LENGTH);
}

function candidateThreadIds(value: readonly string[] | undefined): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_THREAD_CANDIDATES) {
    throw new TypeError(`threadIds must be an array with at most ${MAX_THREAD_CANDIDATES} entries`);
  }
  const ids = value.map((id) => threadId(id));
  if (new Set(ids).size !== ids.length) throw new TypeError('threadIds must not contain duplicates');
  return ids;
}

function listCursor(value: PluginThreadListCursor | undefined): PluginThreadListCursor | undefined {
  if (value === undefined) return undefined;
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => key !== 'lastActiveAt' && key !== 'id') ||
    !Number.isSafeInteger(value.lastActiveAt) ||
    value.lastActiveAt < 0
  )
    throw new TypeError('before must contain a non-negative activity timestamp and thread id');
  boundedString(value.id, 'before.id', MAX_THREAD_ID_LENGTH);
  return value;
}

type ThreadListRequest = (
  | { readonly kind: 'candidates'; readonly threadIds: readonly string[] }
  | { readonly kind: 'page'; readonly limit: number; readonly before?: PluginThreadListCursor }
) & { readonly includeStoredContext?: true };

function threadListRequest(value: unknown): ThreadListRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new TypeError('list options must be an object');
  if (
    Object.keys(value).some(
      (key) => key !== 'limit' && key !== 'before' && key !== 'threadIds' && key !== 'includeStoredContext',
    )
  )
    throw new TypeError('Unsupported thread list option');
  const options = value as PluginThreadListOptions;
  if (options.includeStoredContext !== undefined && options.includeStoredContext !== true)
    throw new TypeError('includeStoredContext must be true when specified');
  const context = options.includeStoredContext ? { includeStoredContext: true as const } : {};
  const threadIds = candidateThreadIds(options.threadIds);
  if (threadIds !== undefined) {
    if (options.limit !== undefined || options.before !== undefined)
      throw new TypeError('threadIds cannot be combined with limit or before');
    return { kind: 'candidates', threadIds, ...context };
  }
  const before = listCursor(options.before);
  return {
    kind: 'page',
    limit: boundedLimit(options.limit ?? 50, 50),
    ...context,
    ...(before ? { before } : {}),
  };
}

// One locale-independent ordering for both sorting and the exclusive cursor boundary.
function compareThreadPosition(a: PluginThreadListCursor, b: PluginThreadListCursor): number {
  return b.lastActiveAt - a.lastActiveAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

async function readOwnerThreadCandidates(input: PluginThreadHostDeps, threadIds: readonly string[], userId: string) {
  if (!input.threadStore.listCandidates) return projectionUnavailable();
  return input.threadStore.listCandidates(userId, threadIds);
}

/** Ordinary Host thread operations; business mappings belong to plugin storage. */
export function createPluginThreadHost(input: PluginThreadHostDeps): PluginThreadHost {
  const history = input.messageStore && createPluginThreadHistory(input.messageStore, input.ownerUserId);
  const { invocationSource, pluginInstanceId } = input;
  const summary = (thread: Thread) =>
    projectThread(thread, input.ownerUserId, input.backlogStore, input.threadDeepLinkUrl);
  const requireService = () => {
    input.assertCurrent?.();
  };

  const readThread = async (id: string): Promise<Thread | null> => {
    const thread = await input.threadStore.get(threadId(id));
    input.assertCurrent?.();
    return thread?.deletedAt ? null : thread;
  };
  const requireThread = async (id: string): Promise<Thread> => {
    const thread = await readThread(id);
    if (!thread) throw new ExternalPluginRuntimeError('DELIVERY_REJECTED', `thread ${id} does not exist`);
    return thread;
  };

  const historyAccess = async (id: string, kind: PluginThreadHistoryRequest['kind'], userId = input.ownerUserId) => {
    const thread = await readThread(id);
    if (thread && userId !== input.ownerUserId) {
      const access = await resolveThreadAccess({
        threadStore: input.threadStore,
        thread,
        userId,
        request: { resource: 'transcript', action: 'read' },
      });
      return access.status === 200 ? { id: thread.id, allowBody: true } : null;
    }
    if (thread && canAccessThread(thread, userId)) return { id: thread.id, allowBody: true };
    if (
      kind === 'inspect' &&
      thread?.createdBy === 'system' &&
      (await input.threadStore.list(userId)).some((candidate) => candidate.id === thread.id)
    ) {
      input.assertCurrent?.();
      return { id: thread.id, allowBody: false };
    }
    return null;
  };

  function requireStoredReadOwner(caller: ReturnType<typeof currentPluginCallContext>) {
    if (
      caller?.userId !== input.ownerUserId ||
      caller.catId !== 'user' ||
      caller.ownerAuthProvenance !== 'strict' ||
      (caller.conversationRead?.userId && caller.conversationRead.userId !== input.ownerUserId) ||
      caller.readOnlyOpening ||
      caller.publicReply
    )
      throw new ExternalPluginRuntimeError(
        'DELIVERY_REJECTED',
        'Stored thread context requires a current owner request',
      );
    return caller;
  }
  const epochs = invocationSource?.epochs;
  return {
    ...(epochs && pluginInstanceId
      ? {
          async activeInvocation() {
            requireService();
            const caller = currentPluginCallContext(pluginInstanceId);
            if (
              !caller ||
              caller.readOnlyOpening ||
              caller.catId === 'user' ||
              caller.explicitPostProducer ||
              caller.userId !== input.ownerUserId ||
              caller.ownerAuthProvenance !== 'strict' ||
              caller.conversationRead?.threadId !== caller.threadId
            )
              return null;
            await caller.assertCurrent();
            const context = await epochs.get(contextEpochScopeKey(caller));
            await caller.assertCurrent();
            input.assertCurrent?.();
            return context
              ? {
                  contextEpoch: context.contextEpoch,
                  richBlockKinds: getRichBlockBuffer().kinds(caller.threadId, caller.catId, caller.invocationId),
                }
              : null;
          },
        }
      : {}),
    ...(invocationSource && pluginInstanceId
      ? {
          async invocationBinding(id: string): Promise<PluginInvocationBinding> {
            requireService();
            const idRef = boundedString(id, 'invocationId', MAX_THREAD_ID_LENGTH);
            const caller = currentPluginCallContext(pluginInstanceId);
            const scope = caller?.conversationRead;
            const userId = scope?.userId ?? input.ownerUserId;
            if (!caller || caller.userId !== userId || caller.catId !== 'user') {
              throw new ExternalPluginRuntimeError('DELIVERY_REJECTED', 'invocation history requires owner scope');
            }
            await caller.assertCurrent();
            if (scope?.userId) {
              if (scope.threadId !== caller.threadId) return { kind: 'foreign' };
              const thread = await input.threadStore.get(caller.threadId);
              if (
                !thread ||
                thread.deletedAt ||
                (
                  await resolveThreadAccess({
                    threadStore: input.threadStore,
                    thread,
                    userId,
                    request: { resource: 'transcript', action: 'read' },
                  })
                ).status !== 200
              )
                return { kind: 'foreign' };
            }
            const record = await invocationSource.invocations.get(idRef);
            let result: PluginInvocationBinding;
            if (record) {
              result =
                record.userId === caller.userId ? { kind: 'owned', threadId: record.threadId } : { kind: 'foreign' };
            } else {
              const child = await invocationSource.turns.get(idRef);
              if (!child) result = { kind: 'unverified' };
              else if (child.userId !== caller.userId) result = { kind: 'foreign' };
              else {
                const parent = await invocationSource.invocations.get(child.parentInvocationId);
                result =
                  parent?.userId === caller.userId && parent.threadId === child.threadId
                    ? { kind: 'owned', threadId: child.threadId }
                    : { kind: 'unverified' };
              }
            }
            await caller.assertCurrent();
            requireService();
            return result.kind === 'owned' && scope?.userId && result.threadId !== scope.threadId
              ? { kind: 'foreign' }
              : result;
          },
        }
      : {}),
    ...(history
      ? {
          scopedTimeline: true as const,
          historyVisibility: true as const,
          historyVisibilityBatch: true as const,
          async history(id, request) {
            requireService();
            if (request?.kind === 'timeline') return readScopedPluginTimeline(threadId(id), request, input);
            if (request?.kind === 'navigation') return readPluginMessageNavigation(threadId(id), request, input);
            const query = parsePluginThreadHistoryRequest(request);
            const unavailable = () => {
              if (query.kind === 'inspect') return { kind: 'inspect', published: false, message: null } as const;
              if (query.kind === 'visibility') return { kind: 'visibility', states: {} } as const;
              throw new ExternalPluginRuntimeError('DELIVERY_REJECTED', 'thread history is unavailable');
            };
            const caller = currentPluginCallContext(pluginInstanceId);
            const includesQueuedOwner = query.kind === 'forward' && query.includeQueuedUserMessages;
            if (
              includesQueuedOwner &&
              (caller?.userId !== input.ownerUserId ||
                caller.threadId !== id ||
                caller.ownerAuthProvenance !== 'strict' ||
                caller.readOnlyOpening ||
                (caller.conversationRead?.threadId && caller.conversationRead.threadId !== id))
            )
              return unavailable();
            const visibilityCaller =
              query.kind === 'visibility' || (query.kind === 'inspect' && query.visibilityOnly) ? caller : undefined;
            if (
              visibilityCaller &&
              (visibilityCaller.userId !== input.ownerUserId ||
                visibilityCaller.catId !== 'user' ||
                visibilityCaller.ownerAuthProvenance !== 'strict' ||
                visibilityCaller.readOnlyOpening ||
                visibilityCaller.publicReply ||
                (visibilityCaller.conversationRead && visibilityCaller.conversationRead.threadId !== id))
            )
              return unavailable();
            const foreignCaller = caller && caller.userId !== input.ownerUserId ? caller : undefined;
            if (foreignCaller) {
              const grant = foreignCaller.conversationRead;
              if (
                query.kind !== 'inspect' ||
                query.visibilityOnly ||
                foreignCaller.catId === 'user' ||
                foreignCaller.ownerAuthProvenance !== 'strict' ||
                foreignCaller.readOnlyOpening ||
                foreignCaller.explicitPostProducer ||
                !foreignCaller.publicReply ||
                grant?.userId !== foreignCaller.userId ||
                (!grant.inspectOwnerHistory && grant.threadId !== id)
              )
                return unavailable();
            }
            const scopedCaller = includesQueuedOwner ? caller : (visibilityCaller ?? foreignCaller);
            await scopedCaller?.assertCurrent();
            const access = await historyAccess(id, query.kind, foreignCaller?.userId);
            if (!access) return unavailable();
            const result = await history(access.id, query, access.allowBody, foreignCaller?.userId);
            const current = await historyAccess(access.id, query.kind, foreignCaller?.userId);
            await scopedCaller?.assertCurrent();
            return !current || (access.allowBody && !current.allowBody) ? unavailable() : result;
          },
        }
      : {}),
    async list(options = {}) {
      requireService();
      const request = threadListRequest(options);
      const caller = currentPluginCallContext(pluginInstanceId);
      const scope = caller?.conversationRead;
      const userId = scope?.userId ?? input.ownerUserId;
      const include = request.includeStoredContext;
      const storedOwner = include ? requireStoredReadOwner(caller) : undefined;
      if (scope?.userId && caller?.userId !== userId) return [];
      if (scope?.userId || storedOwner) await caller?.assertCurrent();
      const scopedThread = scope?.userId || include ? scope?.threadId : undefined;
      const project = async (thread: Thread) => {
        const row =
          userId === input.ownerUserId
            ? await summary(thread)
            : await projectThread(thread, userId, input.backlogStore, input.threadDeepLinkUrl);
        if (!include || thread.createdBy !== userId) return row;
        return {
          ...row,
          storedContext: {
            participants: thread.participants.map(String),
            ...(thread.backlogItemId ? { backlogItemId: thread.backlogItemId } : {}),
            ...(thread.threadMemory?.summary ? { summary: thread.threadMemory.summary } : {}),
          },
        };
      };
      let accessible: readonly Thread[];
      if (request.kind === 'candidates') {
        const ids = scopedThread ? request.threadIds.filter((id) => id === scopedThread) : request.threadIds;
        if (!ids.length) return [];
        const candidates = await readOwnerThreadCandidates(input, ids, userId);
        accessible = [...candidates].sort(compareThreadPosition);
      } else {
        const visible = await input.threadStore.list(userId);
        accessible = [...visible]
          .sort(compareThreadPosition)
          .filter(
            (thread) =>
              !thread.deletedAt &&
              (!scopedThread || thread.id === scopedThread) &&
              (!request.before || compareThreadPosition(thread, request.before) > 0),
          )
          .slice(0, request.limit);
      }
      if (scope?.userId) await caller?.assertCurrent();
      const rows = await Promise.all(accessible.map(project));
      if (storedOwner) {
        await storedOwner.assertCurrent();
        requireService();
      }
      return rows;
    },
    async readMessages(id, options) {
      requireService();
      const thread = await requireThread(id);
      if (!options || typeof options !== 'object' || Array.isArray(options))
        throw new TypeError('message options must be an object');
      if (options.includeStoredContent !== undefined && options.includeStoredContent !== true)
        throw new TypeError('includeStoredContent must be true when specified');
      const storedOwner = options.includeStoredContent
        ? requireStoredReadOwner(currentPluginCallContext(pluginInstanceId))
        : undefined;
      if (storedOwner) {
        if (
          thread.createdBy !== storedOwner.userId ||
          (storedOwner.conversationRead?.threadId && storedOwner.conversationRead.threadId !== thread.id)
        )
          throw new ExternalPluginRuntimeError('DELIVERY_REJECTED', 'Stored messages require the exact owner thread');
        await storedOwner.assertCurrent();
      }
      const limit = boundedLimit(options.limit, 500);
      const before = options.before;
      if (
        before !== undefined &&
        (!before ||
          typeof before !== 'object' ||
          Array.isArray(before) ||
          Object.keys(before).some((key) => key !== 'timestamp' && key !== 'id') ||
          !Number.isSafeInteger(before.timestamp) ||
          before.timestamp < 0 ||
          typeof before.id !== 'string' ||
          !before.id ||
          before.id.length > 256 ||
          before.id !== before.id.trim())
      )
        throw new TypeError('before must contain a non-negative timeline timestamp and message id');
      if (!input.messageStore) return projectionUnavailable();
      const rows = await projectThreadMessages(input.messageStore, thread.id, input.ownerUserId, { ...options, limit });
      if (storedOwner) {
        const live = await requireThread(thread.id);
        if (live.createdBy !== storedOwner.userId)
          throw new ExternalPluginRuntimeError('DELIVERY_REJECTED', 'Stored messages require the exact owner thread');
        await storedOwner.assertCurrent();
        requireService();
      }
      return rows;
    },
    async getCats(id) {
      requireService();
      const thread = await requireThread(id);
      if (!input.cats) return projectionUnavailable();
      return projectThreadCats(input.cats, await input.threadStore.getParticipantsWithActivity(thread.id));
    },
    async get(id) {
      requireService();
      const thread = await readThread(id);
      return thread ? summary(thread) : null;
    },
    async create(value) {
      requireService();
      if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        Object.keys(value).some((key) => !['title', 'parentThreadId', 'projectRef', 'participants'].includes(key))
      )
        throw new TypeError('thread input must contain title, parentThreadId, projectRef or participants only');
      if (value.parentThreadId !== undefined && value.projectRef !== undefined)
        throw new TypeError('Select parentThreadId or projectRef, not both');
      const requestedTitle = title(value.title);
      const participants =
        value.participants === undefined ? [] : routableParticipantCatIds(value.participants, input.cats);
      const parent = value.parentThreadId === undefined ? undefined : await requireThread(value.parentThreadId);
      let project: string | undefined;
      if (value.projectRef !== undefined) {
        const selected = await validateNewProjectPath(
          boundedString(value.projectRef, 'projectRef', 4096),
          'projectRef must be an existing directory allowed by Host project policy',
        );
        if (!selected.ok) throw new TypeError(selected.error);
        project = selected.path;
      }
      input.assertCurrent?.();
      const thread = await input.threadStore.create(
        input.ownerUserId,
        requestedTitle,
        parent?.projectPath ?? project ?? input.projectPath,
        parent?.id,
      );
      if (participants.length) await input.threadStore.addParticipants(thread.id, participants);
      const stored = await input.threadStore.get(thread.id);
      if (!stored) throw new ExternalPluginRuntimeError('DELIVERY_REJECTED', 'created thread disappeared');
      return summary(stored);
    },
    async update(id, patch) {
      requireService();
      if (!patch || typeof patch !== 'object' || Array.isArray(patch))
        throw new TypeError('thread patch must be an object');
      const keys = Object.keys(patch);
      if (!keys.length || keys.some((key) => key !== 'title' && key !== 'preferredCats'))
        throw new TypeError('thread patch must contain title or preferredCats only');
      const owned = await requireThread(threadId(id));
      const nextTitle = Object.hasOwn(patch, 'title') ? title(patch.title) : undefined;
      const preferred = Object.hasOwn(patch, 'preferredCats')
        ? validatePreferredCats(patch.preferredCats, input.cats)
        : undefined;
      if (nextTitle !== undefined) await input.threadStore.updateTitle(owned.id, nextTitle);
      if (preferred !== undefined) await input.threadStore.updatePreferredCats(owned.id, preferred);
      const stored = await input.threadStore.get(owned.id);
      if (!stored)
        throw new ExternalPluginRuntimeError('DELIVERY_REJECTED', `thread ${owned.id} disappeared during update`);
      return summary(stored);
    },
    async addParticipants(value) {
      requireService();
      if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        Object.keys(value).some((key) => key !== 'threadId' && key !== 'catIds')
      )
        throw new TypeError('Expected threadId and catIds');
      const thread = await requireThread(value.threadId);
      const ids = routableParticipantCatIds(value.catIds, input.cats);
      const missing = ids.filter((id) => !thread.participants.includes(id));
      if (missing.length) await input.threadStore.addParticipants(thread.id, missing);
      return summary(await requireThread(thread.id));
    },
  };
}
