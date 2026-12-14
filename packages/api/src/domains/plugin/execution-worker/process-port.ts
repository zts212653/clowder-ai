import type { ChildProcess } from 'node:child_process';
import { PluginExecutionWorkerError, type RemoteMessage } from './protocol.js';

export interface ExecutionProcessPort {
  postMessage(message: RemoteMessage): void;
  listen(receive: (message: RemoteMessage) => void, lost: (error: Error) => void): () => void;
}

/** Unlike MessagePort, fork IPC cannot transfer shared memory or live streams. */
export function executionProcessPort(channel: ChildProcess | NodeJS.Process): ExecutionProcessPort {
  let onLost: ((error: Error) => void) | undefined;
  return {
    postMessage(message) {
      if (!channel.send || !channel.connected) {
        throw new PluginExecutionWorkerError('Execution process disconnected');
      }
      channel.send(message, undefined, undefined, (error: Error | null) => {
        if (error) onLost?.(error);
      });
    },
    listen(receive, lost) {
      onLost = lost;
      const disconnect = () => lost(new PluginExecutionWorkerError('Execution process disconnected'));
      channel.on('message', receive);
      channel.once('disconnect', disconnect);
      return () => {
        channel.removeListener('message', receive);
        channel.removeListener('disconnect', disconnect);
        onLost = undefined;
      };
    },
  };
}
