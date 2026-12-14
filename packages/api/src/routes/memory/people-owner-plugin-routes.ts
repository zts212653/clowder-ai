import {
  captureCandidateIdSchema,
  peopleOutputSchemas,
  peopleOwnerActionInputSchema,
  peopleOwnerGetInputSchema,
  peopleOwnerListInputSchema,
  peopleOwnerSourceInputSchema,
  peopleOwnerUsageInputSchema,
  peoplePersonForgetResultSchema,
  peopleProposalForgetPreviewSchema,
  peopleProposalForgetWriteInputSchema,
  peopleProposalForgetWriteResultSchema,
  personIdSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveSessionUserId } from '../../utils/request-identity.js';
import {
  authorizeOwnerBrowserAction,
  type OwnerBrowserActionContext,
  ownerMemoryActionHttpStatus,
} from '../owner-memory-browser-auth.js';
import { registerPeopleDeferredBrowser } from './people-deferred-plugin-routes.js';
import { attemptPeopleBrowser } from './people-request-scope.js';

const person = z.object({ personId: personIdSchema }).strict();
const proposal = z.object({ proposalId: captureCandidateIdSchema }).strict();
const usage = peopleOwnerUsageInputSchema.omit({ personId: true });
const detail = peopleOwnerGetInputSchema.omit({ personId: true });
const unavailable = { error: 'Person memory unavailable' };
const mutationUnavailable = { error: 'mutation_unavailable' };
const proposalForgetUnavailable = { error: 'proposal_forget_unavailable' };

function ownerReadError(reply: FastifyReply, error: string) {
  if (error === 'Owner required') return reply.code(403).send({ error });
  if (error === 'not_available') return reply.code(404).send({ error });
  if (error === 'Revision changed') return reply.code(409).send({ error });
  return reply.code(503).send(unavailable);
}

