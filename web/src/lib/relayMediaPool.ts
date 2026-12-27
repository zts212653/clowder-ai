export interface RelayMediaLoadResult {
  blob: Blob;
  mimeType?: string;
  resized?: boolean;
}

export interface RelayMediaResolved {
  url: string;
  mimeType: string;
  resized: boolean;
}

interface Entry {
  refs: number;
  attempt: number;
  meta: Promise<RelayMediaResolved>;
}

/** A pending load and its resulting URL have the same lifetime and owners. */
export class RelayMediaPool {
  private entries = new Map<string, Entry>();

  acquire(key: string, attempt: number, load: () => Promise<Blob | RelayMediaLoadResult>) {
    let entry = this.entries.get(key);
    if (!entry || attempt > entry.attempt) {
      const meta = load().then((loaded): RelayMediaResolved => {
        const blob = loaded instanceof Blob ? loaded : loaded.blob;
        const mimeType = (loaded instanceof Blob ? blob.type : loaded.mimeType || blob.type) || "";
        const resized = loaded instanceof Blob ? false : Boolean(loaded.resized);
        return { url: URL.createObjectURL(blob), mimeType, resized };
      });
      entry = { refs: 0, attempt, meta };
      this.entries.set(key, entry);
      void meta.catch(() => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
      });
    }
    entry.refs++;
    const owned = entry;
    let released = false;
    let urlPromise: Promise<string> | null = null;
    return {
      // Derive url lazily so consumers that only await `meta` (e.g. RelayImage) do not
      // trigger an unhandledRejection on HTTP 404/failure.
      get url() {
        return (urlPromise ??= owned.meta.then((m) => m.url));
      },
      meta: owned.meta,
      release: () => {
        if (released) return;
        released = true;
        if (--owned.refs) return;
        if (this.entries.get(key) === owned) this.entries.delete(key);
        // A late result after unmount still needs revocation. Consumers handle load failures.
        void owned.meta.then((m) => URL.revokeObjectURL(m.url), () => {});
      },
    };
  }
}
