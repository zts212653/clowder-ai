/**
 * #1838: durable Windows API job ownership and cross-restart stop evidence.
 *
 * The problem this closes: a Windows provider launched by an API instance that is then force-killed
 * leaves a durable TurnExecution stuck `running`, because nothing can prove the native writer
 * stopped. In-band evidence (exit watchers) dies with the process, and every out-of-band
 * reconstruction fails against the same measured counterexample: root → launcher → writer, where
 * the launcher exits first, leaves the writer alive with a ParentProcessId naming the dead launcher.
 * `taskkill /T /F` on the root misses it, and walking down from a dead root cannot reach it.
 *
 * So the tree gets a kernel-held owner up front: a helper puts the API into a randomly named Win32
 * Job Object with KILL_ON_JOB_CLOSE, stays outside it, and holds the only handle. When the API dies
 * — however violently — the handle closes and the kernel terminates every member, PPID chain or not.
 * After a restart, `OpenJobObject` from the same session answering ERROR_FILE_NOT_FOUND proves the
 * owner is gone and its tree was reaped. Every other outcome stays `unknown`.
 *
 * Boundary: this owns the API and its descendants. A process created outside that tree (e.g. via
 * WMI `Win32_Process.Create`) is not a member and is not claimed.
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { Socket } from 'node:net';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import { resolveCatCafeDataRoot } from './cli-process-ownership.js';
import {
  HELPER_READY,
  HELPER_TIMEOUT,
  JOB_NAME_PREFIX,
  jobOwnerScript,
  PROVIDER_JOB_NAME_PREFIX,
  powershellArgs,
  WORKING_DIRECTORY_HELD,
} from './windows-job-native.js';

const WINDOWS_JOB_DIRECTORY = 'windows-api-jobs';
// Adoption blocks startup before listen and normally takes about 1s (PowerShell + Add-Type). A
// stalled helper costs this whole bound and then falls back to the pre-#1838 manual stop check, so
// it matches the restart query's bound instead of adding up to 30s to a slow start.
const HELPER_TIMEOUT_MS = 10_000;

export type WindowsJobStopVerdict = 'absent' | 'present' | 'unknown';

export interface WindowsJobOwnerRecord {
  v: 1;
  jobName: string;
  /** The API process the kernel job owns; its death is what closes the job. */
  apiPid: number;
  helperPid: number;
  /** The session whose `Local\` namespace holds the job name; another session cannot see it. */
  sessionId: number;
  createdAt: number;
  /**
   * Provider-host jobs only: the API that started the host and can still launch into its execution.
   * The job closing proves that host's tree gone; only this API's exit proves no further host comes.
   */
  controller?: { pid: number; createdAt: string };
}

export type WindowsJobOwnerEntry = WindowsJobOwnerRecord & { path: string };

export interface WindowsJobStopEvidence {
  verdict: WindowsJobStopVerdict;
  /** Members still attributed to the job when it is present; 0 for absent/unknown. */
  activeProcesses: number;
  reason: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Session ids and member counts; session 0 (services) is a real session, so zero is valid. */
function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The exact form the native side records a process birth in: `DateTime.ToUniversalTime()
 * .ToString('o')`, seven fractional digits and `Z`. Shape alone is not identity: an impossible
 * calendar value would differ from the live controller's real birth and read as a different, gone
 * process, so `isNativeBirth` also checks real calendar semantics below.
 */
const NATIVE_BIRTH = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{7})Z$/;
const DAYS_PER_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/**
 * Whether a `ToString('o')` birth is a real instant. The seven fractional digits are kept exactly;
 * no Date conversion or normalization runs here, so an impossible value stays unreadable instead of
 * becoming a guessed identity that could manufacture a "gone" verdict.
 */
