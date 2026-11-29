/**
 * F262 Phase C: cat-side "set my own next-turn effort" callback.
 *
 * POST /api/callbacks/set-next-effort
 *   Cat-auth. The cat names a level for ITS OWN next start in THIS thread. Identity (cat, thread, owner) comes only
 *   from the invocation credential; the body carries no target. The effort is stored as a one-shot beside, never
 *   over, the human's per-thread override, and is read-and-cleared at the cat's next start.
 *
 * Gate outcomes (switch off, model not on the trial list, level not allowed, human override present, shared default
 * thread) answer 200 + `status: 'rejected'` with a plain reason, so the cat reacts to it instead of retrying.
 */
import { CLI_EFFORT_VALUES, SELF_EFFORT_WHY_MAX } from '@cat-cafe/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { InvocationRegistry } from '../domains/cats/services/agents/invocation/InvocationRegistry.js';
import type { SelfEffortSettingsService } from '../domains/cats/services/self-effort/SelfEffortSettingsService.js';
import { getSelfEffortSupport } from '../domains/cats/services/self-effort/self-effort-support.js';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import { isSharedDefaultThread } from '../domains/guides/guide-state-access.js';
import { createModuleLogger } from '../infrastructure/logger.js';
import { requireCallbackAuth } from './callback-auth-prehandler.js';

const log = createModuleLogger('self-effort');

// `max` and `ultra` parse on purpose: they get a clear "not yours to choose" answer rather than a bare 400.
const bodySchema = z
  .object({
    effort: z.enum(CLI_EFFORT_VALUES).nullable(),
    why: z.string().trim().max(SELF_EFFORT_WHY_MAX).optional(),
  })
  .strict();

export interface SetNextEffortDeps {
  registry: Pick<InvocationRegistry, 'isLatest'>;
  threadStore: Pick<IThreadStore, 'get' | 'getMemberEffort' | 'setMemberNextEffort'>;
  settings: Pick<SelfEffortSettingsService, 'isEnabled'>;
  now?: () => number;
}

type Rejection = { reason: string; message: string };

export function registerCallbackSetNextEffortRoutes(app: FastifyInstance, deps: SetNextEffortDeps): void {
  const now = deps.now ?? Date.now;

  app.post('/api/callbacks/set-next-effort', async (request, reply) => {
    const record = requireCallbackAuth(request, reply);
    if (!record) return;

    const parsed = bodySchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parsed.error.issues };
    }
    const { effort, why } = parsed.data;
    const where = { evt: 'self_effort_set', threadId: record.threadId, catId: record.catId, requested: effort };
    const reject = (rejection: Rejection) => {
      log.info({ ...where, outcome: 'rejected', reason: rejection.reason }, '[F262] self effort rejected');
      return { status: 'rejected', ...rejection };
    };
    // A superseded invocation must not change the next start of its successor. Checked once here to stop early, and
    // again right before the write below: everything between them awaits, and a newer invocation can become latest
    // (and write its own choice) in that time.
    const stale = async () => !(await deps.registry.isLatest(record.invocationId));
    const staleIgnored = () => {
      log.info({ ...where, outcome: 'stale_ignored' }, '[F262] self effort ignored: invocation superseded');
      return { status: 'stale_ignored' };
    };
    if (await stale()) return staleIgnored();

    const thread = await deps.threadStore.get(record.threadId);
    if (!thread || isSharedDefaultThread(thread))
      return reject({ reason: 'thread_unavailable', message: '这条线程不支持设置思考档位。' });

    const support = getSelfEffortSupport(record.catId);
    if (!support)
      return reject({
        reason: 'model_not_supported',
        message:
          '你当前的模型不在「自己设下一轮档位」的试用名单里（目前只有 Sonnet 5.5 和 Opus 5.5），这次设置不会生效。',
      });
    if (!(await deps.settings.isEnabled(record.userId, record.catId)))
      return reject({
        reason: 'switch_off',
        message: 'co-creator在设置里关掉了「猫自己设下一轮档位」，这次设置不会生效。',
      });

    if (effort === null) {
      if (await stale()) return staleIgnored();
      await deps.threadStore.setMemberNextEffort(record.threadId, record.catId, null);
      log.info({ ...where, outcome: 'cleared' }, '[F262] self effort cleared');
      return { status: 'ok', cleared: true };
    }
    if (!(support.options as readonly string[]).includes(effort))
      return reject({
        reason: 'level_not_allowed',
        message: `你只能选 ${support.options.join(' / ')}；max 只能由co-creator手动设置。`,
      });

    const human = await deps.threadStore.getMemberEffort(record.threadId, record.catId, record.userId);
    if (human)
      return reject({
        reason: 'human_override',
        message: `这条线程里co-creator手动把你的思考档位设成了 ${human}，以他的为准；你的设置不会生效。`,
      });

    // Commit-point fence: the last await before the write.
    if (await stale()) return staleIgnored();
    await deps.threadStore.setMemberNextEffort(record.threadId, record.catId, {
      effort: effort as (typeof support.options)[number],
      setAt: now(),
      ...(why ? { why } : {}),
    });
    log.info({ ...where, outcome: 'accepted', model: support.model }, '[F262] self effort accepted');
    return {
      status: 'ok',
      effort,
      appliesTo: '你在这条线程的下一次启动，只生效一次；之后回到默认档位。当前这一轮不受影响。',
    };
  });
}
