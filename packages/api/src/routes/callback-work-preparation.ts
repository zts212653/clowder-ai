import { cuePrepareResultSchema, type cueToolDispatchSchema } from '@clowder-ai/plugin-memory-contract/cue';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type {
  InvocationRecord,
  InvocationRegistry,
} from '../domains/cats/services/agents/invocation/InvocationRegistry.js';
import type { MemoryCueDrillCoordinate } from '../domains/memory/cue/MemoryCueDrillHandleService.js';
import type { MemoryCueInvalidationReason } from '../domains/memory/cue/MemoryCueEpisodeStore.js';
import type { MemoryPluginHost } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { requireCallbackAuth } from './callback-auth-prehandler.js';
import { withMemoryCallbackContext } from './memory/memory-callback-context.js';

export const preparationBodySchema = z
  .object({
    activity: z.enum(['html', 'video']),
    query: z.string().trim().min(1).max(500),
  })
  .strict();

export interface WorkPreparationCallback {
  recordInvalidation(
    coordinate: MemoryCueDrillCoordinate,
    reason: MemoryCueInvalidationReason,
    occurredAt: number,
  ): void | Promise<void>;
  recordRead(coordinate: MemoryCueDrillCoordinate, requestId: string, occurredAt: number): void | Promise<void>;
  prepare(
    input: z.infer<typeof preparationBodySchema> & {
      auth: InvocationRecord;
      receivedAt: number;
      signal: AbortSignal;
    },
  ): Promise<unknown>;
}

export interface CueCallbackDispatcher {
  readonly registry: InvocationRegistry;
  readonly provider: Pick<MemoryPluginHost, 'attempt'>;
}

export async function dispatchMemoryCueCallback(
  options: CueCallbackDispatcher,
  request: FastifyRequest,
  reply: FastifyReply,
  auth: InvocationRecord,
  command: z.infer<typeof cueToolDispatchSchema>,
  receivedAt: number,
) {
  const result = await withMemoryCallbackContext(request, reply, auth, options.registry, (caller, signal) =>
    options.provider.attempt(command, { ...caller, memoryCueTools: { ...command, receivedAt, signal } }, signal),
  );
  return result.status === 'failed' ? undefined : result.value;
}

export function registerCallbackWorkPreparation(
  app: FastifyInstance,
  preparation: Pick<WorkPreparationCallback, 'prepare'> | undefined,
  now: () => number,
  plugin?: CueCallbackDispatcher,
): void {
  app.post('/api/callbacks/memory-cues/prepare', async (request, reply) => {
    const auth = requireCallbackAuth(request, reply);
    if (!auth) return;
    const receivedAt = now();
    const parsed = preparationBodySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_preparation', details: parsed.error.flatten() });
    if (plugin) {
      const raw = await dispatchMemoryCueCallback(
        plugin,
        request,
        reply,
        auth,
        { operation: 'cue.prepare', input: parsed.data },
        receivedAt,
      );
      const result = cuePrepareResultSchema.safeParse(raw);
      return result.success ? result.data : { status: 'not_available', delivery: 'unknown', pointers: [] };
    }
    if (!preparation) return { status: 'not_available', delivery: 'unknown', pointers: [] };
    const controller = new AbortController();
    const abort = () => controller.abort();
    const closed = () => {
      if (!reply.raw.writableFinished) abort();
    };
    request.raw.once('aborted', abort);
    reply.raw.once('close', closed);
    try {
      return await preparation.prepare({ ...parsed.data, auth, receivedAt, signal: controller.signal });
    } finally {
      request.raw.off('aborted', abort);
      reply.raw.off('close', closed);
    }
  });
}
