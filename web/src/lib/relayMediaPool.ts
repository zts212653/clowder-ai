export interface RelayMediaLoadResult {
  blob: Blob;
  mimeType?: string;
  resized?: boolean;
  cacheable?: boolean;
}

export interface RelayMediaResolved {
  url: string;
  mimeType: string;
  resized: boolean;
}

const DEFAULT_MAX_RETAINED_BYTES = 48 * 1024 * 1024;
const DEFAULT_MAX_RETAINED_ENTRIES = 128;

interface Entry {
  refs: number;
  attempt: number;
  meta: Promise<RelayMediaResolved>;
  resolved: RelayMediaResolved | null;
  size: number;
  cacheable: boolean;
}

/**
 * Reference-counted object-URL pool for tunneled media. Active leases stay pinned while
 * mounted; released immutable entries move to a bounded byte/entry LRU idle cache for instant
 * topic switching, while pending, mutable, or evicted entries are revoked on release.
 */
export class RelayMediaPool {
  private active = new Map<string, Entry>();
  private idle = new Map<string, Entry>();
  private idleBytes = 0;
  private readonly maxRetainedBytes: number;
  private readonly maxRetainedEntries: number;

  constructor(opts?: { maxRetainedBytes?: number; maxRetainedEntries?: number }) {
    this.maxRetainedBytes = Math.max(0, opts?.maxRetainedBytes ?? DEFAULT_MAX_RETAINED_BYTES);
    this.maxRetainedEntries = Math.max(0, opts?.maxRetainedEntries ?? DEFAULT_MAX_RETAINED_ENTRIES);
  }

  acquire(key: string, attempt: number, load: () => Promise<RelayMediaLoadResult>) {
    let entry = this.active.get(key);
    if (!entry) {
      const cached = this.takeIdle(key);
      if (cached) {
        if (attempt > cached.attempt) {
          URL.revokeObjectURL(cached.resolved!.url);
        } else {
          entry = cached;
          this.active.set(key, entry);
        }
      }
    }
    if (!entry || attempt > entry.attempt) {
      const created: Entry = {
        refs: 0,
        attempt,
        resolved: null,
        size: 0,
        cacheable: false,
        meta: load().then((loaded): RelayMediaResolved => {
          const resolved: RelayMediaResolved = {
            url: URL.createObjectURL(loaded.blob),
            mimeType: loaded.mimeType || loaded.blob.type || "",
            resized: Boolean(loaded.resized),
          };
          created.resolved = resolved;
          created.size = loaded.blob.size;
          created.cacheable = Boolean(loaded.cacheable);
          return resolved;
        }),
      };
      entry = created;
      this.active.set(key, entry);
      void created.meta.catch(() => {
        if (this.active.get(key) === created) this.active.delete(key);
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
      resolved: owned.resolved,
      release: () => {
        if (released) return;
        released = true;
        if (--owned.refs > 0) return;
        const current = this.active.get(key) === owned;
        if (current) this.active.delete(key);
        if (
          current &&
          owned.resolved &&
          owned.cacheable &&
          this.maxRetainedBytes > 0 &&
          this.maxRetainedEntries > 0 &&
          owned.size <= this.maxRetainedBytes
        ) {
          owned.attempt = 0;
          this.idle.set(key, owned);
          this.idleBytes += owned.size;
          while (this.idle.size > this.maxRetainedEntries || this.idleBytes > this.maxRetainedBytes) {
            const oldestKey = this.idle.keys().next().value;
            if (oldestKey === undefined) break;
            URL.revokeObjectURL(this.takeIdle(oldestKey)!.resolved!.url);
          }
          return;
        }
        // Pending, mutable, oversized, or evicted/superseded entries revoke on release or settle.
        void owned.meta.then((m) => URL.revokeObjectURL(m.url), () => {});
      },
    };
  }

  evict(prefix = ""): void {
    for (const key of Array.from(this.active.keys())) {
      if (!prefix || key.startsWith(prefix)) this.active.delete(key);
    }
    for (const key of Array.from(this.idle.keys())) {
      if (!prefix || key.startsWith(prefix)) URL.revokeObjectURL(this.takeIdle(key)!.resolved!.url);
    }
  }

  private takeIdle(key: string): Entry | undefined {
    const entry = this.idle.get(key);
    if (!entry) return undefined;
    this.idle.delete(key);
    this.idleBytes -= entry.size;
    return entry;
  }
}
