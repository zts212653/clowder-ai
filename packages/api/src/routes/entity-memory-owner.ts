import { type EntityMemoryOwnerAction, entityMemoryOwnerActionSchema } from '@cat-cafe/shared';
import type { EntityMemoryRecord } from '@clowder-ai/plugin-memory-contract/entity';
import { entityOutputSchemas } from '@clowder-ai/plugin-memory-contract/entity';
import type { FastifyPluginAsync } from 'fastify';
import type { EntityMemoryLifecycleService } from '../domains/memory/entity/EntityMemoryLifecycleService.js';
import {
  callMemoryOwner,
  type MemoryPluginHost,
  MemoryProviderCallError,
} from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveSessionUserId } from '../utils/request-identity.js';
import type { createEntityProposalReader } from './entity-memory-proposals.js';
import { type EntityMemorySourceReaders, readEntityMemorySource } from './entity-memory-source.js';
import { authorizeOwnerBrowserAction, ownerMemoryActionHttpStatus } from './owner-memory-browser-auth.js';

export interface EntityMemoryOwnerRoutesOptions {
  ownerUserId: string;
  provider: MemoryPluginHost;
  ownerActionProvider?: Pick<MemoryPluginHost, 'attempt'>;
  lifecycle?: Pick<EntityMemoryLifecycleService, 'executeOwnerAction'>;
  proposalStore: Pick<ReturnType<typeof createEntityProposalReader>, 'listByTarget'>;
  sourceReaders: EntityMemorySourceReaders;
}

export const entityMemoryOwnerRoutes: FastifyPluginAsync<EntityMemoryOwnerRoutesOptions> = async (app, opts) => {
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof MemoryProviderCallError) return reply.status(503).send({ error: 'memory_unavailable' });
    return reply.send(error);
  });

  app.get('/api/memory/entities', async (request, reply) => {
    const owner = authorizeRead(request, reply, opts.ownerUserId);
    if (!owner) return;
    const entities = await callMemoryOwner(
      opts.provider,
      { operation: 'entity.list', input: {} },
      entityOutputSchemas['entity.list'],
      owner,
      {
        privateOwnerAccess: true,
        assertCurrent: async () => {
          if (request.raw.aborted || reply.raw.destroyed) throw new Error('Entity view request closed');
          request.assertSessionCurrent?.();
        },
      },
    );
    return { readStatus: 'ready', entries: entities.map(projectEntityEntry) };
  });

  app.get<{ Params: { entityId: string } }>('/api/memory/entities/:entityId', async (request, reply) => {
    const owner = authorizeRead(request, reply, opts.ownerUserId);
    if (!owner) return;
    const entity = await callMemoryOwner(
      opts.provider,
      { operation: 'entity.get', input: { entityId: request.params.entityId } },
      entityOutputSchemas['entity.get'],
      owner,
      {
        privateOwnerAccess: true,
        assertCurrent: async () => {
          if (request.raw.aborted || reply.raw.destroyed) throw new Error('Entity view request closed');
          request.assertSessionCurrent?.();
        },
      },
    );
    if (!entity) return reply.status(404).send({ error: 'Entity not found' });
    return {
      ...projectEntityEntry(entity),
      provenance: structuredClone(entity.provenance),
      proposals: await opts.proposalStore.listByTarget(owner, entity.entityId),
    };
  });

  app.get<{ Params: { entityId: string }; Querystring: { revision?: string } }>(
    '/api/memory/entities/:entityId/source',
    async (request, reply) => {
      const owner = authorizeRead(request, reply, opts.ownerUserId);
      if (!owner) return;
      if (!request.query.revision) return reply.status(400).send({ error: 'Revision required' });
      const entity = await callMemoryOwner(
        opts.provider,
        { operation: 'entity.get', input: { entityId: request.params.entityId } },
        entityOutputSchemas['entity.get'],
        owner,
        {
          privateOwnerAccess: true,
          assertCurrent: async () => {
            if (request.raw.aborted || reply.raw.destroyed) throw new Error('Entity view request closed');
            request.assertSessionCurrent?.();
          },
        },
      );
      if (!entity) return reply.status(404).send({ error: 'Entity not found' });
      if (entity.revision !== request.query.revision) {
        return reply.status(409).send({ error: 'Revision changed' });
      }
      return readEntityMemorySource(entity, owner, opts.sourceReaders);
    },
  );

  app.post<{ Params: { entityId: string }; Body: EntityMemoryOwnerAction }>(
    '/api/memory/entities/:entityId/actions',
    async (request, reply) => {
      if (!authorizeOwnerBrowserAction(request)) return reply.status(403).send({ error: 'invalid_action' });
      const owner = resolveSessionUserId(request);
      if (!owner || owner !== opts.ownerUserId) return reply.status(403).send({ error: 'invalid_action' });
      const body = entityMemoryOwnerActionSchema.safeParse(request.body);
      if (!body.success) return reply.status(400).send({ error: 'invalid_request', details: body.error.issues });
      try {
        if (opts.ownerActionProvider) {
          const result = await callMemoryOwner(
            opts.ownerActionProvider,
            { operation: 'entity.owner_action', input: { entityId: request.params.entityId, command: body.data } },
            entityOutputSchemas['entity.owner_action'],
            owner,
            {
              privateOwnerAccess: true,
              browserAuthority: 'confirmed',
              assertCurrent: () => {
                if (request.raw.aborted || reply.raw.destroyed) throw new Error('Entity action request closed');
                request.assertSessionCurrent?.();
              },
            },
          );
          return 'error' in result ? reply.status(ownerMemoryActionHttpStatus(result.error)).send(result) : result;
        }
        if (!opts.lifecycle) return reply.status(503).send({ error: 'mutation_unavailable' });
        const result = await opts.lifecycle.executeOwnerAction(owner, request.params.entityId, body.data);
        if (!('error' in result)) return result;
        return reply.status(ownerMemoryActionHttpStatus(result.error)).send(result);
      } catch (error) {
        request.log.warn({ err: error }, '[F321] Owner Entity mutation unavailable');
        return reply.status(503).send({ error: 'mutation_unavailable' });
      }
    },
  );
};

function authorizeRead(
  request: Parameters<typeof resolveSessionUserId>[0],
  reply: { status(code: number): { send(payload: unknown): unknown } },
  expectedOwner: string,
): string | null {
  const owner = resolveSessionUserId(request);
  if (!owner) {
    reply.status(401).send({ error: 'Session required' });
    return null;
  }
  if (owner !== expectedOwner) {
    reply.status(403).send({ error: 'Owner scope required' });
    return null;
  }
  return owner;
}

function projectEntityEntry(entity: EntityMemoryRecord) {
  return {
    id: entity.entityId,
    type: 'entity' as const,
    revision: entity.revision,
    status: entity.status as 'active' | 'retired',
    entityType: entity.type,
    canonicalName: entity.canonicalName,
    aliases: [...entity.aliases],
    stance: entity.stance,
    visibilityScope: entity.visibilityScope,
    updatedAt: entity.updatedAt,
    provenanceCount: entity.provenance.length,
  };
}
