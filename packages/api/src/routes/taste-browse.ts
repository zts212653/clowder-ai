import {
  type TasteMemoryCorrectionProposalView,
  type TasteMemoryOwnerAction,
  type TasteProposal,
  tasteMemoryOwnerActionSchema,
} from '@cat-cafe/shared';
import type { TasteObservatorySnapshot } from '@clowder-ai/plugin-memory-contract/governance';
import {
  type TasteViewDispatch,
  tasteViewErrorSchema,
  tasteViewOutputSchemas,
} from '@clowder-ai/plugin-memory-contract/taste';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { TasteMemoryLifecycleService } from '../domains/memory/taste/TasteMemoryLifecycleService.js';
import type { TasteMemoryReadResult } from '../domains/memory/taste/TasteMemoryReader.js';
import { tasteSourceAnchor } from '../domains/memory/taste/taste-memory-identity.js';
import type { PluginInvocationOutcome } from '../domains/plugin/carrier/host-invocation.js';
import type { PluginCallContext } from '../domains/plugin/carrier/plugin-call-context.js';
import type { createTasteBrowseProvider } from '../domains/plugin/host-surface/memory/taste-browse-provider.js';
import { resolveDirectLocalAuthorizationUserId, resolveSessionUserId } from '../utils/request-identity.js';
import { authorizeOwnerBrowserAction, ownerMemoryActionHttpStatus } from './owner-memory-browser-auth.js';
import { projectTasteContext, readTasteApproval } from './taste-browse-context.js';
import { projectTasteMemory, projectTasteRecall } from './taste-browse-model.js';
import { readTasteSource, type TasteSourceReaders } from './taste-browse-source.js';

export type TasteBrowseViewProvider = (
  command: TasteViewDispatch,
  caller: PluginCallContext,
) => Promise<PluginInvocationOutcome>;

export interface TasteBrowseOptions extends TasteSourceReaders {
  ownerUserId: string;
  browse: ReturnType<typeof createTasteBrowseProvider>;
  viewProvider?: TasteBrowseViewProvider;
  readPublicationSource?: () => Promise<'no_git' | 'not_published' | 'published'>;
  lifecycleService?: Pick<TasteMemoryLifecycleService, 'executeOwnerAction'>;
  readObservatory: (owner: string, includePrivate: boolean) => Promise<TasteObservatorySnapshot>;
}
type BoundMemory = { Params: { memoryId: string }; Querystring: { revision?: string } };
type ActionMemory = { Params: { memoryId: string }; Body: TasteMemoryOwnerAction };

/** Additive browser-owner reads; no proposal/writer authority is granted here. */
export const tasteBrowseRoutes: FastifyPluginAsync<TasteBrowseOptions> = async (app, opts) => {
  app.addHook('preHandler', async (request, reply) => {
    const user = resolveSessionUserId(request);
    if (!user) return reply.code(401).send({ error: 'Session required' });
    if (user !== opts.ownerUserId) return reply.code(403).send({ error: 'Owner required' });
  });
  app.get('/api/memory/taste', async (request, reply) => {
    try {
      const privateAccess = resolveDirectLocalAuthorizationUserId(request) === opts.ownerUserId;
      const source = await opts.readPublicationSource?.();
      if (source === 'no_git') {
        return {
          readStatus: 'ready',
          publicationStatus: 'not_published',
          entries: [],
          coverage: null,
          dimensionHints: null,
        };
      }
      const publicationStatus = source ?? 'published';
      if (opts.viewProvider)
        return await runTasteView(opts.viewProvider, request, reply, opts.ownerUserId, privateAccess, {
          operation: 'taste.view.list',
          input: { publicationStatus },
        });

      const memories = (await opts.browse.list(opts.ownerUserId, privateAccess)).filter(
        (entry) => publicationStatus === 'published' || entry.visibility === 'private',
      );
      let stats: TasteObservatorySnapshot | null = null;
      try {
        stats = await opts.readObservatory(opts.ownerUserId, privateAccess);
      } catch {
        /* Independent projection stays partial. */
      }
      const byPath = new Map(stats?.entries.map((entry) => [entry.sourcePath, entry]));
      const titles = new Map<string, Promise<{ title: string | null; threadId?: string }>>();
      return {
        readStatus: stats ? 'ready' : 'partial',
        publicationStatus,
        entries: await Promise.all(
          memories.map(async (memory) => {
            const corrections = await readTasteCorrections(memory.sourcePath, opts.ownerUserId, opts);
            return {
              ...projectTasteMemory(memory, null, {
                takeawayCandidate: memory.takeawayCandidate,
                pendingCorrectionCount: corrections.length,
              }),
              approval: await readTasteApproval(memory, opts.ownerUserId, opts),
              recall: await projectTasteContext(
                projectTasteRecall(byPath.get(memory.sourcePath)),
                opts.ownerUserId,
                opts,
                titles,
              ),
            };
          }),
        ),
        coverage: stats ? { unverified: stats.coverage.totalUnverified } : null,
        dimensionHints: stats?.dimensionHints ?? null,
      };
    } catch {
      return reply.code(503).send({ error: 'Taste source unavailable' });
    }
  });
  for (const source of [false, true]) {
    app.get<BoundMemory>(`/api/memory/taste/:memoryId${source ? '/source' : ''}`, (request, reply) =>
      serveBoundTasteMemory(request, reply, opts, source),
    );
  }
  app.post<ActionMemory>('/api/memory/taste/:memoryId/actions', (request, reply) =>
    serveTasteOwnerAction(request, reply, opts),
  );
};

