import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  controllerQueryScript,
  INTEROP_LOAD_FAILURE,
  INTEROP_UNAVAILABLE,
  jobQueryScript,
  powershellArgs,
} from './windows-job-native.js';
import type { WindowsJobOwnerRecord, WindowsJobStopEvidence } from './windows-job-owner.js';

const execFileAsync = promisify(execFile);
const QUERY_OPTIONS = { timeout: 10_000, windowsHide: true, maxBuffer: 1024 * 1024 };
// Bound the -EncodedCommand argument well below Windows' command-line limit.
const QUERY_BATCH_SIZE = 64;

export type WindowsJobQueryExecute = typeof execFileAsync;
type RecordedJob = Pick<WindowsJobOwnerRecord, 'jobName' | 'sessionId'>;

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function unknown(reason: string): WindowsJobStopEvidence {
  return { verdict: 'unknown', activeProcesses: 0, reason };
}

function classifyJob(
  observed: Record<string, unknown> | undefined,
  record: RecordedJob,
  missingReason: string,
): WindowsJobStopEvidence {
  if (!observed) return unknown(missingReason);
  // A Local\\ name is only visible in its own session. Absence requires that session and native error 2.
  if (observed.sessionId !== record.sessionId)
    return unknown(`job_query_other_session:${String(observed.sessionId)}!=${record.sessionId}`);
  if (observed.state === 'absent') {
    return observed.nativeError === 2
      ? { verdict: 'absent', activeProcesses: 0, reason: 'job_closed_owner_gone' }
      : unknown(`absent_without_error_file_not_found:${String(observed.nativeError)}`);
  }
  if (observed.state === 'present') {
    const { activeProcesses } = observed;
    return typeof activeProcesses === 'number' && Number.isSafeInteger(activeProcesses) && activeProcesses >= 0
      ? { verdict: 'present', activeProcesses, reason: 'job_still_owns_members' }
      : { verdict: 'present', activeProcesses: 0, reason: 'job_present_count_unusable' };
  }
  return unknown(`job_query_error:${String(observed.nativeError ?? 'unknown')}`);
}

async function queryJobBatch(batch: readonly RecordedJob[], execute: WindowsJobQueryExecute) {
  const byName = new Map<string, Record<string, unknown>>();
  let reason = 'job_query_unparseable';
  try {
    const args = powershellArgs(jobQueryScript(batch.map(({ jobName }) => jobName)));
    const { stdout } = await execute('powershell.exe', args, QUERY_OPTIONS);
    const parsed: unknown = JSON.parse(stdout.trim().split('\n').pop() ?? '');
    for (const value of Array.isArray(parsed) ? parsed : [parsed]) {
      const row = objectRecord(value);
      const name = row?.jobName ?? (batch.length === 1 ? batch[0]?.jobName : undefined);
      if (row && typeof name === 'string') byName.set(name, row);
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      const loadFailed =
        error instanceof Error &&
        'stdout' in error &&
        typeof error.stdout === 'string' &&
        (error.stdout.includes(INTEROP_LOAD_FAILURE) || error.stdout.includes(INTEROP_UNAVAILABLE));
      reason = `job_query_failed:${loadFailed ? INTEROP_LOAD_FAILURE : String(error)}`;
    }
  }
  return { byName, reason };
}

export async function queryWindowsJobsStopEvidence<T extends RecordedJob>(
  records: readonly T[],
  { execute = execFileAsync }: { execute?: WindowsJobQueryExecute } = {},
) {
  const verdicts: { job: T; evidence: WindowsJobStopEvidence }[] = [];
  for (let offset = 0; offset < records.length; offset += QUERY_BATCH_SIZE) {
    const batch = records.slice(offset, offset + QUERY_BATCH_SIZE);
    const { byName, reason } = await queryJobBatch(batch, execute);
    verdicts.push(...batch.map((job) => ({ job, evidence: classifyJob(byName.get(job.jobName), job, reason) })));
  }
  return verdicts;
}

export async function queryWindowsJobStopEvidence(
  record: RecordedJob,
  { execute = execFileAsync }: { execute?: WindowsJobQueryExecute } = {},
): Promise<WindowsJobStopEvidence> {
  const { byName, reason } = await queryJobBatch([record], execute);
  return classifyJob(byName.get(record.jobName), record, reason);
}

export type WindowsControllerVerdict = 'alive' | 'gone' | 'unknown';

/** One controller API exactly: pid alone could name a later process. */
export function windowsControllerKey(controller: { pid: number; createdAt: string }): string {
  return `${controller.pid}:${controller.createdAt}`;
}

/** Only a verdict seen from the controller's own session can be used. */
export async function queryWindowsControllers(
  controllers: ReadonlyArray<{ pid: number; createdAt: string; sessionId: number }>,
  { execute = execFileAsync }: { execute?: WindowsJobQueryExecute } = {},
): Promise<Map<string, WindowsControllerVerdict>> {
  const distinct = [...new Map(controllers.map((c) => [`${windowsControllerKey(c)}:${c.sessionId}`, c])).values()];
  const verdicts = new Map<string, WindowsControllerVerdict>(distinct.map((c) => [windowsControllerKey(c), 'unknown']));
  for (let offset = 0; offset < distinct.length; offset += QUERY_BATCH_SIZE) {
    const batch = distinct.slice(offset, offset + QUERY_BATCH_SIZE);
    let parsed: unknown;
    try {
      const { stdout } = await execute('powershell.exe', powershellArgs(controllerQueryScript(batch)), QUERY_OPTIONS);
      parsed = JSON.parse(stdout.trim().split('\n').pop() ?? '');
    } catch {
      continue;
    }
    const observed = objectRecord(parsed);
    const reported = objectRecord(observed?.verdicts);
    if (!observed || !reported) continue;
    for (const controller of batch) {
      const key = windowsControllerKey(controller);
      const verdict = reported[key];
      if (observed.sessionId === controller.sessionId && (verdict === 'alive' || verdict === 'gone'))
        verdicts.set(key, verdict);
    }
  }
  return verdicts;
}
