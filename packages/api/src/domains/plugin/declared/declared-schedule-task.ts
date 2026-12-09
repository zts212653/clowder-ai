import type { ScheduleContribution } from '@clowder-ai/plugin-contract';
import type { TaskSpec_P1 } from '../../../infrastructure/scheduler/types.js';
import { withScheduledAction } from '../carrier/plugin-schedule-context.js';
import type { PluginRuntimeAdmission } from '../carrier/runtime-carrier.js';

export function declaredScheduleTaskId(pluginId: string, contributionId: string) {
  return `plugin:${pluginId}:schedule:${contributionId}`;
}

type InvokePluginAction = (pluginInstanceId: string, method: string, params: unknown) => Promise<unknown>;

/** The scheduler task a declared `schedule` contribution runs: it invokes the declared action. */
export function scheduleTask(
  admission: PluginRuntimeAdmission,
  contribution: ScheduleContribution,
  invoke: InvokePluginAction,
  activation: AbortSignal,
  timeZone: () => string = () => 'UTC',
): TaskSpec_P1 {
  const taskId = declaredScheduleTaskId(admission.packageRecord.pluginId, contribution.id);
  const params = contribution.action.params ?? {};
  return {
    id: taskId,
    profile: 'poller',
    trigger:
      contribution.schedule.kind === 'interval'
        ? { type: 'interval', ms: contribution.schedule.everyMs }
        : { type: 'cron', expression: contribution.schedule.expression },
    admission: {
      gate: async () => ({
        run: true,
        workItems: [{ signal: structuredClone(params), subjectKey: contribution.id }],
      }),
    },
    run: {
      overlap: contribution.policy.overlap,
      timeoutMs: contribution.policy.timeoutMs,
      execute: async (params, _subjectKey, context) => {
        const { pluginInstanceId } = admission.instance;
        const { method } = contribution.action;
        const invocation = new AbortController();
        const signal = AbortSignal.any([activation, context.signal, invocation.signal]);
        try {
          await withScheduledAction(
            {
              pluginInstanceId,
              method,
              contributionId: contribution.id,
              occurrenceId: context.occurrenceId,
              scheduledAt: context.schedule?.scheduledAt ?? undefined,
              timeZone: timeZone(),
              signal,
              ...(context.deliver ? { deliver: context.deliver } : {}),
            },
            () => invoke(pluginInstanceId, method, params),
          );
        } finally {
          invocation.abort();
        }
      },
    },
    state: { runLedger: 'sqlite' },
    outcome: { whenNoSignal: 'drop' },
    enabled: () => !activation.aborted,
  };
}
