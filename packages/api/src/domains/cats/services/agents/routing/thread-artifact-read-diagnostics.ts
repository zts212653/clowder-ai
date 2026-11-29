import type { FastifyBaseLogger } from 'fastify';
import { observeSlowReadCpu } from '../../../../../infrastructure/telemetry/cpu/slow-read-cpu-observer.js';
import type {
  WorkCatalogueReadObserver,
  WorkCatalogueReadTiming,
} from '../../../../collaborative-content/works/catalogue-read-timing.js';
import type {
  ArtifactWorkLineageObserver,
  ArtifactWorkLineagePhase,
} from '../../../../video-studio/content-owner/global-artifact-work-lineage.js';

type Stage =
  | 'threads'
  | 'messages'
  | 'system'
  | 'scheduler'
  | 'trackedTasks'
  | 'workTasks'
  | 'legacySources'
  | 'tasks'
  | 'memory'
  | 'liveFiles'
  | 'acceptedFiles'
  | 'prTitles'
  | 'independentWorks'
  | 'lineage';

export type ArtifactReadMeasure = <R>(stage: Stage, operation: () => R | Promise<R>) => Promise<R>;
type ObservedRead<T> = (
  measure: ArtifactReadMeasure,
  recordWorkRead: WorkCatalogueReadObserver,
  recordLineageRead: ArtifactWorkLineageObserver,
) => Promise<T>;

/** Await wall times overlap across concurrent/nested stages; they are not CPU time or additive totals.
 * Retain no messages, source coordinates or error payloads.
 */
export function observeThreadArtifactRead<T>(logger: Pick<FastifyBaseLogger, 'info'>, read: ObservedRead<T>) {
  return observeArtifactRead(logger, read, true);
}

/** Global reads reuse fixed-size phase records without arming another CPU observer. */
export function observeGlobalArtifactRead<T>(logger: Pick<FastifyBaseLogger, 'info'>, read: ObservedRead<T>) {
  return observeArtifactRead(logger, read, false);
}

async function observeArtifactRead<T>(
  logger: Pick<FastifyBaseLogger, 'info'>,
  read: ObservedRead<T>,
  threadRead: boolean,
): Promise<T> {
  const started = performance.now();
  const finishCpuObservation = threadRead ? observeSlowReadCpu(logger) : () => {};
  const stages: Partial<Record<Stage, number>> = {};
  const lineagePhases: Partial<Record<ArtifactWorkLineagePhase, number>> = {};
  let independentWorkRead: WorkCatalogueReadTiming | undefined;
  let status = 'failed';
  try {
    const result = await read(
      async (stage, operation) => {
        const before = performance.now();
        try {
          return await operation();
        } finally {
          stages[stage] = (stages[stage] ?? 0) + performance.now() - before;
        }
      },
      (report) => {
        independentWorkRead = copyWorkTiming(report);
      },
      (phase, elapsedMs) => {
        if (
          (phase === 'identity' || phase === 'candidates' || phase === 'landing') &&
          Number.isFinite(elapsedMs) &&
          elapsedMs >= 0
        )
          lineagePhases[phase] = (lineagePhases[phase] ?? 0) + elapsedMs;
      },
    );
    status = 'success';
    return result;
  } finally {
    finishCpuObservation();
    const handlerElapsedMs = performance.now() - started;
    if (handlerElapsedMs >= 1000) {
      try {
        logger.info(
          {
            handlerElapsedMs,
            stages,
            status,
            ...(independentWorkRead ? { independentWorkRead } : {}),
            ...(Object.keys(lineagePhases).length ? { lineagePhases } : {}),
          },
          threadRead ? '[Task229] thread artifact read diagnostic' : '[F309] global artifact read diagnostic',
        );
      } catch {
        /* Diagnostics must not replace the read result or failure. */
      }
    }
  }
}

/** Copy the fixed numeric schema; do not retain arbitrary objects supplied by a port. */
function copyWorkTiming(report: WorkCatalogueReadTiming): WorkCatalogueReadTiming | undefined {
  const phases = {
    admission: report.phases.admission,
    discovery: report.phases.discovery,
    visibility: report.phases.visibility,
    selectedVersions: report.phases.selectedVersions,
    manifestValidation: report.phases.manifestValidation,
    finalAuthorization: report.phases.finalAuthorization,
  };
  const mainLoop = {
    activeMs: report.mainLoop.activeMs,
    idleMs: report.mainLoop.idleMs,
    utilization: report.mainLoop.utilization,
  };
  const counts = {
    pages: report.counts.pages,
    heads: report.counts.heads,
    selectedVersions: report.counts.selectedVersions,
    returned: report.counts.returned,
  };
  if (report.outcome !== 'success' && report.outcome !== 'failed') return undefined;
  if (
    ![report.elapsedMs, ...Object.values(phases), ...Object.values(counts), ...Object.values(mainLoop)].every(
      (n) => Number.isFinite(n) && n >= 0,
    )
  )
    return undefined;
  return { outcome: report.outcome, elapsedMs: report.elapsedMs, phases, counts, mainLoop };
}
