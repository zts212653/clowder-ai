import { deploymentDefaults } from '@cat-cafe/shared';
import { agentAdapterReviewSnapshot } from '@clowder-ai/agent-contract';
import { CodexAppServerRpcError } from '../../dist/domains/cats/services/agents/providers/codex-app-server-rpc-error.js';
import { asJsonRecord } from '../../dist/utils/json-record.js';
import { validateCodexAccountConfiguration } from './codex-control-account.js';
/** Hold one admitted connection while a trusted Worker runs the native control protocol. */
export function runCodexAppServerControl(input, run) {
  const { wire, signal, timeoutMs, experimentalApi, publishReview, onNotification } = input;
  return runCodexAppServerInitializedRpc({
    wire,
    signal,
    timeoutMs,
    ...(experimentalApi ? { capabilities: { experimentalApi: true } } : {}),
    onNotification,
    run: (client, initialized) =>
      run({
        ...client,
        initialized,
        ...(publishReview && {
          async publishReview(update) {
            signal.throwIfAborted();
            await publishReview(agentAdapterReviewSnapshot.parse(update));
          },
        }),
      }),
  });
}
/**
 * Bounded initialize-only RPC seam for provider-owned read surfaces.
 *
 * This deliberately has no thread id: callers cannot mutate or infer Clowder AI
 * thread state while discovering provider capabilities.
 */
export async function runCodexAppServerInitializedRpc(input) {
  const pending = new Map();
  let nextRequestId = 1;
  let rejectStream;
  const streamFailure = new Promise((_, reject) => {
    rejectStream = reject;
  });
  void streamFailure.catch(() => {});
  const write = (message) => input.wire.write(message);
  const request = (method, params) => {
    const id = nextRequestId++;
    const response = new Promise((resolve, reject) => pending.set(id, { method, resolve, reject }));
    void response.catch(() => {});
    return write({ id, method, params }).then(() => response);
  };
  const pump = pumpNativeRpcMessages({
    wire: input.wire,
    pending,
    write,
    rejectStream,
    onNotification: input.onNotification,
  }).catch((error) => {
    const failure = error instanceof Error ? error : new Error(String(error));
    rejectStream(failure);
    rejectPending(pending, failure);
  });
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('authoritative_native_rpc_timeout')), Math.max(1, input.timeoutMs));
    timer.unref?.();
  });
  let rejectAbort;
  const aborted = new Promise((_, reject) => {
    rejectAbort = reject;
  });
  void aborted.catch(() => {});
  const onAbort = () => rejectAbort(abortSignalError(input.signal));
  if (input.signal?.aborted) onAbort();
  else input.signal?.addEventListener('abort', onAbort, { once: true });
  const bounded = (operation) => Promise.race([operation, deadline, streamFailure, aborted]);
  try {
    const initialized = await bounded(
      request('initialize', {
        clientInfo: {
          name: 'cat-cafe',
          title: `${deploymentDefaults.brand.displayName} native thread controls`,
          version: '1',
        },
        capabilities: input.capabilities ?? {},
      }),
    );
    await write({ method: 'initialized' });
    await bounded(validateCodexAccountConfiguration(input.wire, (method, params) => bounded(request(method, params))));
    return await bounded(input.run({ request: (method, params) => bounded(request(method, params)) }, initialized));
  } finally {
    if (timer) clearTimeout(timer);
    input.signal?.removeEventListener('abort', onAbort);
    await input.wire.close().catch(async () => input.wire.terminate?.());
    await pump.catch(() => {});
    rejectPending(pending, new Error('authoritative_native_rpc_closed'));
  }
}
function abortSignalError(signal) {
  const reason = signal?.reason;
  return reason instanceof Error ? reason : new Error(typeof reason === 'string' ? reason : 'native_rpc_aborted');
}
async function pumpNativeRpcMessages(input) {
  for await (const value of input.wire.read()) {
    const message = asJsonRecord(value);
    if (!message) continue;
    if (settlePending(message, input.pending)) continue;
    if (await respondToServerRequest(message, input.write)) continue;
    await input.onNotification?.(message);
  }
  const closed = new Error('authoritative_native_rpc_stream_closed');
  input.rejectStream(closed);
  rejectPending(input.pending, closed);
}
function settlePending(message, pending) {
  if (typeof message.id !== 'number' || !(Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))) {
    return false;
  }
  const waiter = pending.get(message.id);
  if (!waiter) return true;
  pending.delete(message.id);
  if (!Object.hasOwn(message, 'error')) {
    waiter.resolve(message.result);
    return true;
  }
  const error = asJsonRecord(message.error);
  waiter.reject(
    new CodexAppServerRpcError({
      method: waiter.method,
      message: typeof error?.message === 'string' ? error.message : 'Codex app-server request failed',
      ...(typeof error?.code === 'number' ? { code: error.code } : {}),
    }),
  );
  return true;
}
async function respondToServerRequest(message, write) {
  const { id, method } = message;
  if (typeof id !== 'number' || typeof method !== 'string') return false;
  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
    await write({ id, result: { decision: 'decline' } });
    return true;
  }
  if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
    await write({ id, result: { decision: 'denied' } });
    return true;
  }
  if (method === 'item/tool/requestUserInput') {
    const params = asJsonRecord(message.params);
    const questions = Array.isArray(params?.questions) ? params.questions : [];
    const ids = questions.map((question) => asJsonRecord(question)?.id);
    if (
      ids.length > 0 &&
      ids.every((questionId) => typeof questionId === 'string' && questionId.startsWith('mcp_tool_call_approval_'))
    ) {
      const answers = Object.fromEntries(ids.map((questionId) => [questionId, { answers: ['__codex_mcp_decline__'] }]));
      await write({ id, result: { answers } });
      return true;
    }
  }
  await write({ id, error: { code: -32601, message: `Unsupported app-server request: ${method}` } });
  return true;
}
function rejectPending(pending, error) {
  for (const waiter of pending.values()) waiter.reject(error);
  pending.clear();
}
