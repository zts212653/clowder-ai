import type { RedisClient } from '@cat-cafe/shared/utils';
import type { IMessageStore } from '../../../stores/ports/MessageStore.js';
import { MemoryEgressRecentStore, RedisEgressRecentStore } from './EgressRecentStore.js';
import { createEgressAlertNotifier } from './egress-alert-notice.js';
import { loopbackProxyPorts, readNettop, readProcessTable } from './host-readings.js';
import { InvocationEgressMeter } from './InvocationEgressMeter.js';
import { readProcessMarkers } from './process-markers.js';

/** Per-process byte counts come from macOS `nettop`; elsewhere the meter is absent and nothing is shown. */
export function createInvocationEgressMeter(deps: {
  /** The port the API listens on; cats' calls back into it are never outbound. */
  apiPort?: number;
  redis?: RedisClient;
  messageStore: IMessageStore;
  socketManager?: { broadcastToRoom(room: string, event: string, data: unknown): void };
}): InvocationEgressMeter | undefined {
  if (process.platform !== 'darwin') return undefined;
  const proxyPorts = loopbackProxyPorts();
  return new InvocationEgressMeter({
    recentStore: deps.redis ? new RedisEgressRecentStore(deps.redis) : new MemoryEgressRecentStore(),
    notifyAlert: createEgressAlertNotifier({
      messageStore: deps.messageStore,
      ...(deps.socketManager ? { socketManager: deps.socketManager } : {}),
    }),
    readProcessTable,
    readMarkers: readProcessMarkers,
    readNettop: (pids) => readNettop(pids, proxyPorts),
    ...(deps.apiPort ? { homePorts: new Set([deps.apiPort]) } : {}),
  });
}
