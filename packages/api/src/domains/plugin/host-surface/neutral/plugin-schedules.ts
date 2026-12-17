import { z } from 'zod';
import { createModuleLogger } from '../../../../infrastructure/logger.js';
import type { TaskExecutionAdmissionOutcome } from '../../../../infrastructure/scheduler/TaskRunnerV2.js';
import { currentPluginCallContext, withoutPluginCallContext } from '../../carrier/plugin-call-context.js';

const logger = createModuleLogger('plugin/schedules');
const scheduleRequest = z.object({ contributionId: z.string().min(1) }).strict();

export interface PluginSchedulesHost {
  triggerOwn(input: { readonly contributionId: string }): Promise<void>;
}

export function createPluginSchedules(options: {
  pluginInstanceId: string;
  ownerUserId: string;
  assertCurrent(): Promise<void>;
  trigger(contributionId: string): Promise<TaskExecutionAdmissionOutcome>;
}): PluginSchedulesHost {
  return {
    async triggerOwn(input) {
      const { contributionId } = scheduleRequest.parse(input);
      const caller = currentPluginCallContext(options.pluginInstanceId);
      if (
        caller?.userId !== options.ownerUserId ||
        caller.catId !== 'user' ||
        caller.ownerAuthProvenance !== 'strict' ||
        caller.readOnlyOpening
      )
        throw new Error('Schedule trigger requires a current owner action');
      await options.assertCurrent();
      await caller.assertCurrent();
      caller.signal?.throwIfAborted();
      const submitted = withoutPluginCallContext(() => options.trigger(contributionId));
      void submitted.catch((error: unknown) => logger.warn({ err: error, contributionId }, 'Plugin schedule failed'));
    },
  };
}
