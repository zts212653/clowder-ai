import {
  cueDrillInputSchema,
  cueDrillResultSchema,
  cueHandleIssuer,
  cueOutcomeInputSchema,
  cueOutcomeResultSchema,
  cuePrepareInputSchema,
  cuePrepareResultSchema,
} from '@clowder-ai/plugin-memory-contract/cue';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { InvocationRegistry } from '../../domains/cats/services/agents/invocation/InvocationRegistry.js';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { requireCallbackAuth } from '../callback-auth-prehandler.js';
import { requestLifetime } from '../plugin/plugin-webhook-forwarding-routes.js';

const resultSchemas = { prepare: cuePrepareResultSchema, drill: cueDrillResultSchema, outcome: cueOutcomeResultSchema };
const requestSchemas = {
  prepare: cuePrepareInputSchema.transform((input) => ({ operation: 'cue.prepare' as const, input })),
  drill: cueDrillInputSchema.transform((input) => ({ operation: 'cue.drill' as const, input })),
  outcome: cueOutcomeInputSchema.transform((input) => ({ operation: 'cue.outcome' as const, input })),
};
const CUE_CALLBACK_DEADLINE_MS = 5_000;
const unavailable = { status: 'not_available', delivery: 'unknown', pointers: [] } as const;

async function withinCueCallbackDeadline(
  request: FastifyRequest,
  reply: FastifyReply,
  invoke: (signal: AbortSignal) => ReturnType<MemoryPluginHost['attempt']>,
) {
  const { signal, close } = requestLifetime(request, reply);
  const stopped = new Promise<undefined>((resolve) => {
    if (signal.aborted) resolve(undefined);
    else signal.addEventListener('abort', () => resolve(undefined), { once: true });
  });
  const deadline = setTimeout(close, CUE_CALLBACK_DEADLINE_MS);
  deadline.unref();
  try {
    const outcome = signal.aborted ? undefined : await Promise.race([stopped, invoke(signal)]);
    return signal.aborted ? undefined : outcome;
  } finally {
    clearTimeout(deadline);
    close();
  }
}

function sendCueCallbackOutcome(
  kind: keyof typeof resultSchemas,
  reply: FastifyReply,
  outcome: Awaited<ReturnType<MemoryPluginHost['attempt']>> | undefined,
) {
  const result = outcome?.status === 'returned' && resultSchemas[kind].safeParse(outcome.value);
  if (!result || !result.success) {
    return reply.code(503).send(kind === 'prepare' ? unavailable : { error: 'memory_unavailable' });
  }
  if (typeof result.data.status === 'number') {
    const { status, ...body } = result.data;
    return reply.code(status).send(body);
  }
  return result.data;
}

export function createCuePluginCallback(
  provider: Pick<MemoryPluginHost, 'attempt'>,
  registry: Pick<InvocationRegistry, 'verifyLatest'>,
) {
  return async (kind: keyof typeof requestSchemas, request: FastifyRequest, reply: FastifyReply) => {
    const actor = requireCallbackAuth(request, reply);
    if (!actor) return;
    const parsed = requestSchemas[kind].safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send(
          kind === 'prepare'
            ? { error: 'invalid_preparation', details: parsed.error.flatten() }
            : { error: 'invalid_request', details: parsed.error.issues },
        );
    }

    if (parsed.data.operation !== 'cue.prepare' && cueHandleIssuer(parsed.data.input.handle) === 'host') {
      // Prior Host leases used a process-only key and cannot survive this startup.
      return reply.code(409).send({ error: 'not_available' });
    }

    const { userId, catId, threadId, invocationId, callbackToken, ownerAuthProvenance } = actor;
    const strict = ownerAuthProvenance === 'strict';
    const query =
      strict && parsed.data.operation === 'cue.prepare'
        ? [parsed.data.input.activity, parsed.data.input.query].join(' ')
        : undefined;
    const outcome = await withinCueCallbackDeadline(request, reply, (signal) =>
      provider.attempt(
        parsed.data,
        {
          userId,
          catId,
          threadId,
          invocationId,
          ownerAuthProvenance,
          conversationRead: strict
            ? kind === 'prepare'
              ? { threadId }
              : { threadId, userId, inspectOwnerHistory: true }
            : undefined,
          publicReply: true,
          memorySearch: query === undefined ? undefined : { query, signal },
          originTriggerMessageId: actor.originTriggerMessageId ?? actor.a2aTriggerMessageId,
          assertCurrent: async () => {
            signal.throwIfAborted();
            if (!(await registry.verifyLatest(invocationId, callbackToken)).ok)
              throw new Error('Cue invocation is no longer current');
            signal.throwIfAborted();
          },
        },
        signal,
      ),
    );
    return sendCueCallbackOutcome(kind, reply, outcome);
  };
}

export function registerCuePluginCallbacks(
  app: FastifyInstance,
  provider: Pick<MemoryPluginHost, 'attempt'>,
  registry: Pick<InvocationRegistry, 'verifyLatest'>,
) {
  const forward = createCuePluginCallback(provider, registry);
  for (const kind of ['prepare', 'drill', 'outcome'] as const) {
    app.post(`/api/callbacks/memory-cues/${kind}`, (request, reply) => forward(kind, request, reply));
  }
}
