import type { FastifyReply, FastifyRequest } from 'fastify';
import type {
  InvocationRecord,
  InvocationRegistry,
} from '../../domains/cats/services/agents/invocation/InvocationRegistry.js';
import type { PluginCallContext } from '../../domains/plugin/carrier/plugin-call-context.js';

export async function withMemoryCallbackContext<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  auth: InvocationRecord,
  registry: InvocationRegistry,
  run: (caller: PluginCallContext, signal: AbortSignal) => Promise<T>,
  options: { allowSuperseded?: true } = {},
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort(new Error('Memory callback closed'));
  const close = () => {
    if (!reply.raw.writableEnded) abort();
  };
  request.raw.once('aborted', abort);
  reply.raw.once('close', close);
  if (request.raw.aborted || reply.raw.destroyed) abort();
  const originMessageId = auth.originTriggerMessageId ?? auth.a2aTriggerMessageId;
  try {
    return await run(
      {
        catId: auth.catId,
        userId: auth.userId,
        threadId: auth.threadId,
        invocationId: auth.invocationId,
        originTriggerMessageId: auth.originTriggerMessageId,
        a2aTriggerMessageId: auth.a2aTriggerMessageId,
        ownerAuthProvenance: auth.ownerAuthProvenance,
        assertCurrent: async () => {
          controller.signal.throwIfAborted();
          const current = await registry.verify(auth.invocationId, auth.callbackToken);
          if (
            !current.ok ||
            current.record.userId !== auth.userId ||
            current.record.catId !== auth.catId ||
            current.record.threadId !== auth.threadId ||
            (current.record.originTriggerMessageId ?? current.record.a2aTriggerMessageId) !== originMessageId ||
            (!options.allowSuperseded && !(await registry.isLatest(auth.invocationId)))
          )
            throw new Error('Memory callback changed');
          controller.signal.throwIfAborted();
        },
        assertWriteCurrent: () => controller.signal.throwIfAborted(),
      },
      controller.signal,
    );
  } finally {
    request.raw.removeListener('aborted', abort);
    reply.raw.removeListener('close', close);
  }
}
