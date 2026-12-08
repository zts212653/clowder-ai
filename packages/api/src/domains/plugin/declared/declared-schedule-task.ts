import type { ScheduleContribution } from '@clowder-ai/plugin-contract';
import type { TaskSpec_P1 } from '../../../infrastructure/scheduler/types.js';
import { withPluginScheduleContext } from '../carrier/plugin-schedule-context.js';
import type { PluginRuntimeAdmission } from '../carrier/runtime-carrier.js';

type InvokePluginAction = (
  pluginInstanceId: string,
  method: string,
  params: unknown,
  signal?: AbortSignal,
) => Promise<unknown>;

/** The scheduler task a declared `schedule` contribution runs: it invokes the declared action. */
export function scheduleTask(
  admission: PluginRuntimeAdmission,
  contribution: ScheduleContribution,
  invoke: InvokePluginAction,
  activation: AbortSignal,
): TaskSpec_P1 {
  const taskId = `plugin:${admission.packageRecord.pluginId}:schedule:${contribution.id}`;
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
        const pluginInstanceId = admission.instance.pluginInstanceId;
        const signal = AbortSignal.any([activation, context.signal]);
        await withPluginScheduleContext(
          {
            pluginInstanceId,
            contributionId: contribution.id,
            occurrenceId: context.occurrenceId,
            scheduledAt: context.schedule?.scheduledAt ?? undefined,
            assignedCatId: context.assignedCatId,
            signal,
          },
          () => invoke(pluginInstanceId, contribution.action.method, params, signal),
        );
      },
    },
    state: { runLedger: 'sqlite' },
    outcome: { whenNoSignal: 'drop' },
    enabled: () => !activation.aborted,
  };
}
