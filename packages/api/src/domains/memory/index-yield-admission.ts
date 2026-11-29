/** Only explicitly owned indexing batches enter here. All other callers keep native FIFO admission. */
export type IndexProducer = 'documents' | 'passages';
interface WaitingBatch {
  start(): void;
}
interface Endpoint {
  running: number;
  pending: Set<WaitingBatch>;
  intents: Map<IndexProducer, number>;
}

export class IndexYieldAdmission {
  private readonly endpoints = new Map<string, Endpoint>();
  private enabled = false;

  setEnabled(enabled: boolean) {
    this.enabled = enabled;
    for (const endpoint of this.endpoints.values()) this.drain(endpoint);
  }

  producers(endpoint: string) {
    return this.endpoints.get(endpoint)?.intents.size ?? 0;
  }

  submit<T>(key: string, producer: IndexProducer, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const endpoint = this.endpoints.get(key) ?? {
      running: 0,
      pending: new Set<WaitingBatch>(),
      intents: new Map<IndexProducer, number>(),
    };
    this.endpoints.set(key, endpoint);
    endpoint.intents.set(producer, (endpoint.intents.get(producer) ?? 0) + 1);
    const forget = () => {
      const remaining = (endpoint.intents.get(producer) ?? 1) - 1;
      if (remaining) endpoint.intents.set(producer, remaining);
      else endpoint.intents.delete(producer);
      if (!endpoint.intents.size) this.endpoints.delete(key);
    };
    return new Promise<T>((resolve, reject) => {
      const batch = {
        start: () => {
          signal.removeEventListener('abort', cancel);
          endpoint.running++;
          const execute = async () => {
            try {
              signal.throwIfAborted();
              resolve(await work());
            } catch (error) {
              reject(error);
            } finally {
              endpoint.running--;
              forget();
              this.drain(endpoint);
            }
          };
          void execute();
        },
      };
      const cancel = () => {
        if (endpoint.pending.delete(batch)) {
          forget();
          reject(signal.reason);
        }
      };
      signal.addEventListener('abort', cancel, { once: true });
      endpoint.pending.add(batch);
      this.drain(endpoint);
    });
  }

  private drain(endpoint: Endpoint) {
    for (const batch of endpoint.pending) {
      if (this.enabled && endpoint.running) break;
      endpoint.pending.delete(batch);
      batch.start();
    }
  }
}
