import { randomUUID } from 'node:crypto';
import { tasteMemoryOwnerActionSchema } from '@cat-cafe/shared';
import { tasteObservatoryResultSchema } from '@clowder-ai/plugin-memory-contract/governance';
import {
  type TasteViewDispatch,
  tasteViewErrorSchema,
  tasteViewOutputSchemas,
  tasteWriteOutputSchemas,
} from '@clowder-ai/plugin-memory-contract/taste';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveDirectLocalAuthorizationUserId, resolveSessionUserId } from '../../utils/request-identity.js';
import { authorizeOwnerBrowserAction, ownerMemoryActionHttpStatus } from '../owner-memory-browser-auth.js';

type TasteRouteInput = Parameters<MemoryPluginHost['attempt']>[0];
type TasteEntry = { Params: { memoryId: string }; Querystring: { revision?: string } };
const isMemoryId = (id: string) => /^taste-[0-9a-f]{24}$/.test(id);

export const tastePluginBrowserRoutes: FastifyPluginAsync<{
  ownerUserId: string;
  provider: Pick<MemoryPluginHost, 'attempt'>;
}> = async (app, { ownerUserId, provider }) => {
  function invoke(input: TasteRouteInput, request: FastifyRequest, reply: FastifyReply, confirmed = false) {
    const privateAccess = resolveDirectLocalAuthorizationUserId(request) === ownerUserId;
    return provider.attempt(input, {
      userId: ownerUserId,
      catId: 'user',
      threadId: 'default',
      invocationId: randomUUID(),
      ownerAuthProvenance: privateAccess ? 'strict' : 'compatibility_fallback',
      memoryPrivateOwnerAccess: privateAccess,
      browserAuthority: confirmed ? 'confirmed' : 'session',
      assertCurrent: async () => {
        if (request.raw.aborted || reply.raw.destroyed) throw new Error('Taste request closed');
      },
    });
  }
  async function view(input: TasteViewDispatch, request: FastifyRequest, reply: FastifyReply) {
    const result = await invoke(input, request, reply);
    if (result.status === 'failed') {
      request.log.warn(
        {
          operation: input.operation,
          effect: result.effect,
          errorSummary: result.error instanceof Error ? result.error.message.slice(0, 240) : 'Unknown provider error',
        },
        'Taste provider dispatch failed',
      );
      return reply.code(503).send({ error: 'Taste source unavailable' });
    }
    const refused = tasteViewErrorSchema.safeParse(result.value);
    if (refused.success) return reply.code(refused.data.status).send({ error: refused.data.error });
    const parsed = tasteViewOutputSchemas[input.operation].safeParse(result.value);
    if (parsed.success) return parsed.data;
    request.log.warn(
      {
        operation: input.operation,
        issues: parsed.error.issues.map(({ code }) => code),
      },
      'Taste provider returned an invalid response',
    );
    return reply.code(503).send({ error: 'Taste source unavailable' });
  }

  app.get('/api/memory/taste/observatory', async (request, reply) => {
    if (resolveDirectLocalAuthorizationUserId(request) !== ownerUserId)
      return reply.code(401).send({ error: 'Owner authentication required' });
    const result = await invoke({ operation: 'taste.observatory', input: {} }, request, reply);
    const parsed = tasteObservatoryResultSchema.safeParse(result.status === 'failed' ? undefined : result.value);
    return parsed.success ? parsed.data : reply.code(503).send({ error: 'Taste observatory source unavailable' });
  });

  await app.register(async (routes) => {
    routes.addHook('preHandler', async (request, reply) => {
      const user = resolveSessionUserId(request);
      if (!user) return reply.code(401).send({ error: 'Session required' });
      if (user !== ownerUserId) return reply.code(403).send({ error: 'Owner required' });
    });
    routes.get('/api/memory/taste', (request, reply) =>
      view({ operation: 'taste.view.list', input: {} }, request, reply),
    );
    for (const operation of ['taste.view.detail', 'taste.view.source'] as const) {
      const source = operation === 'taste.view.source';
      routes.get<TasteEntry>('/api/memory/taste/:memoryId' + (source ? '/source' : ''), (request, reply) => {
        const { memoryId } = request.params;
        const { revision } = request.query;
        if (!isMemoryId(memoryId)) return reply.code(404).send({ error: 'Unavailable' });
        if (revision !== undefined && !/^sha256:[0-9a-f]{64}$/.test(revision))
          return reply.code(400).send({ error: 'Revision required' });
        if (operation === 'taste.view.detail')
          return view({ operation, input: { memoryId, revision } }, request, reply);
        if (!revision) return reply.code(400).send({ error: 'Revision required' });
        return view({ operation, input: { memoryId, revision } }, request, reply);
      });
    }

    routes.post<Pick<TasteEntry, 'Params'>>('/api/memory/taste/:memoryId/actions', async (request, reply) => {
      if (!authorizeOwnerBrowserAction(request)) return reply.code(403).send({ error: 'invalid_action' });
      const parsed = tasteMemoryOwnerActionSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', details: parsed.error.issues });
      const { memoryId } = request.params;
      if (!isMemoryId(memoryId)) return reply.code(404).send({ error: 'not_available' });
      const requestBody = { operation: 'taste.owner_action', input: { memoryId, command: parsed.data } } as const;
      const result = await invoke(requestBody, request, reply, true);
      const outcome = tasteWriteOutputSchemas['taste.owner_action'].safeParse(
        result.status === 'failed' ? undefined : result.value,
      );
      if (!outcome.success) return reply.code(503).send({ error: 'mutation_unavailable' });
      const value = outcome.data;
      return 'error' in value ? reply.code(ownerMemoryActionHttpStatus(value.error)).send(value) : value;
    });
  });
};
