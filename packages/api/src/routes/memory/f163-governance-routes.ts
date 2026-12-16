import { randomUUID } from 'node:crypto';
import {
  type GovernanceDispatchInput,
  governanceDispatchSchema,
  governanceErrorSchema,
  queryReplayDispatchSchema,
  queryReplayResponseSchema,
} from '@clowder-ai/plugin-memory-contract/governance';
import type { FastifyPluginAsync } from 'fastify';
import type { z } from 'zod';
import type { InvocationRegistry } from '../../domains/cats/services/agents/invocation/InvocationRegistry.js';
import type { PluginCallContext } from '../../domains/plugin/carrier/plugin-call-context.js';
import { isTrustedLocalConsoleRequest } from '../../utils/loopback-request.js';
import { requirePrivilegedRouteOwner } from '../../utils/privileged-route-guard.js';
import { registerCallbackAuthHook } from '../callback-auth-prehandler.js';

type F163Dispatch = GovernanceDispatchInput | z.infer<typeof queryReplayDispatchSchema>;

interface F163GovernanceRoutesOptions {
  ownerUserId: string;
  registry: Pick<InvocationRegistry, 'verify'>;
  dispatch(request: F163Dispatch, caller: PluginCallContext): Promise<Record<string, unknown>>;
}

const routes = [
  ['POST', '/api/f163/promote', 'f163.promote', 'admin'],
  ['POST', '/api/f163/compress/scan', 'f163.compress.scan', 'admin'],
  ['POST', '/api/f163/compress/apply', 'f163.compress.apply', 'admin'],
  ['GET', '/api/f163/expand/:anchor', 'f163.expand', 'admin'],
  ['POST', '/api/f163/contradictions/check', 'f163.contradictions.check', 'local'],
  ['POST', '/api/f163/flag-review', 'f163.flag_review', 'local'],
  ['GET', '/api/f163/review-queue', 'f163.review_queue', 'local'],
  ['GET', '/api/f163/health-report', 'f163.health_report', 'local'],
  ['GET', '/api/f163/orphan-edges/dry-run', 'f163.orphan_edges.dry_run', 'local'],
  ['POST', '/api/f163/orphan-edges/apply', 'f163.orphan_edges.apply', 'local'],
  ['POST', '/api/f163/verification/action', 'f163.verification.action', 'local'],
  ['POST', '/api/f163/query-replay', 'f163.query_replay', 'local'],
] as const satisfies ReadonlyArray<readonly ['GET' | 'POST', string, F163Dispatch['operation'], 'admin' | 'local']>;

export const f163GovernanceRoutes: FastifyPluginAsync<F163GovernanceRoutesOptions> = async (app, options) => {
  registerCallbackAuthHook(app, options.registry);
  for (const [method, url, operation, access] of routes) {
    app.route({
      method,
      url,
      async handler(request, reply) {
        if (access === 'local' && !isTrustedLocalConsoleRequest(request)) {
          return reply.status(403).send({ error: 'only allowed from localhost' });
        }
        const replay = operation === 'f163.query_replay';
        const verifiedCallback = operation === 'f163.verification.action' ? request.callbackAuth : undefined;
        const caller = verifiedCallback
          ? {
              userId: verifiedCallback.userId,
              catId: verifiedCallback.catId,
              threadId: verifiedCallback.threadId,
              invocationId: verifiedCallback.invocationId,
              assertCurrent: async () => {
                if (
                  !(await options.registry.verify(verifiedCallback.invocationId, verifiedCallback.callbackToken)).ok
                ) {
                  throw new Error('F163 callback is no longer current');
                }
              },
            }
          : undefined;
        let scope: PluginCallContext;
        if (caller) scope = caller;
        else {
          const gate = requirePrivilegedRouteOwner(request, reply, {
            surface: access === 'admin' ? 'F163 admin routes' : 'F163 audit routes',
          });
          if (!gate.ok) return gate.response;
          scope = {
            userId: gate.userId,
            catId: 'user',
            threadId: 'default',
            invocationId: randomUUID(),
            ...(replay && { ownerAuthProvenance: 'strict' as const, signal: AbortSignal.timeout(5_000) }),
            assertCurrent: async () => {
              request.assertSessionCurrent?.();
            },
          };
        }
        if (scope.userId !== options.ownerUserId)
          return reply.status(403).send({ error: 'The configured owner is required' });
        const input = operation === 'f163.expand' ? request.params : (request.body ?? {});
        const replayBody = request.body as { captureId?: unknown } | undefined;
        const parsed = replay
          ? queryReplayDispatchSchema.safeParse({ operation, input: { captureId: replayBody?.captureId } })
          : governanceDispatchSchema.safeParse({ operation, input });
        if (!parsed.success) {
          return reply
            .status(400)
            .send(
              replay
                ? { error: 'captureId (number) is required' }
                : { error: 'Invalid request', details: parsed.error.issues },
            );
        }
        const value = await options.dispatch(parsed.data, scope);
        if (replay) {
          const result = queryReplayResponseSchema.safeParse(value);
          if (!result.success) return reply.code(503).send({ error: 'KnowledgeResolver not available' });
          return 'status' in result.data
            ? reply.code(result.data.status).send({ error: result.data.error })
            : result.data;
        }
        const failure = governanceErrorSchema.safeParse(value);
        if (failure.success) return reply.status(failure.data.status).send({ error: failure.data.error });
        return value;
      },
    });
  }
};
