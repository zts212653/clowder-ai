import { createHash } from 'node:crypto';
import type { GlobalArtifactDTO, GlobalArtifactsResponse, ThreadArtifactDTO, WorkTypeFilter } from '@cat-cafe/shared';
import {
  mergeOrderedWorks,
  orderedArtifactChunk,
  startOrderedWorks,
} from '../domains/cats/services/agents/routing/global-works-order.js';
import { WorksPageError } from '../domains/cats/services/agents/routing/global-works-page.js';
import type {
  MessagePosition,
  WorkChunk,
  WorkRow,
} from '../domains/cats/services/agents/routing/global-works-stream.js';
import type { ArtifactReadMeasure } from '../domains/cats/services/agents/routing/thread-artifact-read-diagnostics.js';
import { aggregateProjectedThreadArtifacts } from '../domains/cats/services/agents/routing/thread-artifacts-aggregator.js';
import { threadWorksPrs } from '../domains/cats/services/agents/routing/thread-works-prs.js';
import type { IMessageStore, StoredMessage } from '../domains/cats/services/stores/ports/MessageStore.js';
import type { ITaskStore } from '../domains/cats/services/stores/ports/TaskStore.js';
import { TaskPageCursorExpiredError } from '../domains/cats/services/stores/ports/TaskStoreContract.js';
import {
  type IndependentWorkCataloguePort,
  withIndependentWorksRead,
} from '../domains/collaborative-content/works/catalogue.js';
import type { WorkCatalogueReadObserver } from '../domains/collaborative-content/works/catalogue-read-timing.js';

const empty = { rows: [], tail: null };

export async function readOrderedWorksView(input: {
  userId: string;
  cursor?: string;
  refresh?: string;
  filter: WorkTypeFilter;
  home: boolean;
  store: IMessageStore;
  threads: ReadonlyMap<string, string>;
  ownedThreads: ReadonlySet<string>;
  tasks: ITaskStore;
  independent?: IndependentWorkCataloguePort;
  measure?: ArtifactReadMeasure;
  recordWorkRead?: WorkCatalogueReadObserver;
  accepted(threadId: string, messages: readonly StoredMessage[]): Promise<ThreadArtifactDTO[]>;
  project(artifacts: GlobalArtifactDTO[]): Promise<Pick<GlobalArtifactsResponse, 'artifacts' | 'workLineage'>>;
}) {
  const measure: ArtifactReadMeasure = input.measure ?? (async (_stage, read) => read());
  const ordered = startOrderedWorks(input);
  const { state, limit } = ordered;
  const { tracked: trackedPosition, workTasks: workTasksPosition } = state;
  const includeTasks = !input.home && (input.filter === 'all' || input.filter === 'codepr');
  const [messages, tracked, workTasks] = await Promise.all([
    ordered.messages,
    includeTasks && trackedPosition !== null
      ? measure('trackedTasks', () =>
          readOrderedPullRequests(input, 'pr_tracking', state.startedAt, trackedPosition, limit),
        )
      : empty,
    includeTasks && workTasksPosition !== null
      ? measure('workTasks', () => readOrderedPullRequests(input, 'work', state.startedAt, workTasksPosition, limit))
      : empty,
  ]);
  const finish = async (saved: ReturnType<typeof orderedArtifactChunk>, incomplete?: boolean) => {
    const page = mergeOrderedWorks(
      ordered,
      [...messages, ['tracked', tracked], ['workTasks', workTasks], ['saved', saved]],
      incomplete,
    );
    return { ...page, ...(await input.project(page.artifacts)) };
  };
  const canReadSaved = state.saved !== null && input.filter !== 'codepr' && input.filter !== 'audio';
  if (!canReadSaved || !input.independent?.readRecent) return finish(empty);
  try {
    return await measure('independentWorks', () =>
      withIndependentWorksRead(
        input.independent,
        input.userId,
        async (reader) => {
          if (!reader?.readRecent) throw new Error('Independent Work source unavailable');
          const saved = await reader.readRecent({
            ownerUserId: input.userId,
            threadTitles: input.threads,
            limit: limit + 1,
            type: input.filter,
            window: {
              startedAt: state.startedAt,
              after: state.saved ?? undefined,
              through: state.refresh?.saved,
              home: input.home,
            },
          });
          const chunk = orderedArtifactChunk(saved.artifacts, limit, (item) => item.work?.contentRef ?? item.ref!);
          return finish(chunk, !saved.complete);
        },
        input.recordWorkRead,
      ),
    );
  } catch {
    // The owner read includes final manifest and permission validation. A failed snapshot contributes no rows or cursor.
    return finish(empty, true);
  }
}

async function readOrderedPullRequests(
  input: {
    userId: string;
    tasks: ITaskStore;
    threads: ReadonlyMap<string, string>;
    ownedThreads: ReadonlySet<string>;
  },
  kind: 'pr_tracking' | 'work',
  startedAt: number,
  position: MessagePosition = {},
  limit: number,
): Promise<WorkChunk<MessagePosition>> {
  if (!input.tasks.listByRegistrationBefore) throw new WorksPageError('Works task reader unavailable', 503);
  let { before, resume } = position;
  const changed = () => new WorksPageError('Works task changed; reload catalogue', 409);
  let page: Awaited<ReturnType<NonNullable<ITaskStore['listByRegistrationBefore']>>>;
  try {
    page = await input.tasks.listByRegistrationBefore(kind, startedAt, 64, before);
  } catch (error) {
    if (error instanceof TaskPageCursorExpiredError) throw changed();
    throw error;
  }
  if (resume && page.tasks[0]?.id !== resume.id) throw changed();
  const rows: WorkRow<MessagePosition>[] = [];
  for (const task of page.tasks) {
    // Registering a formal PR attachment gives it a stable catalogue time across tracking status updates.
    const timestamp = task.createdAt;
    const at = { timestamp, id: task.id };
    const title = input.threads.get(task.threadId);
    const prTasks =
      title === undefined
        ? []
        : threadWorksPrs([task], input.userId, input.ownedThreads.has(task.threadId) ? input.userId : 'system');
    const publications = aggregateProjectedThreadArtifacts({ messageArtifacts: [], prTasks, fileLedger: [] });
    const fingerprint =
      publications.length > 1
        ? createHash('sha256')
            .update(JSON.stringify(publications.map((item) => item.ref)))
            .digest('hex')
        : undefined;
    if (resume && (resume.fingerprint !== fingerprint || title === undefined)) throw changed();
    for (let index = resume?.offset ?? 0; index < publications.length; index += 1) {
      const artifact = {
        ...publications[index]!,
        threadId: task.threadId,
        threadTitle: title!,
        catalogueTime: timestamp,
      };
      const offset = index + 1;
      const after =
        offset < publications.length
          ? { before, resume: { id: task.id, offset, fingerprint: fingerprint! } }
          : { before: at };
      rows.push({ artifact, after, timestamp });
      if (rows.length === limit) return { rows, tail: after, unreadAt: timestamp };
    }
    before = at;
    resume = undefined;
  }
  if (!page.nextCursor) return { rows, tail: null };
  return { rows, tail: { before: page.nextCursor }, unreadAt: page.nextCursor.timestamp };
}
