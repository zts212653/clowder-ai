import { AsyncLocalStorage } from 'node:async_hooks';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { MessageChannel, Worker } from 'node:worker_threads';
import { childProcessEnvironment } from '../../../utils/child-env/child-node-environment.js';
import { captureWindowsProviderHostContext } from '../../../utils/windows-provider-host.js';
import { currentPluginCallContext, currentPluginOwnerRequestContext } from '../carrier/plugin-call-context.js';
import { currentOwnerOperation, currentOwnerOperationRequest } from '../carrier/plugin-owner-operation-context.js';
import { currentScheduledAction } from '../carrier/plugin-schedule-context.js';
import { type HostErrorRecognition, safeErrorProjection } from '../diagnostics/safe-error-projection.js';
import { executionProcessPort } from './process-port.js';
import { MAX_PENDING_EXECUTION_REQUESTS, PluginExecutionWorkerError, RetainedRemoteValue } from './protocol.js';
import { ExecutionRpcPeer, type RestoreExecutionContext } from './rpc-peer.js';

export type ModuleExecutionWorkerLog = (
  level: 'debug' | 'info' | 'warn' | 'error',
  message: string,
  fields?: Readonly<Record<string, unknown>>,
) => void;

export interface ModuleExecutionWorkerOptions {
  readonly log?: ModuleExecutionWorkerLog;
}

interface ExecutionProcess {
  readonly worker: Worker;
  readonly exited: Promise<Error>;
  transportFailure?: Error;
  loggedFailure?: boolean;
}

interface ReservedCounts {
  business: number;
  teardown: number;
}

interface InstanceWorkerSlot {
  worker: ExecutionProcess | undefined;
  readonly leases: Set<ModuleExecutionLease>;
  readonly reserved: ReservedCounts;
  retiring: Promise<unknown>;
}

const WORKER_ERROR_RECOGNITION: HostErrorRecognition = {
  hostCode: (error) => (error instanceof PluginExecutionWorkerError ? 'PLUGIN_EXECUTION_WORKER_ERROR' : undefined),
};

function safeTransportReason(error: Error): string {
  return error instanceof PluginExecutionWorkerError ? error.message : error.name;
}

/** Isolated lazy execution workers keyed per installation; one disconnected worker fails only its own leases. */
export class ModuleExecutionWorker {
  readonly #baseContext = AsyncLocalStorage.snapshot() as RestoreExecutionContext;
  readonly #slots = new Map<string, InstanceWorkerSlot>();
  readonly #processLeases = new Set<ModuleExecutionLease>();
  readonly #isolation: 'thread' | 'process';
  readonly #environment: NodeJS.Dict<string> | undefined;
  readonly #log: ModuleExecutionWorkerLog | undefined;

  constructor(
    isolationOrEnvironment: 'thread' | 'process' | NodeJS.Dict<string> = 'thread',
    options?: ModuleExecutionWorkerOptions,
  ) {
    this.#isolation = isolationOrEnvironment === 'process' ? 'process' : 'thread';
    this.#environment = typeof isolationOrEnvironment === 'string' ? undefined : isolationOrEnvironment;
    this.#log = options?.log;
  }

