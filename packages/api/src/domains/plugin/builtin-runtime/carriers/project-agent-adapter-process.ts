import { addAbortListener } from 'node:events';
import { Readable } from 'node:stream';
import { type AgentAdapterNativeRuntime, agentAdapterPlannedProcessRequestSchema } from '@clowder-ai/agent-contract';
import { z } from 'zod';
import { createModuleLogger } from '../../../../infrastructure/logger.js';
import { RetainedRemoteValue } from '../../execution-worker/protocol.js';
import { ExternalPluginRuntimeError } from '../../external-runtime/types.js';

const log = createModuleLogger('plugin/agent-process');
const launchRequest = z.strictObject({ hostSessionId: z.string().min(1), args: z.array(z.string()) });

export function projectAgentAdapterProcess(
  open: NonNullable<AgentAdapterNativeRuntime['openProcess']>,
  operation: AbortSignal,
  activation: AbortSignal | undefined,
) {
  return async (input: unknown, signal: unknown) => {
    if (!activation)
      throw new ExternalPluginRuntimeError('INSTANCE_NOT_RUNNABLE', 'Agent process activation unavailable');
    if (!(signal instanceof AbortSignal)) throw new TypeError('Agent process launch requires an AbortSignal');
    const planned = agentAdapterPlannedProcessRequestSchema.safeParse(input);
    const request = planned.success ? { ...planned.data, args: [] } : launchRequest.parse(input);
    const startup = AbortSignal.any([operation, activation, signal]);
    startup.throwIfAborted();
    const child = await open(request, startup);

    // A later turn can send Stop over the same process after the opening action ends.
    const stdout = Readable.from(child.stdout, { objectMode: false });
    const stderr = Readable.from(child.stderr, { objectMode: false });
    let closed = false;
    let exited = false;
    let termination: Promise<void> | undefined;
    const onExit = () => {
      closed = exited = true;
      abort[Symbol.dispose]();
    };
    const terminate = () => {
      closed = true;
      if (exited) return Promise.resolve();
      return (termination ??= Promise.resolve()
        .then(() => child.terminate())
        .then(onExit)
        .catch((error) => {
          termination = undefined;
          throw error;
        }));
    };
    const close = () => {
      stdout.destroy();
      stderr.destroy();
      void terminate().catch(() => log.warn('Agent adapter process termination failed'));
    };
    const abort = addAbortListener(activation, close);
    const outcome = (async () => {
      for await (const result of child.exit) {
        onExit();
        return result;
      }
      throw new Error('Agent adapter process closed without an exit status');
    })();
    void outcome.catch(close);
    const assertOpen = () => {
      activation.throwIfAborted();
      if (closed) throw new DOMException('Agent process has closed', 'InvalidStateError');
    };

    if (startup.aborted) {
      stdout.destroy();
      stderr.destroy();
      await terminate();
      startup.throwIfAborted();
    }

    return new RetainedRemoteValue({
      stdout,
      stderr,
      exit: Readable.from([outcome], { highWaterMark: 1 }),
      async write(chunk: unknown) {
        assertOpen();
        if (!(chunk instanceof Uint8Array)) throw new TypeError('Agent process input must contain bytes');
        await child.write(chunk);
      },
      ...(child.writeFrozenInput && {
        async writeFrozenInput() {
          assertOpen();
          await child.writeFrozenInput?.();
        },
      }),
      async endInput() {
        assertOpen();
        await child.endInput();
      },
      terminate,
    });
  };
}
