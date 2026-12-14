import { type HumanDispositionLedgerEntry, humanDispositionInteractionKindSchema } from '@cat-cafe/shared';
import { peopleDispositionEpisodesResultSchema } from '@clowder-ai/plugin-memory-contract/people';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  compareDispositionCursors,
  dispositionScanLimit,
  type HumanDispositionLedger,
  type HumanDispositionLedgerCursor,
  HumanDispositionLedgerCursorError,
  HumanDispositionLedgerInvariantError,
  type HumanDispositionLedgerPage,
  type HumanDispositionLedgerQueryOptions,
  PERSON_DISPOSITION_KIND,
} from '../domains/human-disposition/HumanDispositionLedger.js';
import {
  callMemoryOwner,
  type MemoryPluginHost,
  MemoryProviderCallError,
} from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import {
  resolveDirectLocalAuthorizationUserId,
  resolveSessionUserId,
  resolveStrictUserId,
} from '../utils/request-identity.js';
import { withPeopleRequest } from './memory/people-request-scope.js';

const exactReferenceSchema = z.string().trim().min(1).max(500);
const querySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: z.string().trim().min(1).max(4_096).optional(),
    interactionKind: humanDispositionInteractionKindSchema.optional(),
    subjectRef: exactReferenceSchema.optional(),
  })
  .strict();

const routeCursorSchema = z
  .object({
    decidedAt: z.number().finite().nonnegative(),
    sourceRef: exactReferenceSchema,
    interactionKind: humanDispositionInteractionKindSchema.optional(),
    subjectRef: exactReferenceSchema.optional(),
  })
  .strict();

type RouteCursor = z.infer<typeof routeCursorSchema>;

export interface HumanDispositionFeedbackRouteDeps {
  ledger: HumanDispositionLedger | null;
  peopleProvider?: Pick<MemoryPluginHost, 'attempt'>;
}

interface EpisodeQueryContext {
  ownerUserId: string;
  query: z.infer<typeof querySchema>;
  options: HumanDispositionLedgerQueryOptions;
}

interface RouteOutcome {
  status: number;
  body: unknown;
}

function decodeCursor(value: string): RouteCursor {
  try {
    return routeCursorSchema.parse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')));
  } catch {
    throw new HumanDispositionLedgerCursorError();
  }
}

function encodeCursor(cursor: RouteCursor): string {
  return Buffer.from(JSON.stringify(routeCursorSchema.parse(cursor)), 'utf8').toString('base64url');
}

function sameOptional(left: string | undefined, right: string | undefined): boolean {
  return left === right;
}

function pageOptions(input: z.infer<typeof querySchema>): HumanDispositionLedgerQueryOptions {
  const decoded = input.cursor ? decodeCursor(input.cursor) : undefined;
  if (
    decoded &&
    (!sameOptional(decoded.interactionKind, input.interactionKind) ||
      !sameOptional(decoded.subjectRef, input.subjectRef))
  ) {
    throw new HumanDispositionLedgerCursorError();
  }
  return {
    limit: input.limit,
    ...(decoded ? { cursor: { decidedAt: decoded.decidedAt, sourceRef: decoded.sourceRef } } : {}),
    ...(input.interactionKind ? { interactionKind: input.interactionKind } : {}),
    ...(input.subjectRef ? { subjectRef: input.subjectRef } : {}),
  };
}

function parseEpisodeQuery(request: FastifyRequest): EpisodeQueryContext | RouteOutcome {
  const ownerUserId = resolveStrictUserId(request);
  if (!ownerUserId) return { status: 401, body: { error: 'identity_required' } };
  const query = querySchema.safeParse(request.query);
  if (!query.success) {
    return { status: 400, body: { error: 'invalid_request', details: query.error.issues } };
  }
  try {
    return {
      ownerUserId,
      query: query.data,
      options: pageOptions(query.data),
    };
  } catch (error) {
    if (error instanceof HumanDispositionLedgerCursorError) {
      return { status: 400, body: { error: 'invalid_cursor' } };
    }
    throw error;
  }
}

function encodeNextCursor(
  cursor: { decidedAt: number; sourceRef: string } | undefined,
  query: z.infer<typeof querySchema>,
): string | undefined {
  if (!cursor) return undefined;
  return encodeCursor({
    ...cursor,
    ...(query.interactionKind ? { interactionKind: query.interactionKind } : {}),
    ...(query.subjectRef ? { subjectRef: query.subjectRef } : {}),
  });
}

function mergeEpisodeWindows(
  ownerUserId: string,
  options: HumanDispositionLedgerQueryOptions,
  retained: Awaited<ReturnType<HumanDispositionLedger['retainedWindow']>> | undefined,
  people: Extract<Awaited<ReturnType<typeof readPeopleWindow>>, { status: 'ready' }> | undefined,
): Promise<HumanDispositionLedgerPage> {
  const cursorStates = [retained?.cursorState, people?.cursorState];
  if (options.cursor) {
    if (cursorStates.includes('invariant') || cursorStates.filter((state) => state === 'match').length > 1) {
      throw new HumanDispositionLedgerInvariantError();
    }
    if (!cursorStates.includes('match') || cursorStates.includes('mismatch')) {
      throw new HumanDispositionLedgerCursorError();
    }
  }

  let previous = options.cursor;
  const privateRows =
    people?.rows.map((row) => {
      const entry = row.status === 'ready' ? row.entry : null;
      const cursor = row.status === 'ready' ? row.entry.episode : row.cursor;
      if (
        (previous && compareDispositionCursors(previous, cursor) >= 0) ||
        (entry &&
          (entry.episode.ownerUserId !== ownerUserId ||
            entry.episode.interactionKind !== PERSON_DISPOSITION_KIND ||
            (options.subjectRef !== undefined && options.subjectRef !== entry.episode.subjectRef)))
      ) {
        throw new HumanDispositionLedgerInvariantError();
      }
      previous = cursor;
      return { cursor: { sourceRef: cursor.sourceRef, decidedAt: cursor.decidedAt }, read: () => entry };
    }) ?? [];
  const retainedRows = retained?.rows ?? [];
  const rows = [...retainedRows, ...privateRows].sort((left, right) =>
    compareDispositionCursors(left.cursor, right.cursor),
  );
  const scanLimit = dispositionScanLimit(options.limit);
  return scanEpisodeRows(rows, scanLimit, options, retained?.hasMore === true || people?.hasMore === true);
}

