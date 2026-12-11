import { randomUUID } from 'node:crypto';
import { isValidRecentSince } from '@cat-cafe/shared';
import {
  type LibraryWriteDispatch,
  libraryCollectionSensitivity,
  libraryWriteDispatchSchema,
  libraryWriteResponses,
} from '@clowder-ai/plugin-memory-contract/library';
import { memoryRecallToolUsageResult } from '@clowder-ai/plugin-memory-contract/recall';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { ToolEventLog } from '../domains/cats/services/tool-usage/ToolEventLog.js';
import { computeFromThreads } from '../domains/cats/services/tool-usage/ToolUsageMetricsAggregator.js';
import type { PluginInvocationOutcome } from '../domains/plugin/carrier/host-invocation.js';
import type { PluginCallContext } from '../domains/plugin/carrier/plugin-call-context.js';
import {
  callMemoryOwner,
  type MemoryPluginHost,
  MemoryProviderCallError,
} from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { isDirectLoopbackRequest, isTrustedLocalApiRequest } from '../utils/loopback-request.js';
import { memoryWriteOwner } from './memory-write-owner.js';

export interface LibraryRoutesOptions {
  readLibrary?: ReturnType<typeof import('./memory/library-read-provider.js').libraryReadProvider>;
  recallUsageProvider?: Pick<MemoryPluginHost, 'attempt'>;
  libraryWriteProvider?: {
    attempt(
      input: LibraryWriteDispatch,
      caller: PluginCallContext,
      signal?: AbortSignal,
    ): Promise<PluginInvocationOutcome>;
  };
  privateOwnerUserId?: string;
  redis?: unknown;
}

interface BindDryRunRequestBody {
  root?: unknown;
  exclude?: unknown;
  authorityCeiling?: unknown;
}

type ValidBindDryRunBody =
  | {
      ok: true;
      root: string;
      exclude?: string[];
      authorityCeiling?: string;
    }
  | { ok: false; error: string };

function validateBindDryRunBody(body: BindDryRunRequestBody | undefined): ValidBindDryRunBody {
  if (!body || typeof body !== 'object' || typeof body.root !== 'string' || !body.root) {
    return { ok: false, error: 'root is required and must be a non-empty string' };
  }
  if (body.exclude !== undefined) {
    if (!Array.isArray(body.exclude) || !body.exclude.every((e: unknown) => typeof e === 'string')) {
      return { ok: false, error: 'exclude must be a string array' };
    }
  }
  return {
    ok: true,
    root: body.root,
    exclude: body.exclude as string[] | undefined,
    authorityCeiling: typeof body.authorityCeiling === 'string' ? body.authorityCeiling : undefined,
  };
}

