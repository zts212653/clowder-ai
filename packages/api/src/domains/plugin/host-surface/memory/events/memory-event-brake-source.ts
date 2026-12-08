import {
  eventBrakeSourceCoordinateSchema,
  type MemoryEventBrakeSourcePort,
} from '@clowder-ai/plugin-memory-contract/event';
import {
  type OwnerEventLocationReaders,
  readOwnerEventLocation,
} from '../../../../cats/services/session/source/owner-event-location.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';

export function createMemoryEventBrakeSource(
  options: OwnerEventLocationReaders & {
    pluginInstanceId: string;
    ownerUserId: string;
    assertActivation(): void;
  },
): MemoryEventBrakeSourcePort {
  return {
    async read(value) {
      const coordinate = eventBrakeSourceCoordinateSchema.parse(value);
      options.assertActivation();
      const caller = currentPluginCallContext(options.pluginInstanceId);
      if (
        !caller ||
        caller.catId !== 'user' ||
        caller.userId !== options.ownerUserId ||
        caller.memoryBrakeSourceEventId !== coordinate.eventId
      )
        throw new Error('memory_brake_source_access_denied');
      await caller.assertCurrent();
      const result = await readOwnerEventLocation(options, caller.userId, coordinate);
      await caller.assertCurrent();
      options.assertActivation();
      return result;
    },
  };
}