async function serveBoundTasteMemory(
  request: FastifyRequest<BoundMemory>,
  reply: FastifyReply,
  opts: TasteBrowseOptions,
  source: boolean,
) {
  try {
    const coordinates = readTasteCoordinates(request, reply, source);
    if (!coordinates) return;
    const { memoryId, revision } = coordinates.input;
    const publicationStatus = (await opts.readPublicationSource?.()) ?? 'published';
    if (publicationStatus === 'no_git') return reply.code(404).send({ error: 'Unavailable' });
    const privateAccess = resolveDirectLocalAuthorizationUserId(request) === opts.ownerUserId;
    if (opts.viewProvider) {
      const dispatch: TasteViewDispatch =
        coordinates.operation === 'taste.view.source'
          ? {
              operation: 'taste.view.source',
              input: { memoryId, revision: coordinates.input.revision, publicationStatus },
            }
          : { operation: 'taste.view.detail', input: { ...coordinates.input, publicationStatus } };
      return await runTasteView(opts.viewProvider, request, reply, opts.ownerUserId, privateAccess, dispatch);
    }

    const memory = await opts.browse.get(opts.ownerUserId, memoryId, privateAccess);
    if (!memory || (publicationStatus === 'not_published' && memory.visibility === 'public'))
      return reply.code(404).send({ error: 'Unavailable' });
    if (revision !== undefined && revision !== memory.revision)
      return reply.code(409).send({ error: 'Revision changed' });
    if (source) return await readTasteSource(memory, opts.ownerUserId, opts);
    const corrections = await readTasteCorrections(memory.sourcePath, opts.ownerUserId, opts);
    return {
      ...projectTasteMemory(memory, null, {
        takeawayCandidate: memory.takeawayCandidate,
        pendingCorrectionCount: corrections.length,
        correctionProposals: corrections,
      }),
      approval: await readTasteApproval(memory, opts.ownerUserId, opts),
      recall: await boundTasteRecall(memory, opts, request),
    };
  } catch {
    return reply.code(503).send({ error: 'Taste source unavailable' });
  }
}

function readTasteCoordinates(request: FastifyRequest<BoundMemory>, reply: FastifyReply, source: boolean) {
  const { memoryId } = request.params;
  const { revision } = request.query;
  if (!/^taste-[0-9a-f]{24}$/.test(memoryId)) {
    reply.code(404).send({ error: 'Unavailable' });
    return null;
  }
  if ((source || revision !== undefined) && !/^sha256:[0-9a-f]{64}$/.test(revision ?? '')) {
    reply.code(400).send({ error: 'Revision required' });
    return null;
  }
  return source && revision !== undefined
    ? ({ operation: 'taste.view.source', input: { memoryId, revision } } as const)
    : ({
        operation: 'taste.view.detail',
        input: { memoryId, ...(revision === undefined ? {} : { revision }) },
      } as const);
}

