import {
  type OwnerEventLocationReaders,
  readOwnerEventLocation,
  unavailableOwnerEventLocation,
} from '../domains/cats/services/session/source/owner-event-location.js';
import type { EventMemoryPort } from '../domains/memory/event/event-memory-port.js';

export interface BrakeSourceReaders extends OwnerEventLocationReaders {
  eventMemoryStore: Pick<EventMemoryPort, 'getEvent'>;
}

export async function readBrakeSource(eventId: string, owner: string, readers: BrakeSourceReaders) {
  const event = await readers.eventMemoryStore.getEvent(eventId, owner);
  if (!event || event.ownerUserId !== owner || event.trigger !== 'human_brake' || event.confidence === 'low')
    return unavailableOwnerEventLocation;
  return readOwnerEventLocation(readers, owner, event);
}