function isNativeBirth(value: string): boolean {
  const match = NATIVE_BIRTH.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (year < 1 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const lastDay = month === 2 && leap ? 29 : DAYS_PER_MONTH[month - 1];
  return day >= 1 && day <= lastDay;
}

export function parseWindowsJobOwnerRecord(value: unknown): WindowsJobOwnerRecord | null {
  const record = asRecord(value);
  if (!record || record.v !== 1 || typeof record.jobName !== 'string') return null;
  if (!isPositiveSafeInteger(record.apiPid) || !isPositiveSafeInteger(record.helperPid)) return null;
  if (!isNonNegativeSafeInteger(record.sessionId) || !isPositiveSafeInteger(record.createdAt)) return null;
  const controller = asRecord(record.controller);
  const validController =
    controller &&
    isPositiveSafeInteger(controller.pid) &&
    typeof controller.createdAt === 'string' &&
    isNativeBirth(controller.createdAt)
      ? { pid: controller.pid, createdAt: controller.createdAt }
      : null;
  // The prefix fixes the kind: a provider-host job without a usable controller is unreadable, never
  // read as the API-member kind whose own death a closed job already proved.
  const kindValid = record.jobName.startsWith(PROVIDER_JOB_NAME_PREFIX)
    ? validController !== null
    : record.jobName.startsWith(JOB_NAME_PREFIX) && record.controller === undefined;
  if (!kindValid) return null;
  return {
    v: 1,
    jobName: record.jobName,
    apiPid: record.apiPid,
    helperPid: record.helperPid,
    sessionId: record.sessionId,
    createdAt: record.createdAt,
    ...(validController ? { controller: validController } : {}),
  };
}

export function resolveWindowsJobDirectory(dataDir?: string): string {
  return join(resolveCatCafeDataRoot(dataDir), WINDOWS_JOB_DIRECTORY);
}

/**
 * #DEF-002: give the helper a private, known-writable TEMP. On locked-down hosts the inherited
 * TEMP can be missing, redirected or ACE-restricted, and Add-Type's CodeDom temp directory then
 * fails before the job is created. A child-local override avoids depending on that directory.
 */
function helperEnvironment(directory: string): NodeJS.ProcessEnv {
  const temporary = join(directory, '.tmp');
  try {
    mkdirSync(temporary, { recursive: true, mode: 0o700 });
  } catch {
    // Best effort: an unwritable directory leaves the inherited TEMP in charge.
  }
  return { ...process.env, TEMP: temporary, TMP: temporary };
}

export interface WindowsApiJob {
  record: WindowsJobOwnerEntry;
  /** Data root holding this job's owner record and its execution links. */
  dataDir: string;
}

export type WindowsJobAdoption =
  | { adopted: true; job: WindowsApiJob; holdWorkingDirectory?: (path: string) => Promise<void> }
  | { adopted: false; reason: string };

let currentApiJob: WindowsApiJob | null = null;

/** This process's own job once adopted; null before adoption, after a failure, or off Windows. */
export function currentWindowsApiJob(): WindowsApiJob | null {
  return currentApiJob;
}

/**
 * Put this API process into its own kernel job. Must finish before any provider is admitted.
 *
 * On failure providers run without a job link, which is the pre-#1838 behaviour: after a crash
 * their executions stay protected and need a manual check. The helper is never killed here, even
 * on a timeout: it may already have assigned the API, and killing it would kill the API too.
 */
export async function adoptWindowsApiJob(
  options: {
    dataDir?: string;
    targetPid?: number;
    expectedScript?: string;
    /** A provider host adopting itself: the API that started it, which the record must name. */
    controllerPid?: number;
  } = {},
): Promise<WindowsJobAdoption> {
  if (process.platform !== 'win32') return { adopted: false, reason: 'not_windows' };
  const targetPid = options.targetPid ?? process.pid;
  const expectedScript = basename(options.expectedScript ?? process.argv[1] ?? '');
  const dataDir = resolveCatCafeDataRoot(options.dataDir);
  const directory = resolveWindowsJobDirectory(dataDir);
  const jobName = `${options.controllerPid ? PROVIDER_JOB_NAME_PREFIX : JOB_NAME_PREFIX}${randomUUID()}`;
  const ownerRecordPath = join(directory, `${randomUUID()}.json`);
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
  } catch (error) {
    return { adopted: false, reason: `job_directory_unavailable:${String(error)}` };
  }

  const script = jobOwnerScript({
    targetPid,
    expectedScript,
    jobName,
    ownerRecordPath,
    ...(options.controllerPid ? { controllerPid: options.controllerPid } : {}),
  });
  const helper = spawn('powershell.exe', powershellArgs(script), {
    stdio: [options.controllerPid ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: helperEnvironment(directory),
  });
  let stdout = '';
  let stderr = '';
  // Chunk boundaries are not character boundaries; decode once across the whole stream so a
  // multi-byte Chinese diagnostic is never split into replacement characters.
  const stdoutDecoder = new StringDecoder('utf8');
  const stderrDecoder = new StringDecoder('utf8');
  helper.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + stderrDecoder.write(chunk)).slice(-2_000);
  });
  const outcome = await new Promise<string>((resolve) => {
    let lastStage = 'startup';
    const timer = setTimeout(() => resolve(`${HELPER_TIMEOUT}:stage=${lastStage}`), HELPER_TIMEOUT_MS);
    const finish = (value: string): void => {
      clearTimeout(timer);
      resolve(value);
    };
    helper.stdout?.on('data', (chunk: Buffer) => {
      stdout += stdoutDecoder.write(chunk);
      const stage = [...stdout.matchAll(/^JOB_STAGE ([a-z_]+)\r?\n/gm)].at(-1)?.[1];
      if (stage && stage !== lastStage) {
        lastStage = stage;
        // Only the provider surrogate has an outer readiness deadline. A progressing handshake
        // must not spend its entire identity/persistence budget on cold PowerShell startup.
        if (options.controllerPid) timer.refresh();
      }
      if (stdout.includes(HELPER_READY)) finish(HELPER_READY);
      else if (stdout.includes('JOB_FAILED')) finish(stdout.trim().split('\n').pop() ?? 'JOB_FAILED');
    });
    helper.once('error', (error) => finish(`JOB_FAILED_SPAWN:${error.message}`));
    helper.once('exit', (code) => finish(stdout.includes(HELPER_READY) ? HELPER_READY : `JOB_FAILED_EXIT:${code}`));
  });

  // The helper outlives this call on purpose. Drop every reference it holds on this event loop — the
  // process and both pipes — so a finished API can still exit by itself. The pipes stay open:
  // closing them could fail a late helper write and end the job (and the API) early.
  helper.unref();
  if (helper.stdin instanceof Socket) helper.stdin.unref();
  if (helper.stdout instanceof Socket) helper.stdout.unref();
  if (helper.stderr instanceof Socket) helper.stderr.unref();

  const record = outcome === HELPER_READY ? readWindowsJobOwnerRecord(ownerRecordPath) : null;
  if (!record || record.jobName !== jobName || record.apiPid !== targetPid) {
    // Without a usable record no execution is ever linked to this job, so removing it is safe.
    rmSync(ownerRecordPath, { force: true });
    const reason = outcome === HELPER_READY ? 'owner_record_missing_after_ready' : outcome;
    return { adopted: false, reason: stderr.trim() ? `${reason}:${stderr.trim().slice(-500)}` : reason };
  }
  const job: WindowsApiJob = { record: { ...record, path: ownerRecordPath }, dataDir };
  if (targetPid === process.pid) currentApiJob = job;
  const { stdin, stdout: control } = helper;
  if (!stdin || !control) return { adopted: true, job };
  stdin.on('error', () => {});
  return {
    adopted: true,
    job,
    async holdWorkingDirectory(path) {
      const response = createInterface({ input: control });
      try {
        const ready = once(response, 'line', { signal: AbortSignal.timeout(HELPER_TIMEOUT_MS) });
        stdin.end(`${JSON.stringify({ path })}\n`);
        const [status] = await ready;
        if (status !== WORKING_DIRECTORY_HELD) throw new Error('windows_provider_working_directory_unverified');
      } finally {
        response.close();
      }
    },
  };
}

