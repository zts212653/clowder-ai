import type { TreeListing } from "./api";

export type FSWatchUpdater = (paths: string[]) => Promise<Record<string, TreeListing>>;

export function createFSWatchCoordinator(send: FSWatchUpdater) {
  const bySource = new Map<string, string[]>();
  let lastKey = "";
  let tail: Promise<void> = Promise.resolve();
  const merged = () => Array.from(new Set(Array.from(bySource.values()).flat().filter(Boolean))).sort();
  return {
    getMergedPaths: merged,
    setSourcePaths(key: string, paths: string[]) {
      const clean = paths.filter(Boolean);
      if (clean.length) bySource.set(key, clean);
      else bySource.delete(key);
      const next = merged();
      const nextKey = next.join("\0");
      const run = () =>
        nextKey === lastKey
          ? Promise.resolve({} as Record<string, TreeListing>)
          : ((lastKey = nextKey), send(next).catch((e) => ((lastKey = ""), Promise.reject(e))));
      const p = tail.then(run, run);
      tail = p.then(() => undefined, () => undefined);
      return p;
    },
    clear() {
      bySource.clear();
      lastKey = "";
    },
  };
}

export function createFSTreeMulticast() {
  const set = new Set<(listing: TreeListing) => void>();
  return {
    subscribe(fn: (listing: TreeListing) => void) {
      set.add(fn);
      return () => {
        set.delete(fn);
      };
    },
    emit(l: TreeListing) {
      for (const fn of set) fn(l);
    },
    get size() {
      return set.size;
    },
  };
}

export const isRSIReportPath = (p: string) =>
  /(?:^|[\\/])rsi[\\/](?:index\.html|evolution\.md)$/i.test(p);
