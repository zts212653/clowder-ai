import type { CallbackPrincipal } from '@cat-cafe/shared';
import { peopleOutputSchemas } from '@clowder-ai/plugin-memory-contract/people';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { agentKeyExplicitPostProducer } from '../../domains/cats/services/stores/message-content/message-rich-attachment.js';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import {
  type AgentKeyAuthRegistry,
  type CallbackAuthRegistry,
  requireCallbackPrincipal,
} from '../callback-auth-prehandler.js';
import { memoryDirectReadRequestSemantics } from '../memory-direct-read-response.js';
import { drillSchema, invalid, recallSchema } from '../person-memory-lifecycle-route-contract.js';
import { withPeopleRequest } from './people-request-scope.js';

export async function attemptPeopleCallback(
  request: FastifyRequest,
  reply: FastifyReply,
  provider: Pick<MemoryPluginHost, 'attempt'>,
  registry: Pick<CallbackAuthRegistry, 'verify'>,
  principal: CallbackPrincipal,
  command: Parameters<MemoryPluginHost['attempt']>[0],
  agentKeys?: AgentKeyAuthRegistry,
) {
  const auth = request.callbackAuth;
  return withPeopleRequest(request, reply, (signal) =>
    provider.attempt(
      command,
      {
        userId: principal.userId,
        catId: principal.catId,
        threadId: principal.kind === 'invocation' ? principal.threadId : 'default',
        invocationId: principal.kind === 'invocation' ? principal.invocationId : principal.agentKeyId,
        ...(principal.kind === 'agent_key' && {
          explicitPostProducer: agentKeyExplicitPostProducer(principal.agentKeyId),
        }),
        ownerAuthProvenance: auth?.ownerAuthProvenance,
        originTriggerMessageId: auth?.originTriggerMessageId ?? auth?.a2aTriggerMessageId,
        signal,
        assertCurrent: async () => {
          signal.throwIfAborted();
          if (principal.kind === 'invocation') {
            if (!auth || !(await registry.verify(principal.invocationId, auth.callbackToken)).ok)
              throw new Error('Person memory invocation is no longer current');
          } else {
            const secret = request.headers['x-agent-key-secret'];
            const token = Array.isArray(secret) ? secret[0] : secret;
            const current = token ? await agentKeys?.verify(token) : undefined;
            if (!current?.ok || current.record.agentKeyId !== principal.agentKeyId)
              throw new Error('Person memory agent key is no longer current');
          }
          signal.throwIfAborted();
        },
      },
      signal,
    ),
  );
}

export function registerPeopleCallbackReadRoutes(
  app: FastifyInstance,
  provider: Pick<MemoryPluginHost, 'attempt'>,
  registry: Pick<CallbackAuthRegistry, 'verify'>,
  agentKeys?: AgentKeyAuthRegistry,
) {
  for (const method of ['recall', 'drill'] as const) {
    app.post(`/api/callbacks/person-memory/${method}`, async (request, reply) => {
      const actor = requireCallbackPrincipal(request, reply);
      if (!actor) return;
      const parsed = (method === 'recall' ? recallSchema : drillSchema).safeParse(request.body);
      if (!parsed.success) return invalid(reply, parsed.error);

      const { kind, userId, catId } = actor;
      const principal =
        kind === 'invocation'
          ? {
              kind,
              userId,
              catId,
              threadId: actor.threadId,
              invocationId: actor.invocationId,
              parentInvocationId: actor.parentInvocationId,
            }
          : { kind, userId, catId, agentKeyId: actor.agentKeyId };
      const requestSemantics = memoryDirectReadRequestSemantics(request);
      // Legacy query authentication is verified before dispatch. Keep the credential in Host.
      const { callbackToken: _credential, ...query } = requestSemantics.query as Record<string, unknown>;
      const acknowledgement = { principal, requestSemantics: { ...requestSemantics, query } };
      const command =
        'alias' in parsed.data
          ? { operation: 'people.recall' as const, input: parsed.data, acknowledgement }
          : { operation: 'people.drill' as const, input: parsed.data, acknowledgement };
      const outcome = await attemptPeopleCallback(request, reply, provider, registry, actor, command, agentKeys);
      const result = outcome?.status === 'returned' && peopleOutputSchemas[command.operation].safeParse(outcome.value);
      if (!result || !result.success) return reply.code(503).send({ error: 'person_memory_unavailable' });
      if (result.data.status === 409) {
        const { error, readRequestId } = result.data;
        return reply.code(409).send({ error, readRequestId });
      }
      return result.data;
    });
  }
}