  async lease(instanceId: string): Promise<ModuleExecutionLease> {
    if (this.#isolation === 'process') return this.#leaseProcess(instanceId);
    let slot!: InstanceWorkerSlot;
    for (;;) {
      slot = this.#slot(instanceId);
      const retiring = slot.retiring;
      await retiring;
      if (this.#slots.get(instanceId) === slot && retiring === slot.retiring) break;
    }
    let process = slot.worker;
    if (!process) {
      if (slot.leases.size)
        throw new PluginExecutionWorkerError('Close exited execution leases before starting a new generation');
      let worker: Worker;
      try {
        worker = new Worker(this.#bootstrap(), {
          execArgv: [],
          ...(this.#environment === undefined ? {} : { env: this.#environment }),
        });
      } catch (error) {
        this.#cleanupSlotIfEmpty(instanceId, slot);
        throw error;
      }
      let complete!: (error: Error) => void;
      const exited = new Promise<Error>((resolve) => {
        complete = resolve;
      });
      const owned: ExecutionProcess = { worker, exited };
      slot.worker = owned;
      process = owned;
      let failure: Error | undefined;
      worker.on('error', (error) => {
        failure = error;
      });
      worker.on('exit', (code) => {
        const transportReason = owned.transportFailure;
        const error =
          failure ??
          new PluginExecutionWorkerError(
            transportReason
              ? `Execution worker exited (${code}): ${safeTransportReason(transportReason)}`
              : `Execution worker exited (${code})`,
          );
        this.#failed(instanceId, slot, owned, error, {
          exitCode: code,
          ...(transportReason ? { disconnectReason: safeTransportReason(transportReason) } : {}),
          ...(failure ? { workerError: failure } : {}),
        });
        complete(error);
      });
    }
    const { port1, port2 } = new MessageChannel();
    const synchronousState = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
    const owned = process;
    const peer = new ExecutionRpcPeer(port1, {
      synchronousState,
      ...this.#hostPeerOptions(instanceId, slot.reserved),
      onTransportClose: async (reason) => {
        owned.transportFailure ??= reason;
        if (slot.worker === owned && !owned.loggedFailure) {
          owned.loggedFailure = true;
          this.#log?.('warn', 'Module execution worker connection lost; terminating isolated worker', {
            pluginInstanceId: instanceId,
            isolation: 'thread',
            disconnectReason: safeTransportReason(reason),
            error: safeErrorProjection(reason, WORKER_ERROR_RECOGNITION),
          });
        }
        await owned.worker.terminate();
        return owned.exited;
      },
    });
    const lease: ModuleExecutionLease = new ModuleExecutionLease(
      peer,
      (): Promise<void> => this.#release(instanceId, slot, lease),
    );
    slot.leases.add(lease);
    try {
      process.worker.postMessage({ kind: 'open', id: randomUUID(), port: port2, synchronousState }, [port2]);
    } catch (error) {
      await lease.close().catch(() => {});
      throw error;
    }
    return lease;
  }

  async closeAll(): Promise<void> {
    const leases: ModuleExecutionLease[] = [...this.#processLeases];
    for (const slot of this.#slots.values()) leases.push(...slot.leases);
    const results = await Promise.allSettled(leases.map((lease) => lease.close()));
    await Promise.allSettled([...this.#slots.values()].map((slot) => slot.retiring));
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  #slot(instanceId: string): InstanceWorkerSlot {
    let slot = this.#slots.get(instanceId);
    if (!slot) {
      slot = {
        worker: undefined,
        leases: new Set(),
        reserved: { business: 0, teardown: 0 },
        retiring: Promise.resolve(),
      };
      this.#slots.set(instanceId, slot);
    }
    return slot;
  }

  #cleanupSlotIfEmpty(instanceId: string, slot: InstanceWorkerSlot): void {
    if (this.#slots.get(instanceId) === slot && slot.leases.size === 0 && !slot.worker) {
      this.#slots.delete(instanceId);
    }
  }

  #bootstrap() {
    const extension = new URL(import.meta.url).pathname.endsWith('.ts') ? 'ts' : 'js';
    return new URL(`./bootstrap.${extension}`, import.meta.url);
  }

  #leaseProcess(instanceId: string): ModuleExecutionLease {
    const child = fork(this.#bootstrap(), {
      execArgv: [],
      env: childProcessEnvironment(),
      serialization: 'advanced',
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    const reserved: ReservedCounts = { business: 0, teardown: 0 };
    let failure: Error | undefined;
    let disconnectReason: Error | undefined;
    let loggedFailure = false;
    let retiring = false;
    child.on('error', (error) => {
      failure = error;
    });
    const closed = new Promise<Error>((resolve) => {
      // A failed spawn closes without an exit event. A running child closes after exiting.
      child.once('close', (code, signal) => {
        const exitDetail = signal ?? code;
        const error =
          failure ??
          new PluginExecutionWorkerError(
            disconnectReason
              ? `Execution process exited (${exitDetail}): ${safeTransportReason(disconnectReason)}`
              : `Execution process exited (${exitDetail})`,
          );
        if (!retiring && !loggedFailure) {
          loggedFailure = true;
          this.#log?.('warn', 'Module execution process exited unexpectedly', {
            pluginInstanceId: instanceId,
            isolation: 'process',
            ...(code === null ? {} : { exitCode: code }),
            ...(signal === null ? {} : { signal }),
            ...(disconnectReason ? { disconnectReason: safeTransportReason(disconnectReason) } : {}),
            error: safeErrorProjection(failure ?? error, WORKER_ERROR_RECOGNITION),
          });
        }
        resolve(error);
      });
    });
    const terminate = (reason?: Error) => {
      if (reason && !retiring) {
        disconnectReason ??= reason;
        if (!loggedFailure) {
          loggedFailure = true;
          this.#log?.('warn', 'Module execution process connection lost; terminating isolated process', {
            pluginInstanceId: instanceId,
            isolation: 'process',
            disconnectReason: safeTransportReason(reason),
            error: safeErrorProjection(reason, WORKER_ERROR_RECOGNITION),
          });
        }
      }
      if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill('SIGKILL');
      return closed;
    };
    const peer = new ExecutionRpcPeer(executionProcessPort(child), {
      ...this.#hostPeerOptions(instanceId, reserved),
      onTransportClose: (reason) => terminate(reason),
    });
    const lease = new ModuleExecutionLease(peer, async () => {
      retiring = true;
      this.#processLeases.delete(lease);
      await terminate();
    });
    this.#processLeases.add(lease);
    void closed.then((error) => {
      if (!retiring) {
        this.#processLeases.delete(lease);
        lease.failed(error);
      }
    });
    return lease;
  }

  #hostPeerOptions(instanceId: string, reserved: ReservedCounts) {
    return {
      baseContext: this.#baseContext,
      captureContext: () => {
        const caller = currentPluginCallContext(instanceId);
        if (caller?.readOnlyOpening) {
          return () => {
            throw new PluginExecutionWorkerError('Session opening cannot call the Host');
          };
        }
        return caller ||
          currentPluginOwnerRequestContext(instanceId) ||
          currentOwnerOperation(instanceId) ||
          currentScheduledAction(instanceId) ||
          currentOwnerOperationRequest()
          ? (AsyncLocalStorage.snapshot() as RestoreExecutionContext)
          : captureWindowsProviderHostContext();
      },
      reserve: (teardown: boolean) => {
        const lane = teardown ? 'teardown' : 'business';
        if (reserved[lane] >= MAX_PENDING_EXECUTION_REQUESTS)
          throw new PluginExecutionWorkerError('Module execution capacity is busy');
        reserved[lane]++;
        return () => {
          reserved[lane]--;
        };
      },
    };
  }

  #failed(
    instanceId: string,
    slot: InstanceWorkerSlot,
    worker: ExecutionProcess,
    error: Error,
    details: {
      readonly exitCode: number;
      readonly disconnectReason?: string;
      readonly workerError?: Error;
    },
  ): void {
    if (slot.worker !== worker) return;
    slot.worker = undefined;
    if (!worker.loggedFailure) {
      worker.loggedFailure = true;
      this.#log?.('warn', 'Module execution worker exited unexpectedly', {
        pluginInstanceId: instanceId,
        isolation: 'thread',
        exitCode: details.exitCode,
        ...(details.disconnectReason ? { disconnectReason: details.disconnectReason } : {}),
        error: safeErrorProjection(details.workerError ?? error, WORKER_ERROR_RECOGNITION),
      });
    }
    for (const lease of [...slot.leases]) lease.failed(error);
    this.#cleanupSlotIfEmpty(instanceId, slot);
  }

  async #release(instanceId: string, slot: InstanceWorkerSlot, lease: ModuleExecutionLease): Promise<void> {
    slot.leases.delete(lease);
    if (slot.leases.size) return;
    if (!slot.worker) {
      this.#cleanupSlotIfEmpty(instanceId, slot);
      return;
    }
    const worker = slot.worker;
    slot.worker = undefined;
    const retiring = worker.worker.terminate();
    slot.retiring = retiring;
    try {
      await retiring;
    } finally {
      if (slot.retiring === retiring) this.#cleanupSlotIfEmpty(instanceId, slot);
    }
  }
}

