import { deploymentDefaults } from '@cat-cafe/shared';
import { asJsonRecord, type JsonRecord } from '../../../../../utils/json-record.js';
import type { AgentCarrierSession } from '../../types.js';
import { validateCodexAccountConfiguration } from './codex-app-server-account-configuration.js';
import { CodexAppServerRpcError } from './codex-app-server-rpc-error.js';

interface PendingRequest {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

export interface CodexAppServerNativeRpcClient {
  request(method: string, params: JsonRecord): Promise<unknown>;
}

/** One bounded, exact-runtime app-server control session shared by Phase C controls. */
export async function runCodexAppServerNativeRpc<T>(input: {
  readonly wire: AgentCarrierSession;
  readonly threadId: string;
  readonly timeoutMs: number;
  readonly capabilities?: JsonRecord;
  readonly signal?: AbortSignal;
  readonly run: (client: CodexAppServerNativeRpcClient, resumed: unknown) => Promise<T>;
  readonly onNotification?: (message: JsonRecord) => void | Promise<void>;
}): Promise<T> {
  return runCodexAppServerInitializedRpc({
    wire: input.wire,
    timeoutMs: input.timeoutMs,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.capabilities ? { capabilities: input.capabilities } : {}),
    ...(input.onNotification ? { onNotification: input.onNotification } : {}),
    run: async (client) => {
      const resumed = await client.request('thread/resume', { threadId: input.threadId });
      assertRejoinedThread(resumed, input.threadId);
      return input.run(client, resumed);
    },
  });
}

/**
 * Bounded initialize-only RPC seam for provider-owned read surfaces.
 *
 * This deliberately has no thread id: callers cannot mutate or infer Clowder AI
 * thread state while discovering provider capabilities.
 */
export async function runCodexAppServerInitializedRpc<T>(input: {
  readonly wire: AgentCarrierSession;
  readonly timeoutMs: number;
  readonly capabilities?: JsonRecord;
  readonly signal?: AbortSignal;
  readonly run: (client: CodexAppServerNativeRpcClient, initialized: unknown) => Promise<T>;
  readonly onNotification?: (message: JsonRecord) => void | Promise<void>;
}): Promise<T> {
  const pending = new Map<number, PendingRequest>();
  let nextRequestId = 1;
  let rejectStream!: (error: Error) => void;
  const streamFailure = new Promise<never>((_, reject) => {
    rejectStream = reject;
  });
  void streamFailure.catch(() => {});

  const write = (message: JsonRecord): Promise<void> => input.wire.write(message);
  const request = (method: string, params: JsonRecord): Promise<unknown> => {
    const id = nextRequestId++;
    const response = new Promise<unknown>((resolve, reject) => pending.set(id, { method, resolve, reject }));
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

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('authoritative_native_rpc_timeout')), Math.max(1, input.timeoutMs));
    timer.unref?.();
  });
  let rejectAbort!: (error: Error) => void;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  void aborted.catch(() => {});
  const onAbort = (): void => rejectAbort(abortSignalError(input.signal));
  if (input.signal?.aborted) onAbort();
  else input.signal?.addEventListener('abort', onAbort, { once: true });
  const bounded = <V>(operation: Promise<V>): Promise<V> => Promise.race([operation, deadline, streamFailure, aborted]);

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

function abortSignalError(signal: AbortSignal | undefined): Error {
  const reason = signal?.reason;
  return reason instanceof Error ? reason : new Error(typeof reason === 'string' ? reason : 'native_rpc_aborted');
}

function assertRejoinedThread(result: unknown, expectedThreadId: string): void {
  const thread = asJsonRecord(asJsonRecord(result)?.thread);
  if (thread?.id !== expectedThreadId) throw new Error('authoritative_native_rpc_rejoin_mismatch');
}

async function pumpNativeRpcMessages(input: {
  readonly wire: AgentCarrierSession;
  readonly pending: Map<number, PendingRequest>;
  readonly write: (message: JsonRecord) => Promise<void>;
  readonly rejectStream: (error: Error) => void;
  readonly onNotification?: (message: JsonRecord) => void | Promise<void>;
}): Promise<void> {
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

function settlePending(message: JsonRecord, pending: Map<number, PendingRequest>): boolean {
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

async function respondToServerRequest(
  message: JsonRecord,
  write: (message: JsonRecord) => Promise<void>,
): Promise<boolean> {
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
      ids.every((questionId): questionId is string =>
        typeof questionId === 'string' && questionId.startsWith('mcp_tool_call_approval_'),
      )
    ) {
      const answers = Object.fromEntries(ids.map((questionId) => [questionId, { answers: ['__codex_mcp_decline__'] }]));
      await write({ id, result: { answers } });
      return true;
    }
  }
  await write({ id, error: { code: -32601, message: `Unsupported app-server request: ${method}` } });
  return true;
}

function rejectPending(pending: Map<number, PendingRequest>, error: Error): void {
  for (const waiter of pending.values()) waiter.reject(error);
  pending.clear();
}