async function boundTasteRecall(memory: TasteMemoryReadResult, opts: TasteBrowseOptions, request: FastifyRequest) {
  try {
    const stats = await opts.readObservatory(
      opts.ownerUserId,
      resolveDirectLocalAuthorizationUserId(request) === opts.ownerUserId,
    );
    return await projectTasteContext(
      projectTasteRecall(stats.entries.find((entry) => entry.sourcePath === memory.sourcePath)),
      opts.ownerUserId,
      opts,
      new Map(),
    );
  } catch {
    return null;
  }
}

async function runTasteView(
  provider: TasteBrowseViewProvider,
  request: FastifyRequest,
  reply: FastifyReply,
  owner: string,
  privateAccess: boolean,
  command: TasteViewDispatch,
) {
  const outcome = await provider(command, {
    userId: owner,
    catId: 'user',
    threadId: 'default',
    invocationId: request.id,
    memoryPrivateOwnerAccess: privateAccess,
    assertCurrent: async () => {
      if (request.raw.aborted || reply.raw.destroyed) throw new Error('Taste view request closed');
      request.assertSessionCurrent?.();
    },
  });
  if (outcome.status === 'failed') throw new Error('Taste view provider unavailable');
  if (command.operation !== 'taste.view.list') {
    const failure = tasteViewErrorSchema.safeParse(outcome.value);
    if (failure.success) return reply.code(failure.data.status).send({ error: failure.data.error });
  }
  return tasteViewOutputSchemas[command.operation].parse(outcome.value);
}

async function serveTasteOwnerAction(
  request: FastifyRequest<ActionMemory>,
  reply: FastifyReply,
  opts: TasteBrowseOptions,
) {
  if (!authorizeOwnerBrowserAction(request)) return reply.code(403).send({ error: 'invalid_action' });
  if (!opts.lifecycleService) {
    return reply.code(503).send({ error: 'mutation_unavailable' });
  }
  const body = tasteMemoryOwnerActionSchema.safeParse(request.body);
  if (!body.success) return reply.code(400).send({ error: 'invalid_request', details: body.error.issues });
  if (!/^taste-[0-9a-f]{24}$/.test(request.params.memoryId)) {
    return reply.code(404).send({ error: 'not_available' });
  }
  try {
    const publicationSource = await opts.readPublicationSource?.();
    if (publicationSource === 'no_git') return reply.code(404).send({ error: 'not_available' });
    const sourcePath = await opts.browse.actionSource(
      opts.ownerUserId,
      request.params.memoryId,
      resolveDirectLocalAuthorizationUserId(request) === opts.ownerUserId,
    );
    if (!sourcePath || (publicationSource === 'not_published' && !sourcePath.startsWith('private/taste/'))) {
      return reply.code(404).send({ error: 'not_available' });
    }
    const result = await opts.lifecycleService.executeOwnerAction(
      opts.ownerUserId,
      request.params.memoryId,
      sourcePath,
      body.data,
    );
    return 'error' in result ? reply.code(ownerMemoryActionHttpStatus(result.error)).send(result) : result;
  } catch (error) {
    request.log.warn({ err: error }, '[F321] Owner Taste mutation unavailable');
    return reply.code(503).send({ error: 'mutation_unavailable' });
  }
}

async function readTasteCorrections(
  sourcePath: string,
  ownerUserId: string,
  readers: TasteSourceReaders,
): Promise<TasteMemoryCorrectionProposalView[]> {
  if (!readers.proposalStore.listCorrectionsBySource) return [];
  const proposals = await readers.proposalStore.listCorrectionsBySource(
    ownerUserId,
    tasteSourceAnchor(sourcePath),
    100,
  );
  return proposals.flatMap((proposal) => {
    const view = toCorrectionView(proposal);
    return view ? [view] : [];
  });
}

function toCorrectionView(proposal: TasteProposal): TasteMemoryCorrectionProposalView | null {
  const target = proposal.correctionTarget;
  if (!target) return null;
  return {
    proposalId: proposal.id,
    status: proposal.status,
    expectedRevision: target.expectedRevision,
    reason: target.reason,
    suggestedPatch: structuredClone(target.suggestedPatch),
    sourceCatId: proposal.catId,
    sourceThreadId: proposal.threadId,
    createdAt: proposal.createdAt,
    ...(proposal.rejectionReason ? { rejectionReason: proposal.rejectionReason } : {}),
  };
}
