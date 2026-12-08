import { catRegistry } from '@cat-cafe/shared';
import {
  peopleDrillInputSchema,
  peopleOutputSchemas,
  peopleProposalStatusInputSchema,
  peopleRecallInputSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AgentKeyRegistry } from '../../domains/cats/services/agents/agent-key/AgentKeyRegistry.js';
import type { InvocationRegistry } from '../../domains/cats/services/agents/invocation/InvocationRegistry.js';
import { cloudPrincipalStanding } from '../../domains/cats/services/cloud-bridge/cloud-conversation-identity.js';
import { memoryReadRequestDigest } from '../../domains/memory/read-usage/MemoryDirectReadEvidence.js';
import type { PluginCallContext } from '../../domains/plugin/carrier/plugin-call-context.js';
import { requireCallbackPrincipal } from '../callback-auth-prehandler.js';
import { memoryDirectReadRequestSemantics } from '../memory-direct-read-response.js';

const paths = [
  ['POST', '/api/callbacks/person-memory/recall', 'people.recall'],
  ['POST', '/api/callbacks/person-memory/drill', 'people.drill'],
  ['GET', '/api/callbacks/person-memory/proposals/:proposalId/status', 'people.proposal.status'],
] as const;

const readDispatchSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('people.recall'), input: peopleRecallInputSchema }),
  z.object({ operation: z.literal('people.drill'), input: peopleDrillInputSchema }),
  z.object({ operation: z.literal('people.proposal.status'), input: peopleProposalStatusInputSchema }),
]);

type PeopleReadDispatch = z.infer<typeof readDispatchSchema>;

export interface PeopleReadRoutesOptions {
  registry: Pick<InvocationRegistry, 'verify'>;
  agentKeyRegistry?: Pick<AgentKeyRegistry, 'verify'>;
  dispatch(request: PeopleReadDispatch, caller: PluginCallContext): Promise<unknown>;
}

export function registerPeoplePluginReadRoutes(app: FastifyInstance, options: PeopleReadRoutesOptions): void {
  for (const [method, url, operation] of paths) {
    app.route({
      method,
      url,
      async handler(request, reply) {
        const principal = requireCallbackPrincipal(request, reply);
        if (!principal) return;
        const parsed = readDispatchSchema.safeParse({
          operation,
          input: method === 'GET' ? request.params : request.body,
        });
        if (!parsed.success) return reply.status(400).send({ error: 'invalid_request', details: parsed.error.issues });

        const { userId, catId } = principal;
        const invocation = principal.kind === 'invocation' ? request.callbackAuth : undefined;
        const current = async () => {
          if (principal.kind === 'invocation') {
            if (!invocation) return false;
            const verified = await options.registry.verify(principal.invocationId, invocation.callbackToken);
            return (
              verified.ok &&
              verified.record.userId === userId &&
              verified.record.catId === catId &&
              verified.record.threadId === principal.threadId &&
              verified.record.parentInvocationId === principal.parentInvocationId
            );
          }
          const credential = request.headers['x-agent-key-secret'];
          const verified =
            typeof credential === 'string' ? await options.agentKeyRegistry?.verify(credential) : undefined;
          if (!verified?.ok) return false;
          const standing = cloudPrincipalStanding(catRegistry, verified.record);
          return (
            standing !== 'refused' &&
            verified.record.agentKeyId === principal.agentKeyId &&
            verified.record.userId === userId &&
            verified.record.catId === catId &&
            verified.record.scope === principal.scope &&
            (standing === 'cloud') === principal.cloudBoundary
          );
        };
        const scopedPrincipal =
          principal.kind === 'agent_key'
            ? { kind: principal.kind, userId, catId, agentKeyId: principal.agentKeyId }
            : principal;
        const semantics = memoryDirectReadRequestSemantics(request);
        const result = await options.dispatch(parsed.data, {
          userId,
          catId,
          threadId: principal.kind === 'invocation' ? principal.threadId : 'default',
          invocationId: principal.kind === 'invocation' ? principal.invocationId : principal.agentKeyId,
          memoryPeopleRead: {
            principal: scopedPrincipal,
            digest: (items) => memoryReadRequestDigest(scopedPrincipal, semantics, items),
          },
          assertCurrent: async () => {
            if (!(await current())) throw new Error('memory_people_caller_retired');
          },
        });
        const output = peopleOutputSchemas[operation].safeParse(result);
        if (!output.success) return reply.status(503).send({ error: 'Person memory source unavailable' });
        if ('error' in output.data) {
          const { error } = output.data;
          if ('status' in output.data && output.data.status === 409)
            return reply.status(409).send({ error, readRequestId: output.data.readRequestId });
          return reply.status(404).send({ error });
        }
        return output.data;
      },
    });
  }
}
