import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { InvocationRecord } from '../domains/cats/services/agents/invocation/InvocationRegistry.js';
import {
  WatcherShadowInactive,
  WatcherShadowSealed,
  WatcherShadowUnverified,
  withWatcherShadowEffect,
} from '../domains/concierge/watcher/shadow/watcher-shadow-effect.js';
import type { WatcherShadowChannel } from '../domains/concierge/watcher/shadow/watcher-shadow-policy.js';
import { watcherRememberForwardParent } from './watcher-remember-forward.js';

const CHANNELS: Readonly<Record<string, WatcherShadowChannel>> = {
  '/api/callbacks/watcher-nudge': 'nudge',
  '/api/callbacks/remember': 'remember',
  '/api/callbacks/propose-profile-update': 'remember',
  '/api/callbacks/propose-taste': 'remember',
  '/api/callbacks/memory-matters/write': 'remember',
  '/api/callbacks/suggestions': 'suggestion',
  '/api/callbacks/suggestion-receipts': 'suggestion',
  '/api/callbacks/desk-deliveries': 'desk',
};

interface Boundary {
  capture(
    auth: InvocationRecord,
    channel: WatcherShadowChannel,
    route: string,
    payload: unknown,
  ): Promise<{ sealed: boolean; caseId?: string; finish?(status: number): Promise<void> }>;
  stop(invocationId: string): void;
}

/** Wrap the handler, but capture only when its original domain reaches the write barrier. */
export function registerWatcherShadowBoundary(app: FastifyInstance, boundary: Boundary): void {
  const sealed = new WeakMap<FastifyRequest, string>();
  app.addHook('onRoute', (options) => {
    const channel = CHANNELS[options.url];
    if (!channel || !(Array.isArray(options.method) ? options.method : [options.method]).includes('POST')) return;
    const handler = options.handler;
    options.handler = async function (request, reply) {
      const auth = request.callbackAuth;
      if (auth?.toolExecutionPolicy?.mode !== 'watcher_panel') return handler.call(this, request, reply);
      const parent = watcherRememberForwardParent(request);
      const body = structuredClone(parent?.body ?? request.body);
      if (body && typeof body === 'object') {
        for (const key of ['callbackToken', 'invocationId']) delete (body as Record<string, unknown>)[key];
      }
      let outcome: Awaited<ReturnType<Boundary['capture']>> | undefined;
      let failed = false;
      try {
        return await withWatcherShadowEffect(
          async () => {
            const result = (outcome = await boundary.capture(
              auth,
              channel,
              parent ? '/api/callbacks/remember' : options.url,
              body,
            ));
            if (!result.sealed) return;
            sealed.set(parent ?? request, auth.invocationId);
            throw new WatcherShadowSealed(result.caseId);
          },
          async () => handler.call(this, request, reply),
        );
      } catch (error) {
        if (error instanceof WatcherShadowUnverified)
          return reply.code(500).send({
            error: 'watcher_round_unverified',
            performed: false,
            delivered: false,
            ...(error.caseId ? { caseId: error.caseId } : {}),
          });
        if (error instanceof WatcherShadowInactive)
          return reply.code(409).send({ error: 'watcher_round_inactive', performed: false, delivered: false });
        if (!(error instanceof WatcherShadowSealed)) {
          failed = true;
          throw error;
        }
        return reply.code(200).send({
          accepted: true,
          sealed: true,
          performed: false,
          delivered: false,
          caseId: error.caseId,
          note: '已封存为收网实验首条；没有写入记忆、提案或桌面，也没有递给工作猫。本次守望到此结束。',
        });
      } finally {
        await outcome?.finish?.(failed ? 500 : reply.statusCode);
      }
    };
    const after = options.onResponse
      ? Array.isArray(options.onResponse)
        ? options.onResponse
        : [options.onResponse]
      : [];
    options.onResponse = [
      ...after,
      async (request) => {
        const invocationId = sealed.get(request);
        if (invocationId) boundary.stop(invocationId);
      },
    ];
  });
}