/** Explicit close clears callbacks and package references; no request replay or in-process fallback. */
export class ModuleExecutionLease {
  #closing: Promise<void> | undefined;
  #failed: Error | undefined;
  readonly #completion: Promise<Error | undefined>;
  #resolveCompletion!: (error: Error | undefined) => void;
  readonly #exitListeners = new Set<(error: Error) => void>();
  constructor(
    readonly peer: ExecutionRpcPeer,
    private readonly release: () => Promise<void>,
  ) {
    this.#completion = new Promise((resolve) => {
      this.#resolveCompletion = resolve;
    });
  }
  get exited(): boolean {
    return this.#failed !== undefined;
  }
  get failure(): Error | undefined {
    return this.#failed;
  }
  get completion(): Promise<Error | undefined> {
    return this.#completion;
  }
  onExit(listener: (error: Error) => void): void {
    if (this.#failed) listener(this.#failed);
    else this.#exitListeners.add(listener);
  }
  retain(value: unknown): RetainedRemoteValue {
    return new RetainedRemoteValue(value);
  }
  call<T>(method: string, ...args: readonly unknown[]): Promise<T> {
    return this.peer.call(method, args) as Promise<T>;
  }
  failed(error: Error): void {
    this.#failed = error;
    this.peer.close(error);
    for (const listener of this.#exitListeners) listener(error);
    this.#exitListeners.clear();
    this.#resolveCompletion(error);
  }
  close(): Promise<void> {
    this.#closing ??= (async () => {
      const [failures] = await Promise.all([this.peer.close(), this.release()]);
      this.#exitListeners.clear();
      this.#resolveCompletion(undefined);
      if (failures.length) throw new AggregateError(failures, 'Host execution stream cleanup failed');
    })();
    return this.#closing;
  }
}
