import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import type { SDKSessionInfo } from '@anthropic-ai/claude-agent-sdk';

/** The SDK resolves its config from the Worker environment. It never changes the Host's selected profile. */
async function withClaudeSdkHistory(root: string, sessionId: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const worker = new Worker(
    `const { parentPort, workerData } = require('node:worker_threads');
     import(workerData.moduleUrl)
       .then((sdk) => sdk.getSessionInfo(workerData.sessionId))
       .then((value) => parentPort.postMessage(value));`,
    {
      eval: true,
      execArgv: [],
      workerData: { moduleUrl: import.meta.resolve('@anthropic-ai/claude-agent-sdk'), sessionId },
      env: { CLAUDE_CONFIG_DIR: root },
    },
  );
  try {
    const [value] = await once(worker, 'message', { signal });
    return value as unknown;
  } finally {
    await worker.terminate();
  }
}

export async function readClaudeSdkSessionInfo(root: string, sessionId: string, signal: AbortSignal) {
  return (await withClaudeSdkHistory(root, sessionId, signal)) as SDKSessionInfo | undefined;
}