export const libraryRoutes: FastifyPluginAsync<LibraryRoutesOptions> = async (app, opts) => {
  const requireOwner = memoryWriteOwner(opts.privateOwnerUserId, true);
  const readWithPlugin: NonNullable<LibraryRoutesOptions['readLibrary']> =
    opts.readLibrary ??
    (async (_input, _request, reply) => reply.code(503).send({ error: 'Memory library unavailable' }));
  app.addHook('preHandler', async (request, reply) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return requireOwner(request, reply);
  });
  async function writeWithPlugin(value: unknown, request: FastifyRequest, reply: FastifyReply) {
    const { libraryWriteProvider, privateOwnerUserId: userId } = opts;
    if (!libraryWriteProvider || !userId) return reply.code(503).send({ error: 'Memory library unavailable' });
    const parsed = libraryWriteDispatchSchema.safeParse(value);
    if (!parsed.success)
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid Library request' });
    const input = parsed.data;
    // The route's owner preHandler admitted this configured owner.
    const controller = new AbortController();
    const signal = controller.signal;
    const disconnect = () => {
      if (!reply.raw.writableEnded) controller.abort(new DOMException('Library request disconnected', 'AbortError'));
    };
    request.raw.once('aborted', disconnect);
    reply.raw.once('close', disconnect);
    const assertCurrent = async () => {
      signal.throwIfAborted();
      request.assertSessionCurrent?.();
    };
    try {
      await assertCurrent();
      const outcome = await libraryWriteProvider.attempt(
        input,
        {
          userId,
          catId: 'user',
          threadId: 'default',
          invocationId: randomUUID(),
          ownerAuthProvenance: 'strict',
          signal,
          assertCurrent,
        },
        signal,
      );
      await assertCurrent();
      const result = outcome.status === 'returned' && libraryWriteResponses[input.operation].safeParse(outcome.value);
      if (!result || !result.success) return reply.code(503).send({ error: 'Memory library unavailable' });
      if ('status' in result.data) {
        const { status, ...body } = result.data;
        return reply.code(status).send(body);
      }
      return result.data;
    } finally {
      request.raw.removeListener('aborted', disconnect);
      reply.raw.removeListener('close', disconnect);
    }
  }
  app.get('/api/library/catalog', async (request, reply) => {
    const ip = request.ip;
    if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
      reply.status(403);
      return { error: 'Forbidden: localhost only' };
    }
    return readWithPlugin({ operation: 'library.catalog', input: {} }, request, reply);
  });

  app.get<{ Params: { collectionId: string } }>('/api/library/:collectionId', async (request, reply) => {
    const ip = request.ip;
    if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
      reply.status(403);
      return { error: 'Forbidden: localhost only' };
    }
    const { collectionId } = request.params;
    return readWithPlugin({ operation: 'library.read', input: { collectionId } }, request, reply);
  });

  app.post('/api/library/register', async (request, reply) => {
    const ip = request.ip;
    if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
      reply.status(403);
      return { error: 'Forbidden: localhost only' };
    }
    return writeWithPlugin({ operation: 'library.register', input: request.body }, request, reply);
  });

  app.get<{ Params: { collectionId: string }; Querystring: { offset: number } }>(
    '/api/library/:collectionId/documents',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: { offset: { type: 'integer', minimum: 0, maximum: 1000000, default: 0 } },
        },
      },
    },
    async (request, reply) => {
      const ip = request.ip;
      if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
        reply.status(403);
        return { error: 'Forbidden: localhost only' };
      }
      const { collectionId } = request.params;
      return readWithPlugin(
        { operation: 'library.documents', input: { collectionId, offset: request.query.offset } },
        request,
        reply,
      );
    },
  );

  app.post<{ Params: { collectionId: string } }>('/api/library/:collectionId/rebuild', async (request, reply) => {
    const ip = request.ip;
    if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
      reply.status(403);
      return { error: 'Forbidden: localhost only' };
    }
    const body = request.body as { force?: boolean } | undefined;
    const force = body?.force === true;
    return writeWithPlugin(
      { operation: 'library.rebuild', input: { collectionId: request.params.collectionId, force } },
      request,
      reply,
    );
  });

  app.post('/api/library/bind-dry-run', async (request, reply) => {
    const ip = request.ip;
    if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
      reply.status(403);
      return { error: 'Forbidden: localhost only' };
    }
    const body = validateBindDryRunBody(request.body as BindDryRunRequestBody | undefined);
    if (!body.ok) {
      reply.status(400);
      return { error: body.error };
    }
    return writeWithPlugin(
      {
        operation: 'library.bind_dry_run',
        input: { root: body.root, exclude: body.exclude, authorityCeiling: body.authorityCeiling },
      },
      request,
      reply,
    );
  });

  app.post<{ Params: { collectionId: string } }>('/api/library/:collectionId/archive', async (request, reply) => {
    const ip = request.ip;
    if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
      reply.status(403);
      return { error: 'Forbidden: localhost only' };
    }
    const { collectionId } = request.params;
    return writeWithPlugin({ operation: 'library.archive', input: { collectionId } }, request, reply);
  });

  app.post<{ Params: { collectionId: string } }>('/api/library/:collectionId/unarchive', async (request, reply) => {
    const ip = request.ip;
    if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
      reply.status(403);
      return { error: 'Forbidden: localhost only' };
    }
    const { collectionId } = request.params;
    return writeWithPlugin({ operation: 'library.unarchive', input: { collectionId } }, request, reply);
  });

  app.put<{ Params: { collectionId: string } }>('/api/library/:collectionId/sensitivity', async (request, reply) => {
    const ip = request.ip;
    if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
      reply.status(403);
      return { error: 'Forbidden: localhost only' };
    }
    const { collectionId } = request.params;
    const body = request.body as { sensitivity?: string; confirm?: boolean } | undefined;
    const sensitivity = body?.sensitivity;
    if (!libraryCollectionSensitivity.safeParse(sensitivity).success) {
      reply.status(400);
      return { error: `Invalid sensitivity: must be one of public, internal, private, restricted` };
    }
    return writeWithPlugin(
      { operation: 'library.sensitivity', input: { collectionId, sensitivity, confirm: body?.confirm } },
      request,
      reply,
    );
  });

  app.get('/api/library/graph', async (request, reply) => {
    if (!isDirectLoopbackRequest(request) || !isTrustedLocalApiRequest(request)) {
      reply.status(403);
      return { error: 'Forbidden: localhost only' };
    }
    const qs = request.query as { anchor?: string; depth?: string; collection?: string };
    if (!qs.anchor) {
      reply.status(400);
      return { error: 'anchor query parameter is required' };
    }
    const depth = qs.depth ? Number.parseInt(qs.depth, 10) : 1;
    if (Number.isNaN(depth) || depth < 0 || depth > 3) {
      reply.status(400);
      return { error: 'depth must be 0-3' };
    }
    return readWithPlugin(
      { operation: 'library.graph', input: { anchor: qs.anchor, depth, collection: qs.collection || undefined } },
      request,
      reply,
    );
  });

  app.get('/api/library/graph/resolve', async (request, reply) => {
    if (!isDirectLoopbackRequest(request) || !isTrustedLocalApiRequest(request)) {
      reply.status(403);
      return { error: 'Forbidden: localhost only' };
    }
    const qs = request.query as { query?: string; depth?: string; relations?: string };
    if (!qs.query?.trim()) {
      reply.status(400);
      return { error: 'query parameter is required' };
    }
    const depth = qs.depth ? Number.parseInt(qs.depth, 10) : 1;
    if (Number.isNaN(depth) || depth < 0 || depth > 3) {
      reply.status(400);
      return { error: 'depth must be 0-3' };
    }
    // 砚砚 cloud-9 P1: parse + validate relations filter, then pass to resolver
    // so the traversal itself skips disallowed edges (not just render).
    const VALID_RELATIONS = ['wikilink', 'doc_link', 'feature_ref', 'related_to'] as const;
    type RelationT = (typeof VALID_RELATIONS)[number];
    let relations: RelationT[] | undefined;
    if (qs.relations !== undefined && qs.relations !== '') {
      const parts = qs.relations.split(',').filter(Boolean);
      const invalid = parts.find((p) => !VALID_RELATIONS.includes(p as RelationT));
      if (invalid) {
        reply.status(400);
        return { error: `relations must be subset of: ${VALID_RELATIONS.join(', ')} (got: ${invalid})` };
      }
      relations = parts as RelationT[];
    }
    return readWithPlugin(
      { operation: 'library.graph.resolve', input: { query: qs.query, depth, relations } },
      request,
      reply,
    );
  });

  app.get('/api/library/tool-usage-metrics', async (request, reply) => {
    const ip = request.ip;
    if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
      reply.status(403);
      return { error: 'Forbidden: localhost only' };
    }
    await requireOwner(request, reply);
    if (reply.sent) return;
    if (!opts.redis) {
      reply.status(503);
      return { error: 'Tool usage metrics require Redis (F188 Phase F event log)', insufficient_data: true };
    }
    const { recallUsageProvider, privateOwnerUserId } = opts;
    if (!recallUsageProvider || !privateOwnerUserId)
      return reply.code(503).send({ error: 'Memory library unavailable' });
    const usage = await callMemoryOwner(
      recallUsageProvider,
      { operation: 'recall.tool_usage', input: {} },
      memoryRecallToolUsageResult,
      privateOwnerUserId,
      {
        ownerAuthProvenance: 'strict',
        signal: AbortSignal.timeout(5_000),
        assertCurrent: () => request.assertSessionCurrent?.(),
      },
    ).catch((error: unknown) => {
      if (!(error instanceof MemoryProviderCallError)) throw error;
    });
    if (!usage) return reply.code(503).send({ error: 'Memory library unavailable' });
    // 砚砚 六审 P1-A: use ToolEventLog.listThreadIds() which handles keyPrefix
    // and filters :seq counter siblings (was hitting WRONGTYPE).
    const eventLog = new ToolEventLog(opts.redis as ConstructorParameters<typeof ToolEventLog>[0]);
    const threadIds = await eventLog.listThreadIds();
    const threads = threadIds.map((threadId) => ({ threadId }));

    const metrics = await computeFromThreads(eventLog, threads, usage.expansionCounts);
    request.assertSessionCurrent?.();
    return { ...metrics, recallEventStats: usage.recallEventStats };
  });

  // F188 Phase F AC-F2: time-based browse for cold-start / scan-recent use case
  app.get('/api/library/recent', async (request, reply) => {
    if (!isDirectLoopbackRequest(request) || !isTrustedLocalApiRequest(request)) {
      reply.status(403);
      return { error: 'Forbidden: localhost only' };
    }
    const qs = request.query as {
      scope?: string;
      since?: string;
      limit?: string;
      kinds?: string;
      verified?: string;
      currentThreadId?: string;
    };
    const since = qs.since?.trim() || '7d';
    // 砚砚 cloud-7 P2: validate `since` format. parseSinceToIso falls back to
    // returning the input unchanged for unrecognized values, which then enters
    // SQL `WHERE updated_at >= ?` as a string comparison — typos like
    // `since=tomorrow` / `since=7days` silently produce empty/wrong slices.
    // Accept 1–5 digit relative durations (d/h) or an anchored ISO 8601 date (shared with the find entry).
    if (!isValidRecentSince(since)) {
      reply.status(400);
      return { error: 'since must be /\\d+d/, /\\d+h/, or ISO 8601 date (e.g. 7d, 24h, 2026-05-01)' };
    }
    const limit = qs.limit ? Number.parseInt(qs.limit, 10) : 20;
    if (Number.isNaN(limit) || limit < 1 || limit > 100) {
      reply.status(400);
      return { error: 'limit must be 1-100' };
    }
    const validScopes = ['docs', 'threads', 'memory', 'all', 'trajectories'] as const;
    type ScopeT = (typeof validScopes)[number];
    // 砚砚 cloud-5 P2: reject invalid scope rather than silently coercing to undefined.
    // Pre-fix, `scope=thread` (typo) would silently widen to no-scope and skew metrics
    // because callers thought they requested a narrow surface.
    let scope: ScopeT | undefined;
    if (qs.scope !== undefined && qs.scope !== '') {
      if (!validScopes.includes(qs.scope as ScopeT)) {
        reply.status(400);
        return { error: `scope must be one of: ${validScopes.join(', ')}` };
      }
      scope = qs.scope as ScopeT;
    }
    const kinds = qs.kinds?.split(',').filter(Boolean);
    const verified = qs.verified === 'true' ? true : qs.verified === 'false' ? false : undefined;
    return readWithPlugin(
      {
        operation: 'library.recent',
        input: {
          scope,
          since,
          limit,
          kinds,
          verified,
          currentThreadId: qs.currentThreadId?.trim(),
        },
      },
      request,
      reply,
    );
  });
};
