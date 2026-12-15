import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { HostBrokerError } from '../host-broker/types.js';
import type { InventoryRecordSkippedWarning } from '../host-inventory/inventory-warnings.js';
import { PluginInventoryError } from '../host-inventory/types.js';
import type { StateDomain, StateOperation, StateRequest, StateResponse } from './protocol.js';

export class PluginStateWorkerExit extends Error {}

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
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();

  request<T>(operation: StateOperation): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Plugin state worker is closed'));
    const worker = this.worker ?? this.start();
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      worker.ref();
      try {
        worker.postMessage({ id, operation } satisfies StateRequest);
      } catch (error) {
        this.pending.delete(id);
        if (!this.pending.size) worker.unref();
        reject(error);
      }
    });
  }

  async close(): Promise<void> {
    const { worker, closed } = this;
    this.closed = true;
    if (!worker) return;
    if (process.platform !== 'win32' || this.pending.size) {
      await worker.terminate();
      return;
    }
    // On Windows terminating an idle SQLite worker can crash the process during native cleanup.
    const exited = once(worker, 'exit');
    if (!closed) {
      worker.ref();
      worker.postMessage('close' satisfies StateRequest);
    }
    const [code] = await exited;
    if (code !== 0) throw new PluginStateWorkerExit(`Plugin state worker exited (${code})`);
  }

  private start(): Worker {
    const extension = new URL(import.meta.url).pathname.endsWith('.ts') ? 'ts' : 'js';
    const worker = new Worker(new URL(`./bootstrap.${extension}`, import.meta.url), { execArgv: [] });
    worker.unref();
    worker.on('message', (response: StateResponse | { warning: InventoryRecordSkippedWarning }) => {
      const warning = (response as { warning?: InventoryRecordSkippedWarning }).warning;
      if (warning) {
        try {
          // The Host's logger redirects console.warn into structured API logs.
          console.warn(JSON.stringify(warning));
        } catch {
          // A skipped inventory record must not fail the worker request because logging failed.
        }
        return;
      }
      const message = response as StateResponse;
      const callback = this.pending.get(message.id);
      if (!callback) return;
      this.pending.delete(message.id);
      if ('error' in message) {
        const { name, message: errorMessage, code } = message.error;
        const error =
          name === 'PluginInventoryError'
            ? new PluginInventoryError(code as PluginInventoryError['code'], errorMessage)
            : name === 'HostBrokerError'
              ? new HostBrokerError(code as HostBrokerError['code'], errorMessage)
              : Object.assign(new Error(errorMessage), { name, ...(code ? { code } : {}) });
        callback.reject(error);
      } else callback.resolve(message.value);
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
    for (const callback of this.pending.values()) callback.reject(error);
    this.pending.clear();
  }
}
