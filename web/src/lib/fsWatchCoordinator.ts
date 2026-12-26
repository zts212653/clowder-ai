import type { TreeListing } from "./api";

export type FSWatchUpdater = (
  paths: string[],
) => Promise<Record<string, TreeListing>>;

export interface FSWatchCoordinator {
  setSourcePaths: (
    sourceKey: string,
    paths: string[],
  ) => Promise<Record<string, TreeListing>>;
  getMergedPaths: () => string[];
  clear: () => void;
}

/**
 * Merges watched directory sets from multiple UI sources onto one SSE-bound
 * watchClientId and serializes server PUTs so concurrent callers cannot wipe
 * each other's paths or leak orphan client IDs.
 */
export function createFSWatchCoordinator(
  send: FSWatchUpdater,
): FSWatchCoordinator {
  const bySource = new Map<string, string[]>();
  let lastSentKey = "";
  let tail: Promise<void> = Promise.resolve();

  const merged = (): string[] => {
    const uniq = new Set<string>();
    for (const list of bySource.values()) {
      for (const p of list) if (p) uniq.add(p);
    }
    return Array.from(uniq).sort();
  };

  return {
    getMergedPaths: merged,
    setSourcePaths(sourceKey, paths) {
      const clean = paths.filter(Boolean);
      if (clean.length > 0) bySource.set(sourceKey, clean);
      else bySource.delete(sourceKey);

      const nextPaths = merged();
      const nextKey = nextPaths.join("\0");
      const run = () => {
        if (nextKey === lastSentKey) {
          return Promise.resolve({} as Record<string, TreeListing>);
        }
        lastSentKey = nextKey;
        return send(nextPaths).catch((err) => {
          lastSentKey = "";
          throw err;
        });
      };

      const next = tail.then(run, run);
      tail = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    clear() {
      bySource.clear();
      lastSentKey = "";
    },
  };
}

export function createFSTreeMulticast() {
  const listeners = new Set<(listing: TreeListing) => void>();
  return {
    subscribe(listener: (listing: TreeListing) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(listing: TreeListing) {
      for (const listener of listeners) listener(listing);
    },
    get size() {
      return listeners.size;
    },
  };
}

export function isRSIReportPath(filePath: string): boolean {
  return /(?:^|[\\/])rsi[\\/](?:index\.html|evolution\.md)$/i.test(filePath);
}
