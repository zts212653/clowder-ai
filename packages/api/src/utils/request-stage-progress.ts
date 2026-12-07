import type { FastifyRequest } from 'fastify';
import type {
  PackageLocatePhase,
  PackageTreeSize,
} from '../domains/plugin/external-runtime/package-staging-diagnostics.js';

export type PackageLoadStage = 'queued' | 'locate' | 'verify' | 'read' | 'release';

interface PackageLoadSnapshot {
  readonly id: number;
  readonly pluginId: string;
  readonly packageDigest: string;
  /** First verified tree walk, without entry names or paths. */
  readonly tree?: Readonly<PackageTreeSize>;
  readonly state: 'new' | 'shared';
  readonly current: { readonly name: PackageLoadStage; readonly elapsedMs: number };
  /** Archive steps observed during locate. Absent before the verified copy starts or after locate ends. */
  readonly locate?: {
    readonly current: { readonly name: PackageLocatePhase; readonly elapsedMs: number };
    readonly completed: readonly { readonly name: PackageLocatePhase; readonly ms: number }[];
  };
}

type SnapshotPackageLoad = (now: number) => PackageLoadSnapshot | undefined;

/**
 * Optional request-scoped stage timeline (#2102 cold-start diagnosis).
 *
 * A route handler registers one tracker, then wraps its stages with `track`.
 * `connection_diagnostic` snapshots the tracker inside its pending/aborted
 * records, so an unfinished request names the fixed stage it is inside plus
 * the completed stages and their counts. Nothing is logged on the fast path:
 * the snapshot only materializes when a diagnostic is already being emitted.
 * Package loads include the installed plugin ID, archive digest and tree counts.
 * Never record request bodies, archive paths or plugin content.
 */
export interface RequestStageSnapshot {
  /** The innermost stage of the first active read in inventory order. Later concurrent reads are omitted. */
  readonly current?: {
    readonly name: string;
    readonly elapsedMs: number;
    /** Present only while a package load is active. Absence alone does not identify a cache hit. */
    readonly packageLoad?: PackageLoadSnapshot;
  };
  /** Completed spans in completion order. Consecutive same-name spans sum their durations and counts.
   * Parallel spans can overlap, so these sums are not the request's wall-clock duration. */
  readonly completed: readonly { readonly name: string; readonly ms: number; readonly count: number }[];
}

export interface RequestStageTracker {
  track<T>(name: string, span: () => T | Promise<T>, snapshotPackageLoad?: SnapshotPackageLoad): Promise<T>;
  branch<T>(span: (tracker: RequestStageTracker) => Promise<T>): Promise<T>;
  snapshot(): RequestStageSnapshot;
}

const trackers = new WeakMap<FastifyRequest, RequestStageTracker>();

export function requestStageProgress(request: FastifyRequest): RequestStageSnapshot | undefined {
  return trackers.get(request)?.snapshot();
}

export function createRequestStageTracker(request: FastifyRequest): RequestStageTracker {
  const started = performance.now();
  const completed: { readonly name: string; readonly ms: number }[] = [];
  const createStack = () => {
    const inFlight: { name: string; atMs: number; snapshotPackageLoad: SnapshotPackageLoad | undefined }[] = [];
    return {
      inFlight,
      async track<T>(name: string, span: () => T | Promise<T>, snapshotPackageLoad?: SnapshotPackageLoad): Promise<T> {
        const atMs = performance.now() - started;
        inFlight.push({ name, atMs, snapshotPackageLoad });
        try {
          return await span();
        } finally {
          inFlight.pop();
          completed.push({ name, ms: Math.max(0, Math.round(performance.now() - started - atMs)) });
        }
      },
    };
  };
  const root = createStack();
  const branches = new Set<ReturnType<typeof createStack>>();
  const tracker: RequestStageTracker = {
    track: root.track,
    async branch<T>(span: (branch: RequestStageTracker) => Promise<T>): Promise<T> {
      const branch = createStack();
      branches.add(branch);
      try {
        return await span({ ...tracker, track: branch.track });
      } finally {
        branches.delete(branch);
      }
    },
    snapshot() {
      const merged: { name: string; ms: number; count: number }[] = [];
      for (const span of completed) {
        const last = merged[merged.length - 1] as { name: string; ms: number; count: number } | undefined;
        if (last?.name === span.name) {
          last.ms += span.ms;
          last.count += 1;
        } else {
          merged.push({ name: span.name, ms: span.ms, count: 1 });
        }
      }
      const inFlight = [...branches].find((branch) => branch.inFlight.length > 0)?.inFlight ?? root.inFlight;
      const current = inFlight[inFlight.length - 1];
      const now = performance.now();
      const packageLoad = current?.snapshotPackageLoad?.(now);
      return {
        ...(current
          ? {
              current: {
                name: current.name,
                elapsedMs: Math.max(0, Math.round(now - started - current.atMs)),
                ...(packageLoad === undefined ? {} : { packageLoad }),
              },
            }
          : {}),
        completed: merged,
      };
    },
  };
  trackers.set(request, tracker);
  return tracker;
}

/** Runs `span` inside `name` when a tracker exists; identical semantics otherwise. */
export async function trackStage<T>(
  tracker: RequestStageTracker | undefined,
  name: string,
  span: () => T | Promise<T>,
  snapshotPackageLoad?: SnapshotPackageLoad,
): Promise<T> {
  return tracker ? tracker.track(name, span, snapshotPackageLoad) : span();
}
