import {
  artifactCatalogueTime,
  type GlobalArtifactDTO,
  resolveWorksPanelPolicy,
  type ThreadArtifactDTO,
  type WorkTypeFilter,
} from '@cat-cafe/shared';
import { z } from 'zod';
import type { IMessageStore, StoredMessage } from '../../stores/ports/MessageStore.js';
import { WorksPageError } from './global-works-page.js';
import {
  type MessagePosition,
  messagePositionSchema,
  messageReadFloorSchema,
  type Position,
  positionSchema,
  readWorksMessageChunk,
  type WorkChunk,
} from './global-works-stream.js';
import type { ArtifactReadMeasure } from './thread-artifact-read-diagnostics.js';

export const ORDERED_WORKS_PREFIX = 'w2.';
const refreshFloorsSchema = z.object({
  messages: messageReadFloorSchema.optional(),
  system: messageReadFloorSchema.optional(),
  scheduler: messageReadFloorSchema.optional(),
  saved: positionSchema.partial({ id: true }).optional(),
});
const cursorSchema = z
  .object({
    owner: z.string(),
    startedAt: z.number().finite().nonnegative(),
    scope: z.string(),
    messages: messagePositionSchema.nullable(),
    system: messagePositionSchema.nullable(),
    scheduler: messagePositionSchema.nullable(),
    saved: positionSchema.nullable().optional(),
    tracked: messagePositionSchema.nullable().optional(),
    workTasks: messagePositionSchema.nullable().optional(),
    incompleteSources: z.literal(true).optional(),
    refresh: refreshFloorsSchema.optional(),
  })
  .strict();
type Cursor = z.infer<typeof cursorSchema>;

function readCursor(token: string, userId: string, scope: string): Cursor {
  try {
    if (!token.startsWith(ORDERED_WORKS_PREFIX)) throw new Error('Invalid version');
    const state = cursorSchema.parse(
      JSON.parse(Buffer.from(token.slice(ORDERED_WORKS_PREFIX.length), 'base64url').toString('utf8')),
    );
    if (state.owner !== userId || state.scope !== scope || state.startedAt > Date.now())
      throw new Error('Scope mismatch');
    return state;
  } catch {
    throw new WorksPageError('Invalid works cursor', 400);
  }
}

function messageFloor(
  position: MessagePosition | null,
  startedAt: number,
): z.infer<typeof messageReadFloorSchema> | undefined {
  if (position === null) return undefined;
  const prefix = position.resume;
  if (prefix?.timestamp !== undefined) return { timestamp: prefix.timestamp, id: prefix.id, prefix };
  return position.before ?? { timestamp: startedAt };
}

function refreshFloors(historical: Cursor): z.infer<typeof refreshFloorsSchema> {
  if (historical.refresh) throw new WorksPageError('Invalid works refresh cursor', 400);
  return {
    messages: messageFloor(historical.messages, historical.startedAt),
    system: messageFloor(historical.system, historical.startedAt),
    scheduler: messageFloor(historical.scheduler, historical.startedAt),
    saved:
      historical.saved === null && !historical.incompleteSources
        ? undefined
        : (historical.saved ?? { timestamp: historical.startedAt }),
  };
}

export function startOrderedWorks(input: {
  userId: string;
  cursor?: string;
  refresh?: string;
  filter: WorkTypeFilter;
  home: boolean;
  store: IMessageStore;
  threads: ReadonlyMap<string, string>;
  accepted(threadId: string, messages: readonly StoredMessage[]): Promise<ThreadArtifactDTO[]>;
  measure?: ArtifactReadMeasure;
}) {
  const policy = resolveWorksPanelPolicy();
  const scope = JSON.stringify([
    input.filter,
    input.home,
    'shelves-kd10',
    ...(policy === 'split-shelves' ? [] : [policy]),
  ]);
  const state: Cursor = input.cursor
    ? readCursor(input.cursor, input.userId, scope)
    : {
        owner: input.userId,
        scope,
        startedAt: Date.now(),
        messages: {},
        system: {},
        scheduler: {},
        ...(input.refresh ? { refresh: refreshFloors(readCursor(input.refresh, input.userId, scope)) } : {}),
      };
  const limit = input.home ? 12 : 24;
  const indexes = [
    ['messages', input.userId],
    ['system', 'system'],
    ['scheduler', 'scheduler'],
  ] as const;
  const reads = indexes.map(async ([name, indexOwner]) => {
    const position = state[name];
    if (position === null || (name !== 'messages' && indexOwner === input.userId))
      return [name, { rows: [], tail: null }] as const;
    const read = () =>
      readWorksMessageChunk({
        ...input,
        policy,
        indexOwner,
        viewer: input.userId,
        startedAt: state.startedAt,
        position,
        floor: state.refresh?.[name],
        limit,
        rawBudget: name === 'messages' ? (input.cursor ? 256 : 512) : 64,
      });
    const chunk = input.measure ? await input.measure(name, read) : await read();
    return [name, chunk] as const;
  });
  return { state, limit, home: input.home, messages: Promise.all(reads) };
}

type Source = 'messages' | 'system' | 'scheduler' | 'saved' | 'tracked' | 'workTasks';
type PositionedChunk = readonly [Source, WorkChunk<MessagePosition> | WorkChunk<Position>];

/** Emit only rows above the unread frontier of every available source. Commit each source's actual consumed position. */
export function mergeOrderedWorks(
  { state, limit, home }: { state: Cursor; limit: number; home: boolean },
  chunks: readonly PositionedChunk[],
  incomplete = false,
) {
  const next = { ...state };
  if (incomplete) next.incompleteSources = true;
  const unreadAt = Math.max(-Infinity, ...chunks.map(([, chunk]) => chunk.unreadAt ?? -Infinity));
  const candidates = chunks.flatMap(([source, chunk]) =>
    chunk.rows.filter((row) => row.timestamp >= unreadAt).map((row) => ({ source, ...row })),
  );
  candidates.sort((a, b) => b.timestamp - a.timestamp);
  const emitted = candidates.slice(0, limit);
  for (const [source, chunk] of chunks) {
    const consumed = emitted.filter((row) => row.source === source);
    const firstUnconsumed = chunk.rows[consumed.length];
    if (firstUnconsumed) {
      const last = consumed.at(-1);
      if (last) Object.assign(next, { [source]: last.after });
    } else {
      Object.assign(next, { [source]: chunk.tail });
    }
  }
  const complete = chunks.every(([source]) => next[source] === null);
  const position = ORDERED_WORKS_PREFIX + Buffer.from(JSON.stringify(next)).toString('base64url');
  return {
    artifacts: emitted.map(({ artifact }) => artifact),
    complete,
    ...(home && !state.refresh ? { refreshCursor: position } : {}),
    ...(next.incompleteSources ? { incompleteSources: true } : {}),
    ...(!complete ? { nextCursor: position } : {}),
  };
}

export function orderedArtifactChunk(
  rows: GlobalArtifactDTO[],
  limit: number,
  key: (item: GlobalArtifactDTO) => string,
): WorkChunk<Position> {
  const entries = rows.map((artifact) => {
    const timestamp = artifactCatalogueTime(artifact);
    return { artifact, timestamp, after: { timestamp, id: key(artifact) } };
  });
  const selected = entries.slice(0, limit);
  const lookahead = entries[limit];
  return {
    rows: selected,
    tail: lookahead ? selected[selected.length - 1]!.after : null,
    unreadAt: lookahead?.timestamp,
  };
}
