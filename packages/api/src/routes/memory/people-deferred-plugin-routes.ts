import {
  peopleAbstainInputSchema,
  peopleAbstainResultSchema,
  peopleDeferInputSchema,
  peopleDeferResultSchema,
  peopleDeferredActionInputSchema,
  peopleDeferredActionResultSchema,
  peopleDeferredListInputSchema,
  peopleDeferredListResultSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { InvocationRegistry } from '../../domains/cats/services/agents/invocation/InvocationRegistry.js';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { requireCallbackAuth } from '../callback-auth-prehandler.js';
import { assertCallbackResponseOpen } from '../callback-message-search-answer-publication.js';
import { authorizeOwnerBrowserAction } from '../owner-memory-browser-auth.js';
import { attemptPeopleBrowser } from './people-request-scope.js';

type Dispatch = Extract<
  Parameters<MemoryPluginHost['attempt']>[0],
  { operation: 'people.defer' | 'people.deferred.action' | 'people.deferred.list' | 'people.abstain' }
>;
type Provider = Pick<MemoryPluginHost, 'attempt'>;
const mutations = z.record(z.unknown());
const unavailable = { error: 'deferred_memory_unavailable' };
function invalid(reply: FastifyReply, failure: z.ZodError) {
  return reply.code(400).send({ error: 'invalid_request', details: failure.issues });
}

async function deliver(
  result: Awaited<ReturnType<MemoryPluginHost['attempt']>> | undefined,
  input: Dispatch,
  reply: FastifyReply,
) {
  if (result?.status !== 'returned') return reply.code(503).send(unavailable);
  const schema =
    input.operation === 'people.defer'
      ? peopleDeferResultSchema
      : input.operation === 'people.abstain'
        ? peopleAbstainResultSchema
        : input.operation === 'people.deferred.list'
          ? peopleDeferredListResultSchema
          : peopleDeferredActionResultSchema;
  const parsed = schema.safeParse(result.value);
  if (!parsed.success) return reply.code(503).send(unavailable);
  const value = parsed.data;
  if (!('error' in value)) return value;
  const code = value.error;
  const status =
    code === 'not_available'
      ? 404
      : code === 'invalid_action'
        ? 403
        : code === 'person_memory_preflight_failed'
          ? 422
          : code === 'deferred_memory_unavailable' ||
              code.endsWith('_authority_unavailable') ||
              code === 'write_opportunity_disposition_unavailable' ||
              code === 'write_opportunity_invalidation_unavailable'
            ? 503
            : input.operation === 'people.deferred.action' ||
                input.operation === 'people.abstain' ||
                code.startsWith('write_opportunity_') ||
                code.endsWith('_conflict') ||
                code === 'source_drift' ||
                code === 'delta_already_proposed'
              ? 409
              : 400;
  return reply.code(status).send(value);
}

export function registerPeopleDeferredCallbacks(
  app: FastifyInstance,
  provider: Provider,
  registry: Pick<InvocationRegistry, 'isLatest' | 'verify'>,
) {
  for (const [path, action] of [
    ['defer-person-memory', 'defer'],
    ['person-memory/deferred/withdraw', 'withdraw'],
    ['person-memory/deferred/forget', 'forget'],
    ['person-memory/deferred/dispose', 'dispose'],
    ['record-proactive-memory-abstention', 'abstain'],
  ] as const) {
    app.post('/api/callbacks/' + path, async (request, reply) => {
      const caller = requireCallbackAuth(request, reply);
      if (!caller) return;
      const { userId, threadId, catId, invocationId, callbackToken, ownerAuthProvenance } = caller;
      const originTriggerMessageId = caller.originTriggerMessageId ?? caller.a2aTriggerMessageId;
      const requireLatest = action !== 'withdraw' && action !== 'forget';
      const actor = {
        userId,
        threadId,
        catId,
        invocationId,
        ownerAuthProvenance,
        originTriggerMessageId,
        assertCurrent: async () => {
          assertCallbackResponseOpen(request.raw, reply.raw);
          if (
            !(await registry.verify(invocationId, callbackToken)).ok ||
            (requireLatest && !(await registry.isLatest(invocationId)))
          )
            throw new Error('Deferred memory request expired');
        },
      };

      let command: Dispatch;
      if (action === 'defer' || action === 'abstain') {
        if (action === 'defer') {
          const parsed = peopleDeferInputSchema.safeParse(request.body);
          if (!parsed.success) return invalid(reply, parsed.error);
          command = { operation: 'people.defer', input: parsed.data };
        } else {
          const parsed = peopleAbstainInputSchema.safeParse(request.body);
          if (!parsed.success) return invalid(reply, parsed.error);
          command = { operation: 'people.abstain', input: parsed.data };
        }
      } else {
        const parsed = mutations.safeParse(request.body);
        if (!parsed.success) return invalid(reply, parsed.error);
        const input = peopleDeferredActionInputSchema.safeParse({ ...parsed.data, action });
        if (!input.success) return invalid(reply, input.error);
        command = { operation: 'people.deferred.action', input: input.data };
      }
      if (requireLatest && !(await registry.isLatest(invocationId))) return { status: 'stale_ignored' };
      return deliver(await provider.attempt(command, actor), command, reply);
    });
  }
}

/** Mounted inside the configured owner's existing authenticated route scope. */
export function registerPeopleDeferredBrowser(app: FastifyInstance, provider: Provider, userId: string) {
  app.get('/api/memory/people/deferred', async (request, reply) => {
    const query = peopleDeferredListInputSchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'invalid_request' });
    const command = { operation: 'people.deferred.list', input: query.data } as const;
    return deliver(await attemptPeopleBrowser(request, reply, provider, userId, command), command, reply);
  });
  app.post<{ Params: { receiptId: string } }>(
    '/api/memory/people/deferred/:receiptId/actions',
    async (request, reply) => {
      const authorization = authorizeOwnerBrowserAction(request);
      if (!authorization) return reply.code(403).send({ error: 'invalid_action' });
      const body = mutations.safeParse(request.body);
      if (!body.success || Object.hasOwn(body.data, 'receiptId'))
        return reply.code(400).send({ error: 'invalid_request' });
      const input = peopleDeferredActionInputSchema.safeParse({ ...body.data, receiptId: request.params.receiptId });
      if (!input.success || !('confirmed' in input.data)) return reply.code(400).send({ error: 'invalid_request' });
      const command = { operation: 'people.deferred.action', input: input.data } as const;
      return deliver(
        await attemptPeopleBrowser(request, reply, provider, userId, command, authorization),
        command,
        reply,
      );
    },
  );
}
