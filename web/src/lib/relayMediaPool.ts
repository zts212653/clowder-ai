interface Entry {
  refs: number;
  attempt: number;
  url: Promise<string>;
}

/** A pending load and its resulting URL have the same lifetime and owners. */
export class RelayMediaPool {
  private entries = new Map<string, Entry>();

  acquire(key: string, attempt: number, load: () => Promise<Blob>) {
    let entry = this.entries.get(key);
    if (!entry || attempt > entry.attempt) {
      const url = load().then(blob => URL.createObjectURL(blob));
      entry = { refs: 0, attempt, url };
      this.entries.set(key, entry);
      void url.catch(() => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
      });
    }
    entry.refs++;
    const owned = entry;
    let released = false;
    return {
      url: owned.url,
      release: () => {
        if (released) return;
        released = true;
        if (--owned.refs) return;
        if (this.entries.get(key) === owned) this.entries.delete(key);
        // A late result after unmount still needs revocation. Consumers handle load failures.
        void owned.url.then(url => URL.revokeObjectURL(url), () => {});
      },
    };
  }
}
