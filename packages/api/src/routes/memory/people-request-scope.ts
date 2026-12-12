import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PluginCallContext } from '../../domains/plugin/carrier/plugin-call-context.js';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import type { OwnerBrowserActionContext } from '../owner-memory-browser-auth.js';
import { requestLifetime } from '../plugin/plugin-webhook-forwarding-routes.js';

export async function withPeopleRequest<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  run: (signal: AbortSignal) => Promise<T>,
) {
  const lifetime = requestLifetime(request, reply);
  const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]);
  try {
    if (signal.aborted) return;
    const interrupted = new Promise<undefined>((resolve) => {
      signal.addEventListener('abort', () => resolve(undefined), { once: true });
    });
    return await Promise.race([run(signal), interrupted]);
  } finally {
    lifetime.close();
  }
}

function bindingDigest(domain: string, value: string) {
  return 'sha256:' + createHash('sha256').update(domain).update('\0').update(JSON.stringify(value)).digest('hex');
}

export function attemptPeopleBrowser(
  request: FastifyRequest,
  reply: FastifyReply,
  provider: Pick<MemoryPluginHost, 'attempt'>,
  userId: string,
  command: Parameters<MemoryPluginHost['attempt']>[0],
  authorization?: OwnerBrowserActionContext,
) {
  return withPeopleRequest(request, reply, (signal) => {
    const actionNeedsBinding = command.operation === 'people.owner.action' && command.input.action !== 'redact_item';
    const caller: PluginCallContext = {
      userId,
      catId: 'user',
      threadId: 'default',
      invocationId: request.id,
      memoryPrivateOwnerAccess: true,
      browserAuthority: authorization ? 'confirmed' : 'session',
      ...(authorization &&
        actionNeedsBinding && {
          browserActionBinding: {
            sessionBindingDigest: bindingDigest('f276-owner-session-binding-v1', authorization.sessionBindingId),
            csrfVerificationDigest: bindingDigest('f276-owner-csrf-verification-v1', authorization.csrfToken),
          },
        }),
      signal,
      assertCurrent: async () => {
        signal.throwIfAborted();
        request.assertSessionCurrent?.();
      },
    };
    return provider.attempt(command, caller, signal);
  });
}
