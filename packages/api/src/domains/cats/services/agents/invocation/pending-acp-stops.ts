import type { TurnExecutionRecord } from '../../stores/ports/TurnExecutionStore.js';

/** Host-local proof attached to the original status event, which still carries a plain wire payload. */
export const pendingAcpStops = new WeakMap<object, Promise<TurnExecutionRecord | null>>();
