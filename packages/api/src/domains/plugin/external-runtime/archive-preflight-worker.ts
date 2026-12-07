import { runModuleWorker } from '../../../utils/run-module-worker.js';
import { PLUGIN_ARCHIVE_BUDGET, preflightPluginArchive } from './archive-preflight.js';
import { ExternalPluginRuntimeError } from './types.js';

type PreflightResult = { ok: true } | { ok: false; name: string; message: string; code?: string };

export async function preflightArchiveInWorker(archive: string): Promise<PreflightResult> {
  try {
    await preflightPluginArchive(archive);
    return { ok: true };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
    return { ok: false, name: error.name, message: error.message, ...(code === undefined ? {} : { code }) };
  }
}

export async function preflightStagedPluginArchive(archive: string, signal?: AbortSignal): Promise<void> {
  let started = false;
  let interrupted = false;
  let reportRelease!: () => void;
  const released = new Promise<void>((resolve) => {
    reportRelease = resolve;
  });
  const result = await runModuleWorker<PreflightResult>({
    moduleUrl: new URL(import.meta.url),
    exportName: 'preflightArchiveInWorker',
    input: archive,
    ...(signal === undefined ? {} : { signal }),
    timeoutMs: PLUGIN_ARCHIVE_BUDGET.deadlineMs,
    onTiming(timing) {
      if (timing.phase === 'released') reportRelease();
      else {
        started = timing.started;
        interrupted = timing.outcome === 'aborted' || timing.outcome === 'timeout' || timing.outcome === 'rejected';
      }
    },
  })
    .catch((error: unknown) => {
      if (interrupted || (error instanceof Error && 'code' in error && error.code === 'ERR_WORKER_INIT_FAILED')) {
        throw new ExternalPluginRuntimeError(
          'PACKAGE_STAGING_INTERRUPTED',
          'package archive preflight was interrupted',
          { cause: error },
        );
      }
      throw error;
    })
    .finally(async () => {
      // The Worker may still have the private archive open when the caller is cancelled.
      if (started) await released;
    });
  if (result.ok) return;
  if (result.code === 'PACKAGE_AUTHORITY_MISMATCH') {
    throw new ExternalPluginRuntimeError(result.code, result.message);
  }
  throw Object.assign(new Error(result.message), { name: result.name, code: result.code });
}
