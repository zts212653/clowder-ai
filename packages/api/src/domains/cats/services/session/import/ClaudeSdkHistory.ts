import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import type { SDKSessionInfo } from '@anthropic-ai/claude-agent-sdk';

/** The SDK resolves its config from the Worker environment. It never changes the Host's selected profile. */
async function withClaudeSdkHistory(root: string, input: { sessionId: string; forkIn?: string }, signal: AbortSignal) {
  signal.throwIfAborted();
  const worker = new Worker(
    `const { parentPort, workerData } = require('node:worker_threads');
     import(workerData.moduleUrl)
       .then((sdk) => workerData.forkIn
         ? sdk.forkSession(workerData.sessionId, { dir: workerData.forkIn })
         : sdk.getSessionInfo(workerData.sessionId))
       .then((value) => parentPort.postMessage(value));`,
    {
      eval: true,
      execArgv: [],
      workerData: { moduleUrl: import.meta.resolve('@anthropic-ai/claude-agent-sdk'), ...input },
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
  return (await withClaudeSdkHistory(root, { sessionId }, signal)) as SDKSessionInfo | undefined;
}

export async function forkClaudeSdkHistory(root: string, cwd: string, sessionId: string, signal: AbortSignal) {
  const fork = await withClaudeSdkHistory(root, { sessionId, forkIn: cwd }, signal);
  return fork !== null && typeof fork === 'object' && 'sessionId' in fork && typeof fork.sessionId === 'string'
    ? fork.sessionId
    : undefined;
}