export function readWindowsJobOwnerRecord(path: string): WindowsJobOwnerRecord | null {
  try {
    return parseWindowsJobOwnerRecord(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return null;
  }
}

/** Every durable owner record. Anything unreadable is reported, never read as "nothing there". */
export async function readWindowsJobOwnerRecords(dataDir?: string): Promise<{
  records: WindowsJobOwnerEntry[];
  invalidPaths: string[];
}> {
  const directory = resolveWindowsJobDirectory(dataDir);
  let names: string[];
  try {
    names = (await readdir(directory)).filter((name) => name.endsWith('.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { records: [], invalidPaths: [] };
    return { records: [], invalidPaths: [directory] };
  }
  const records: WindowsJobOwnerEntry[] = [];
  const invalidPaths: string[] = [];
  for (let offset = 0; offset < names.length; offset += 32) {
    const batch = await Promise.all(
      names.slice(offset, offset + 32).map(async (name) => {
        const path = join(directory, name);
        const record = await readFile(path, 'utf8')
          .then((text) => parseWindowsJobOwnerRecord(JSON.parse(text)))
          .catch(() => null);
        return { path, record };
      }),
    );
    for (const { path, record } of batch) {
      if (record) records.push({ ...record, path });
      else invalidPaths.push(path);
    }
  }
  return { records, invalidPaths };
}

export function clearWindowsJobOwner(path: string): void {
  rmSync(path, { force: true });
}

/** Synchronous counterpart for callers that hold a synchronous lease transaction. */
export function readWindowsJobOwnerRecordsSync(
  dataDir?: string,
): Awaited<ReturnType<typeof readWindowsJobOwnerRecords>> {
  const directory = resolveWindowsJobDirectory(dataDir);
  let names: string[];
  try {
    names = readdirSync(directory).filter((name) => name.endsWith('.json'));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { records: [], invalidPaths: [] }
      : { records: [], invalidPaths: [directory] };
  }
  const entries = names.map((name) => {
    const path = join(directory, name);
    return { path, record: readWindowsJobOwnerRecord(path) };
  });
  return {
    records: entries.flatMap(({ path, record }) => (record ? [{ ...record, path }] : [])),
    invalidPaths: entries.filter(({ record }) => !record).map(({ path }) => path),
  };
}

export {
  queryWindowsControllers,
  queryWindowsJobStopEvidence,
  queryWindowsJobsStopEvidence,
  type WindowsControllerVerdict,
  type WindowsJobQueryExecute,
  windowsControllerKey,
} from './windows-job-queries.js';
