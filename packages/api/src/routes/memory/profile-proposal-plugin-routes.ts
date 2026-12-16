import {
  profileProposalCaptureDispatchSchema,
  profileProposalCaptureResultSchema,
  profileProposalDecideResultSchema,
  profileProposalGetResultSchema,
  profileProposalsByTargetResultSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { InvocationRegistry } from '../../domains/cats/services/agents/invocation/InvocationRegistry.js';
import { clearL0Cache, clearL0CacheOwner } from '../../domains/cats/services/agents/providers/l0-compiler.js';
import { callMemoryOwner, type MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { isTrustedLocalApiRequest } from '../../utils/loopback-request.js';
import { resolveDirectLocalAuthorizationUserId, resolveSessionUserId } from '../../utils/request-identity.js';
import { requireCallbackAuth } from '../callback-auth-prehandler.js';
import { assertCallbackResponseOpen } from '../callback-message-search-answer-publication.js';

type Provider = Pick<MemoryPluginHost, 'attempt'>;
const proposalParams = z.object({ proposalId: z.string().min(1).max(200) });
const rejectionBody = z.object({ rejectionReason: z.string().trim().min(1).max(500).optional() }).strict();

export function readProfileProposalsByTarget(provider: Provider) {
  return (owner: string, targetPath: string, assertCurrent: () => void) =>
    callMemoryOwner(
      provider,
      { operation: 'profile.proposals.by_target', input: { targetPath } },
      profileProposalsByTargetResultSchema,
      owner,
      { browserAuthority: 'session', assertCurrent },
    );
}

export function registerProfileProposalPluginCapture(
  app: FastifyInstance,
  provider: Provider,
  registry: Pick<InvocationRegistry, 'verify' | 'isLatest'>,
  notify: (owner: string, proposal: { proposalId: string }) => void,
  waitForMemory?: () => Promise<void>,
) {
  app.post('/api/callbacks/propose-profile-update', async (request, reply) => {
    const caller = requireCallbackAuth(request, reply);
    if (!caller) return;
    const command = profileProposalCaptureDispatchSchema.safeParse({
      operation: 'profile.propose',
      input: request.body,
    });
    if (!command.success) {
      const layer = command.error.issues.find((issue) => issue.path.includes('targetLayer'));
      return reply
        .code(400)
        .send(
          layer
            ? { error: 'invalid_target_layer', detail: layer.message }
            : { error: 'Invalid request body', details: command.error.issues },
        );
    }
    const { userId, threadId, catId, invocationId, callbackToken, ownerAuthProvenance } = caller;
    await waitForMemory?.();
    if (!(await registry.isLatest(invocationId))) return { status: 'stale_ignored' };
    const outcome = await provider.attempt(command.data, {
      userId,
      threadId,
      catId,
      invocationId,
      ownerAuthProvenance,
      invocationLatest: true,
      originTriggerMessageId: caller.originTriggerMessageId ?? caller.a2aTriggerMessageId,
      assertCurrent: async () => {
        assertCallbackResponseOpen(request.raw, reply.raw);
        if (!(await registry.verify(invocationId, callbackToken)).ok || !(await registry.isLatest(invocationId))) {
          throw new Error('Profile proposal callback expired');
        }
      },
    });
    if (outcome.status === 'failed') return reply.code(503).send({ error: 'Profile proposal unavailable' });
    const parsed = profileProposalCaptureResultSchema.safeParse(outcome.value);
    if (!parsed.success) return reply.code(503).send({ error: 'Profile proposal unavailable' });
    const result = parsed.data;
    if (!('statusCode' in result)) {
      if ('proposalId' in result && !result.deduped) notify(userId, { proposalId: result.proposalId });
      return result;
    }
    const { statusCode, retryAfter, ...body } = result;
    if (retryAfter !== undefined) reply.header('retry-after', String(retryAfter));
    return reply.code(statusCode).send(body);
  });
}

export function registerProfileProposalPluginDecisions(
  app: FastifyInstance,
  provider: Provider,
  notify: (owner: string, proposal: { proposalId: string; status: 'approved' | 'rejected' }) => void,
) {
  function auth(request: FastifyRequest, reply: FastifyReply) {
    const params = proposalParams.safeParse(request.params);
    if (!params.success) {
      reply.code(400).send({ error: 'Invalid proposalId' });
      return;
    }
    const userId =
      resolveSessionUserId(request) ??
      (isTrustedLocalApiRequest(request) ? resolveDirectLocalAuthorizationUserId(request) : null);
    if (!userId) {
      reply.code(401).send({ error: 'Identity required' });
      return;
    }
    return {
      proposalId: params.data.proposalId,
      caller: {
        userId,
        catId: 'user',
        threadId: 'default',
        invocationId: request.id,
        ownerAuthProvenance: 'strict' as const,
        assertCurrent: async () => {
          assertCallbackResponseOpen(request.raw, reply.raw);
          request.assertSessionCurrent?.();
        },
      },
    };
  }

  app.get('/api/profile-updates/:proposalId', async (request, reply) => {
    const scoped = auth(request, reply);
    if (!scoped) return;
    const outcome = await provider.attempt(
      { operation: 'profile.proposal.get', input: { proposalId: scoped.proposalId } },
      scoped.caller,
    );
    if (outcome.status === 'failed') return reply.code(503).send({ error: 'Profile proposal unavailable' });
    const parsed = profileProposalGetResultSchema.safeParse(outcome.value);
    if (!parsed.success) return reply.code(503).send({ error: 'Profile proposal unavailable' });
    const result = parsed.data;
    if (!('statusCode' in result)) return result;
    const { statusCode, cacheInvalidation: _cache, ...body } = result;
    return reply.code(statusCode).send(body);
  });
  for (const action of ['approve', 'reject'] as const) {
    app.post('/api/profile-updates/:proposalId/' + action, async (request, reply) => {
      const scoped = auth(request, reply);
      if (!scoped) return;
      const { proposalId, caller } = scoped;
      const body = rejectionBody.safeParse(action === 'reject' ? (request.body ?? {}) : {});
      if (!body.success) return reply.code(400).send({ error: 'Invalid request body', details: body.error.issues });
      const outcome = await provider.attempt(
        { operation: 'profile.proposal.decide', input: { proposalId, action, ...body.data } },
        caller,
      );
      if (outcome.status === 'failed') return reply.code(503).send({ error: 'Profile proposal unavailable' });
      const parsed = profileProposalDecideResultSchema.safeParse(outcome.value);
      if (!parsed.success) return reply.code(503).send({ error: 'Profile proposal unavailable' });
      const result = parsed.data;
      const { cacheInvalidation, ...response } =
        'cacheInvalidation' in result ? result : { ...result, cacheInvalidation: undefined };
      if (cacheInvalidation?.sourceCatId) clearL0Cache(cacheInvalidation.sourceCatId, caller.userId);
      else if (cacheInvalidation) clearL0CacheOwner(caller.userId);
      if ('statusCode' in response) {
        const { statusCode, ...failure } = response;
        return reply.code(statusCode).send(failure);
      }
      if (!('deduped' in response)) notify(caller.userId, response);
      return response;
    });
  }
}