export const peopleOwnerPluginRoutes: FastifyPluginAsync<{
  ownerUserId: string;
  provider: Pick<MemoryPluginHost, 'attempt'>;
}> = async (app, { ownerUserId, provider }) => {
  app.addHook('preHandler', async (request, reply) => {
    const user = resolveSessionUserId(request);
    if (!user) return reply.code(401).send({ error: 'Session required' });
    if (user !== ownerUserId) return reply.code(403).send({ error: 'Owner required' });
  });
  registerPeopleDeferredBrowser(app, provider, ownerUserId);

  async function dispatch<T>(
    request: FastifyRequest,
    reply: FastifyReply,
    command: Parameters<MemoryPluginHost['attempt']>[0],
    schema: z.ZodType<T>,
    authorization?: OwnerBrowserActionContext,
  ) {
    const result = await attemptPeopleBrowser(request, reply, provider, ownerUserId, command, authorization);
    if (result?.status !== 'returned') return;
    const parsed = schema.safeParse(result.value);
    return parsed.success ? parsed.data : undefined;
  }

  app.get('/api/memory/people', async (request, reply) => {
    const query = peopleOwnerListInputSchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'invalid_request', details: query.error.issues });
    const result = await dispatch(
      request,
      reply,
      { operation: 'people.owner.list', input: query.data },
      peopleOutputSchemas['people.owner.list'],
    );
    if (!result) return reply.code(503).send({ readStatus: 'unavailable', entries: [], ...unavailable });
    if (result.readStatus === 'ready') return result;
    return reply.code(result.error === 'Owner required' ? 403 : 503).send(result);
  });

  app.get('/api/memory/people/:personId', async (request, reply) => {
    const target = person.safeParse(request.params);
    if (!target.success) return reply.code(404).send({ error: 'not_available' });
    const query = detail.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'invalid_request' });
    const result = await dispatch(
      request,
      reply,
      { operation: 'people.owner.get', input: { ...target.data, ...query.data } },
      peopleOutputSchemas['people.owner.get'],
    );
    if (!result) return reply.code(503).send(unavailable);
    return 'error' in result ? ownerReadError(reply, result.error) : result;
  });

  app.get('/api/memory/people/:personId/usage', async (request, reply) => {
    const target = person.safeParse(request.params);
    if (!target.success) return reply.code(404).send({ error: 'not_available' });
    const query = usage.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'Revision required' });
    const result = await dispatch(
      request,
      reply,
      { operation: 'people.owner.usage', input: { ...target.data, ...query.data } },
      peopleOutputSchemas['people.owner.usage'],
    );
    if (!result) return reply.code(503).send({ error: 'usage_unavailable' });
    return 'error' in result ? ownerReadError(reply, result.error) : result;
  });

  app.get('/api/memory/people/:personId/source', async (request, reply) => {
    const target = person.safeParse(request.params);
    if (!target.success) return reply.code(404).send({ error: 'not_available' });
    const query = z.record(z.unknown()).safeParse(request.query);
    const input =
      query.success &&
      !Object.hasOwn(query.data, 'personId') &&
      peopleOwnerSourceInputSchema.safeParse({ ...query.data, ...target.data });
    if (!input || !input.success) return reply.code(400).send({ error: 'invalid_request' });
    const result = await dispatch(
      request,
      reply,
      { operation: 'people.owner.source', input: input.data },
      peopleOutputSchemas['people.owner.source'],
    );
    if (!result) return reply.code(503).send({ status: 'unavailable', sources: [] });
    return 'error' in result ? ownerReadError(reply, result.error) : result;
  });

  app.post('/api/memory/people/:personId/actions', async (request, reply) => {
    const authorization = authorizeOwnerBrowserAction(request);
    if (!authorization) return reply.code(403).send({ error: 'invalid_action' });
    const target = person.safeParse(request.params);
    if (!target.success) return reply.code(404).send({ error: 'not_available' });
    const body = z.record(z.unknown()).safeParse(request.body);
    const parsed =
      body.success &&
      !Object.hasOwn(body.data, 'personId') &&
      peopleOwnerActionInputSchema.safeParse({ ...body.data, ...target.data });
    if (!parsed || !parsed.success)
      return reply.code(400).send({
        error: 'invalid_request',
        ...(parsed && !parsed.success ? { details: parsed.error.issues } : {}),
      });
    const input = parsed.data;
    if (input.action === 'hard_forget_person') {
      const { action, ...fields } = input;
      const result = await dispatch(
        request,
        reply,
        { operation: 'people.forget', input: { kind: 'browser_person', ...fields } },
        peoplePersonForgetResultSchema,
        authorization,
      );
      if (!result) return reply.code(503).send(mutationUnavailable);
      if ('receipt' in result)
        return {
          action,
          outcome: result.outcome === 'purged' ? 'applied' : 'replayed',
          receipt: result.receipt,
        };
      return reply.code(ownerMemoryActionHttpStatus(result.outcome)).send({ error: result.outcome });
    }
    const result = await dispatch(
      request,
      reply,
      { operation: 'people.owner.action', input },
      peopleOutputSchemas['people.owner.action'],
      authorization,
    );
    if (!result) return reply.code(503).send(mutationUnavailable);
    return 'error' in result ? reply.code(ownerMemoryActionHttpStatus(result.error)).send(result) : result;
  });

  const forgetPath = '/api/person-memory-proposals/:proposalId/forget';
  app.get(forgetPath, async (request, reply) => {
    const target = proposal.safeParse(request.params);
    if (!target.success) return reply.code(400).send({ error: 'invalid_proposal_id' });
    const result = await dispatch(
      request,
      reply,
      { operation: 'people.forget', input: { ...target.data, inspect: true } },
      peopleProposalForgetPreviewSchema,
    );
    return result ?? reply.code(503).send(proposalForgetUnavailable);
  });
  app.post(forgetPath, async (request, reply) => {
    const authorization = authorizeOwnerBrowserAction(request);
    if (!authorization) return reply.code(403).send({ error: 'invalid_action' });
    const target = proposal.safeParse(request.params);
    const body = z.record(z.unknown()).safeParse(request.body);
    if (!target.success || !body.success || Object.hasOwn(body.data, 'proposalId') || Object.hasOwn(body.data, 'kind'))
      return reply.code(400).send({ error: 'invalid_request' });
    const input = peopleProposalForgetWriteInputSchema.safeParse({
      ...body.data,
      kind: 'browser_proposal',
      ...target.data,
    });
    if (!input.success) return reply.code(400).send({ error: 'invalid_request' });
    const result = await dispatch(
      request,
      reply,
      { operation: 'people.forget', input: input.data },
      peopleProposalForgetWriteResultSchema,
      authorization,
    );
    if (!result) return reply.code(503).send(proposalForgetUnavailable);
    return reply.code('receipt' in result ? 200 : 409).send(result);
  });
};
