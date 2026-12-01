import { Worker } from 'node:worker_threads';
import { stateRequest } from '../diagnostics/state-work-context.js';
import { HostBrokerError } from '../host-broker/types.js';
import { PluginInventoryError } from '../host-inventory/types.js';
import type { StateDomain, StateRequest, StateResponse } from './protocol.js';

export class PluginStateWorkerExit extends Error {}

function responseError({ name, message, code }: Extract<StateResponse, { error: unknown }>['error']): Error {
  if (name === 'PluginInventoryError') return new PluginInventoryError(code as PluginInventoryError['code'], message);
  if (name === 'HostBrokerError') return new HostBrokerError(code as HostBrokerError['code'], message);
  return Object.assign(new Error(message), { name, ...(code ? { code } : {}) });
}

/** One lazy worker per Host composition. Pending work keeps it alive; idle state does not. */
export class PluginStateClient {
  private worker?: Worker;
  private sequence = 0;
  private readonly opened = new Map<string, Promise<void>>();
  private workerError?: Error;
  get running(): boolean {
    return this.worker !== undefined && !this.closed;
  }
  open(domain: StateDomain, path: string): Promise<void> {
    const key = JSON.stringify([domain, path]);
    let pending = this.opened.get(key);
    if (!pending) {
      pending = this.request<void>({ op: 'open', domain, path });
      this.opened.set(key, pending);
    }
    return pending;
  }
  /** Load the worker's module graph without opening a database or importing legacy state. */
  async warm(): Promise<void> {
    return this.request<void>({ op: 'ping' });
  }
  private closed = false;
  private readonly pending = new Map<
    number,
    {
      resolve(value: unknown): void;
      reject(error: Error): void;
      diagnostic?: ReturnType<typeof stateRequest>;
    }
  >();

  request<T>(operation: StateRequest['operation']): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Plugin state worker is closed'));
    const worker = this.worker ?? this.start();
    const id = ++this.sequence;
    const diagnostic = operation.op === 'ping' ? undefined : stateRequest(operation);
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, diagnostic });
      worker.ref();
      try {
        worker.postMessage({
          id,
          operation,
          ...(diagnostic ? { diagnostics: true as const } : {}),
        } satisfies StateRequest);
      } catch (error) {
        diagnostic?.finish('post-failed');
        this.pending.delete(id);
        if (!this.pending.size) worker.unref();
        reject(error);
      }
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.worker?.terminate();
    this.worker = undefined;
  }

  private start(): Worker {
    const extension = new URL(import.meta.url).pathname.endsWith('.ts') ? 'ts' : 'js';
    const worker = new Worker(new URL(`./bootstrap.${extension}`, import.meta.url), { execArgv: [] });
    worker.unref();
    worker.on('message', (response: StateResponse) => {
      const callback = this.pending.get(response.id);
      if (!callback) return;
      this.pending.delete(response.id);
      callback.diagnostic?.finish('error' in response ? 'error' : 'ok', response.timing);
      if ('error' in response) {
        callback.reject(responseError(response.error));
      } else callback.resolve(response.value);
      if (!this.pending.size) worker.unref();
    });
    worker.on('error', (error) => {
      this.workerError = error;
    });
    worker.on('exit', (code) => {
      this.worker = undefined;
      this.opened.clear();
      this.fail(new PluginStateWorkerExit(this.workerError?.message ?? `Plugin state worker exited (${code})`));
      this.workerError = undefined;
    });
    this.worker = worker;
    return worker;
  }

  private fail(error: Error): void {
    for (const callback of this.pending.values()) {
      callback.diagnostic?.finish('worker-exit');
      callback.reject(error);
    }
    this.pending.clear();
  }
}
