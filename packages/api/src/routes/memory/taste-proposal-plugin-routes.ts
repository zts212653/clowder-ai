import { randomUUID } from 'node:crypto';
import {
  tasteProposalCaptureDispatchSchema,
  tasteProposalCaptureResultSchema,
  tasteProposalDecideResultSchema,
  tasteProposalDecisionInputSchema,
  type tasteProposalDispatchSchema,
  tasteProposalGetResultSchema,
  tasteProposalPreviewResultSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { InvocationRegistry } from '../../domains/cats/services/agents/invocation/InvocationRegistry.js';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveSessionUserId, resolveStrictUserId } from '../../utils/request-identity.js';
import { registerCallbackAuthHook, requireCallbackAuth } from '../callback-auth-prehandler.js';
import { authorizeOwnerBrowserAction } from '../owner-memory-browser-auth.js';

interface TasteProposalRoutesOptions {
  provider: Pick<MemoryPluginHost, 'attempt'>;
  waitForMemory?: () => Promise<void>;
  registry: Pick<InvocationRegistry, 'verify' | 'isLatest'>;
  notifyDecision?(userId: string, result: { proposalId: string; status: 'approved' | 'rejected' }): void;
}

const proposalParams = z.object({ id: z.string().min(1).max(200) });
const sessionRequired = z.object({ status: z.literal(401), error: z.string() }).strict();
const actionUnavailable = { error: 'Taste proposal unavailable' };

export const tasteProposalPluginRoutes: FastifyPluginAsync<TasteProposalRoutesOptions> = async (app, options) => {
  await app.register(async (callbacks) => {
    registerCallbackAuthHook(callbacks, options.registry);
    callbacks.post('/api/callbacks/propose-taste', async (request, reply) => {
      const caller = requireCallbackAuth(request, reply);
      if (!caller) return;
      const command = tasteProposalCaptureDispatchSchema.safeParse({ operation: 'taste.propose', input: request.body });
      if (!command.success)
        return reply.code(400).send({ error: 'Invalid request body', details: command.error.issues });
      await options.waitForMemory?.();
      if (!(await options.registry.isLatest(caller.invocationId))) return { status: 'stale_ignored' };
      const { userId, catId, threadId, invocationId, callbackToken, ownerAuthProvenance } = caller;
      const outcome = await options.provider.attempt(command.data, {
        userId,
        catId,
        threadId,
        invocationId,
        ownerAuthProvenance,
        originTriggerMessageId: caller.originTriggerMessageId ?? caller.a2aTriggerMessageId,
        assertCurrent: async () => {
          if (
            request.raw.aborted ||
            reply.raw.destroyed ||
            !(await options.registry.verify(invocationId, callbackToken)).ok ||
            !(await options.registry.isLatest(invocationId))
          )
            throw new Error('Proposal callback is no longer current');
        },
      });
      if (outcome.status === 'failed') return reply.code(503).send(actionUnavailable);
      const result = tasteProposalCaptureResultSchema.parse(outcome.value);
      if ('statusCode' in result) {
        const { statusCode, retryAfter, ...body } = result;
        if (retryAfter !== undefined) reply.header('retry-after', String(retryAfter));
        return reply.code(statusCode).send(body);
      }
      return result;
    });
  });

  const endpoints = [
    ['GET', '/api/taste-proposals/:id', 'get'],
    ['GET', '/api/taste-proposals/:id/decision-preview', 'preview'],
    ['POST', '/api/taste-proposals/:id/approve', 'approve'],
    ['POST', '/api/taste-proposals/:id/reject', 'reject'],
  ] as const;
  for (const [method, url, action] of endpoints) {
    app.route({
      method,
      url,
      async handler(request, reply) {
        const params = proposalParams.safeParse(request.params);
        if (!params.success) return reply.code(400).send({ error: 'Invalid proposal id' });
        const sessionUser = resolveSessionUserId(request);
        const userId = sessionUser ?? resolveStrictUserId(request);
        if (!userId) return reply.code(401).send({ error: 'Identity required' });
        const proposalId = params.data.id;
        let command: z.infer<typeof tasteProposalDispatchSchema>;
        if (action === 'get' || action === 'preview') {
          command = {
            operation: action === 'get' ? 'taste.proposal.get' : 'taste.proposal.preview',
            input: { proposalId },
          };
        } else {
          const body = request.body ?? {};
          if (typeof body !== 'object' || Array.isArray(body))
            return reply.code(400).send({ error: 'Invalid request body' });
          const parsed = tasteProposalDecisionInputSchema.safeParse({
            ...body,
            action,
            proposalId,
            decidedAt: Date.now(),
          });
          if (!parsed.success)
            return reply.code(400).send({ error: 'Invalid request body', details: parsed.error.issues });
          command = { operation: 'taste.proposal.decide', input: parsed.data };
        }

        const controller = new AbortController();
        const closed = () => controller.abort();
        request.raw.once('aborted', closed);
        reply.raw.once('close', closed);
        try {
          const outcome = await options.provider.attempt(command, {
            userId,
            catId: 'user',
            threadId: 'default',
            invocationId: randomUUID(),
            browserAuthority: sessionUser
              ? authorizeOwnerBrowserAction(request)
                ? 'confirmed'
                : 'session'
              : undefined,
            assertCurrent: async () => controller.signal.throwIfAborted(),
          });
          if (outcome.status === 'failed') return reply.code(503).send(actionUnavailable);
          const lackingSession = sessionRequired.safeParse(outcome.value);
          if (lackingSession.success) return reply.code(401).send({ error: lackingSession.data.error });
          if (action === 'get') {
            const result = tasteProposalGetResultSchema.parse(outcome.value);
            return typeof result.status === 'number' ? sendFailure(result) : result;
          }
          if (action === 'preview') {
            const result = tasteProposalPreviewResultSchema.parse(outcome.value);
            return 'status' in result ? sendFailure(result) : result;
          }
          const result = tasteProposalDecideResultSchema.parse(outcome.value);
          if (typeof result.status === 'number') return sendFailure(result);
          options.notifyDecision?.(userId, { proposalId: result.proposalId, status: result.status });
          if (result.status === 'rejected') return result;
          const { publicIndexProjection, indexProjection, ...approved } = result;
          return publicIndexProjection && indexProjection ? { ...approved, indexProjection } : approved;
        } finally {
          request.raw.removeListener('aborted', closed);
          reply.raw.removeListener('close', closed);
          controller.abort();
        }

        function sendFailure({
          status,
          proposalStatus,
          ...rest
        }: {
          status: number;
          proposalStatus?: string;
          error: string;
          code?: string;
          detail?: string;
        }) {
          return reply.code(status).send({ ...rest, ...(proposalStatus ? { status: proposalStatus } : {}) });
        }
      },
    });
  }
};
