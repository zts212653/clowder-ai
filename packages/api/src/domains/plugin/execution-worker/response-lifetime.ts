import { Readable } from 'node:stream';

/** Shutdown owns the locally exported producers of transferred Readables. */
export function destroyResponseReadables(readables: ReadonlyMap<Readable, boolean>) {
  return [...readables].flatMap(([stream, owned]) => {
    const previousError = stream.errored;
    const closed =
      owned && !stream.closed
        ? new Promise<void>((resolve, reject) => {
            let cleanupError: Error | undefined;
            const onError = (error: Error) => {
              if (error !== previousError) cleanupError = error;
            };
            stream.on('error', onError);
            stream.once('close', () => {
              stream.off('error', onError);
              const error = cleanupError ?? stream.errored;
              if (error && error !== previousError) reject(error);
              else resolve();
            });
          })
        : undefined;
    stream.destroy();
    return closed ? [closed] : [];
  });
}

/** Retire only after the iterator actually transmitted by the codec is finished. */
export function retainResponseIterator(
  iterator: AsyncIterator<unknown>,
  retire: () => void,
): AsyncIterableIterator<unknown> {
  let done = false;
  const end = () => {
    if (!done) {
      done = true;
      retire();
    }
  };
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next(...args: [] | [unknown]) {
      if (done) return { done: true, value: undefined };
      try {
        const result = await iterator.next(...args);
        if (result.done) end();
        return result;
      } catch (error) {
        end();
        throw error;
      }
    },
    async return() {
      if (done) return { done: true, value: undefined };
      try {
        await iterator.return?.();
        return { done: true, value: undefined };
      } finally {
        end();
      }
    },
  };
}

/** The exporting scope owns a pull stream until the iterator or the scope ends. */
export function ownResponseIterator(
  source: AsyncIterator<unknown>,
  lifetime: ResponseLifetime | undefined,
  cleanups: Set<() => void>,
  pendingReturns: Set<Promise<unknown>>,
) {
  const owned = retainResponseIterator(source, () => cleanups.delete(dispose));
  const iterator = lifetime ? lifetime.iterator(owned) : owned;
  let returning: Promise<{ done: true }> | undefined;
  const end = () => {
    if (returning) return returning;
    cleanups.delete(dispose);
    const pending = Promise.resolve().then(async () => {
      await iterator.return?.();
      return { done: true } as const;
    });
    returning = pending;
    pendingReturns.add(pending);
    const retire = () => pendingReturns.delete(pending);
    void pending.then(retire, retire);
    return pending;
  };
  const dispose = () => {
    void end();
  };
  cleanups.add(dispose);
  return { iterator, end };
}

/** Both codec directions own exactly the resources visited during response construction. */
export class ResponseLifetime {
  readonly #readables = new Set<Readable>();
  #pending = 0;
  #completed = false;
  #retired = false;

  constructor(private readonly retire: () => void) {}

  #retain(): () => void {
    this.#pending++;
    return () => {
      this.#pending--;
      this.#finish();
    };
  }

  #finish(): void {
    if (this.#completed && this.#pending === 0 && !this.#retired) {
      this.#retired = true;
      this.retire();
    }
  }

  readable(stream: Readable): void {
    if (this.#readables.has(stream) || stream.closed) return;
    this.#readables.add(stream);
    stream.once('close', this.#retain());
  }

  iterator(iterator: AsyncIterator<unknown>): AsyncIterableIterator<unknown> {
    return retainResponseIterator(iterator, this.#retain());
  }

  complete(): boolean {
    this.#completed = true;
    this.#finish();
    return this.#pending > 0;
  }
}
