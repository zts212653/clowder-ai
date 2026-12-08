import type { CallbackPrincipal } from '@cat-cafe/shared';

export interface MemoryReadItem {
  family: 'person_entity' | 'event';
  anchor: string;
  sourceRevision: string;
  memoryRevision: string;
}

export class MemoryDirectReadConflict extends Error {}

/** Synchronous so delivery effects run only after accepting the read observation. */
export type MemoryDirectReadAcknowledgement = (
  principal: CallbackPrincipal,
  requestId: string,
  items: readonly MemoryReadItem[],
  requestSemantics: unknown,
) => void;