async function scanEpisodeRows(
  rows: Array<{
    cursor: HumanDispositionLedgerCursor;
    read: () => HumanDispositionLedgerEntry | null | Promise<HumanDispositionLedgerEntry | null>;
  }>,
  scanLimit: number,
  options: HumanDispositionLedgerQueryOptions,
  hasMore: boolean,
): Promise<HumanDispositionLedgerPage> {
  const entries: HumanDispositionLedgerEntry[] = [];
  const sourceRefs = new Set<string>();
  let scannedCount = 0;
  let lastScanned: HumanDispositionLedgerCursor | undefined;
  for (const row of rows.slice(0, scanLimit)) {
    if (sourceRefs.has(row.cursor.sourceRef)) throw new HumanDispositionLedgerInvariantError();
    sourceRefs.add(row.cursor.sourceRef);
    const entry = await row.read();
    if (!entry) throw new HumanDispositionLedgerInvariantError();
    lastScanned = row.cursor;
    scannedCount += 1;
    if (!options.interactionKind || entry.episode.interactionKind === options.interactionKind) entries.push(entry);
    if (entries.length === options.limit) break;
  }
  const nextCursor = hasMore || rows.length > scannedCount ? lastScanned : undefined;
  return { entries, scannedCount, nextCursor };
}

function readPeopleWindow(
  request: FastifyRequest,
  provider: Pick<MemoryPluginHost, 'attempt'>,
  context: EpisodeQueryContext,
  signal: AbortSignal,
) {
  const hasSession = resolveSessionUserId(request) === context.ownerUserId;
  const hasLocalOwner = resolveDirectLocalAuthorizationUserId(request) === context.ownerUserId;
  if (!hasSession && !hasLocalOwner) throw new MemoryProviderCallError('not_started');
  const { subjectRef, cursor, limit } = context.options;
  return callMemoryOwner(
    provider,
    {
      operation: 'people.disposition.episodes',
      input: { limit: dispositionScanLimit(limit), subjectRef, after: cursor },
    },
    peopleDispositionEpisodesResultSchema,
    context.ownerUserId,
    {
      invocationId: request.id,
      privateOwnerAccess: true,
      browserAuthority: hasSession ? 'session' : undefined,
      ownerAuthProvenance: hasLocalOwner ? 'strict' : undefined,
      signal,
      assertCurrent: request.assertSessionCurrent,
    },
  );
}

const unavailable = { status: 503, body: { error: 'durable_store_unavailable' } };

async function queryEpisodePage(
  request: FastifyRequest,
  reply: FastifyReply,
  { ledger, peopleProvider }: HumanDispositionFeedbackRouteDeps,
  context: EpisodeQueryContext,
) {
  const { ownerUserId, options } = context;
  if (!peopleProvider) return ledger?.query(ownerUserId, options);

  const { interactionKind, subjectRef, cursor, limit } = options;
  if (!ledger && interactionKind !== PERSON_DISPOSITION_KIND) return;
  const retained = () =>
    ledger?.retainedWindow(ownerUserId, { subjectRef, after: cursor, limit: dispositionScanLimit(limit) });
  if (interactionKind && interactionKind !== PERSON_DISPOSITION_KIND) {
    return mergeEpisodeWindows(ownerUserId, options, await retained(), undefined);
  }
  return withPeopleRequest(request, reply, async (signal) => {
    const [people, retainedRows] = await Promise.all([
      readPeopleWindow(request, peopleProvider, context, signal),
      retained(),
    ]);
    if (people.status !== 'ready') return;
    const result = await mergeEpisodeWindows(ownerUserId, options, retainedRows, people);
    signal.throwIfAborted();
    request.assertSessionCurrent?.();
    return result;
  });
}

async function loadEpisodeQuery(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: HumanDispositionFeedbackRouteDeps,
  context: EpisodeQueryContext,
): Promise<RouteOutcome> {
  try {
    const page = await queryEpisodePage(request, reply, deps, context);
    if (!page) return unavailable;
    const nextCursor = encodeNextCursor(page.nextCursor, context.query);
    return {
      status: 200,
      body: {
        entries: page.entries,
        ...(nextCursor ? { nextCursor } : {}),
      },
    };
  } catch (error) {
    if (error instanceof HumanDispositionLedgerCursorError) {
      return { status: 400, body: { error: 'invalid_cursor' } };
    }
    if (error instanceof MemoryProviderCallError) return unavailable;
    request.log.error(
      { error, invariant: error instanceof HumanDispositionLedgerInvariantError },
      'F281 disposition ledger query invariant failed',
    );
    return { status: 500, body: { error: 'ledger_invariant' } };
  }
}

export function registerHumanDispositionFeedbackRoutes(
  app: FastifyInstance,
  deps: HumanDispositionFeedbackRouteDeps,
): void {
  app.get('/api/human-disposition-feedback/episodes', async (request, reply) => {
    const parsed = parseEpisodeQuery(request);
    const outcome = 'status' in parsed ? parsed : await loadEpisodeQuery(request, reply, deps, parsed);
    reply.status(outcome.status);
    return outcome.body;
  });
}
