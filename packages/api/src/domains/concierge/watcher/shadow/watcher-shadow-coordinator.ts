/** Only short writer/startup operations use this queue; never await a provider stream here. */
export class WatcherShadowCoordinator {
  private readonly turns = new Map<string, Promise<void>>();

  async acquire(userId: string, threadId: string): Promise<() => void> {
    const key = `${userId}\0${threadId}`;
    const previous = this.turns.get(key) ?? Promise.resolve();
    let complete!: () => void;
    const done = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const tail = previous.then(() => done);
    this.turns.set(key, tail);
    await previous;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      complete();
      if (this.turns.get(key) === tail) this.turns.delete(key);
    };
  }

  async run<T>(userId: string, threadId: string, operation: () => Promise<T>): Promise<T> {
    const release = await this.acquire(userId, threadId);
    try {
      return await operation();
    } finally {
      release();
    }
  }
}
