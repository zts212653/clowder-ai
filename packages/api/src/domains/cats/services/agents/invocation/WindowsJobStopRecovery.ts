/**
 * #1838: turn verified absence of every linked Windows job and launch controller into exact
 * provider teardown proof, so the existing TurnExecution owner can settle the execution.
 *
 * Two steps, around the existing startup reconciler:
 *   1. `recordVerifiedWindowsJobTeardowns` (before it): for a job that verifiably closed, write
 *      `recordProviderTeardown` on each linked execution whose ledger identity matches the link.
 *      A child already terminal still needs its independent physical proof. The reconciler then
 *      settles running executions through the normal callback auth, response and parent path.
 *   2. `clearSettledWindowsJobEvidence` (after it): remove an exact link only after its execution
 *      ended and any started provider's teardown is durable. Keep the job record while any covered
 *      link needs it, so an interrupted pass retries the same proof.
 *
 * Present, other-session and unknown jobs release nothing; their executions stay protected and are
 * reported by exact invocation id.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { CliExecutionOwnerRef } from '../../../../../utils/cli-process-ownership.js';
import {
  clearWindowsJobExecutionLink,
  readWindowsJobLinkSnapshot,
  readWindowsJobNamesLinkedTo,
  type WindowsJobExecutionLinkEntry,
} from '../../../../../utils/windows-job-execution-links.js';
import {
  type OrphanProviderJobTarget,
  orphanProviderJobTerminationScript,
  PROVIDER_JOB_NAME_PREFIX,
  powershellArgs,
} from '../../../../../utils/windows-job-native.js';
import {
  clearWindowsJobOwner,
  queryWindowsControllers,
  queryWindowsJobsStopEvidence,
  readWindowsJobOwnerRecords,
  type WindowsControllerVerdict,
  type WindowsJobOwnerEntry,
  type WindowsJobQueryExecute,
  type WindowsJobStopVerdict,
  windowsControllerKey,
} from '../../../../../utils/windows-job-owner.js';
import type { ITurnExecutionStore, TurnExecutionRecord } from '../../stores/ports/TurnExecutionStore.js';

export interface WindowsJobStopResolution {
  /** Jobs that verifiably closed, with every execution linked to them. */
  verifiedStopped: Array<{
    job: WindowsJobOwnerEntry;
    verifiedAt: number;
    links: WindowsJobExecutionLinkEntry[];
    /** Links that could not be read; the job's evidence is kept while any exist. */
    invalidLinkPaths: string[];
  }>;
  /** Jobs still present, in another session, or unknown. Nothing they own may be released. */
  unresolved: Array<{
    jobName: string;
    verdict: WindowsJobStopVerdict;
    reason: string;
    invocationIds: string[];
    /** Readable links of a job that could be queried; none for an unreadable owner record. */
    links?: WindowsJobExecutionLinkEntry[];
  }>;
  /** The controlling API of each closed provider-host job, keyed by exact pid and birth. */
  controllers: Map<string, WindowsControllerVerdict>;
  jobsLinkedTo(invocationId: string): string[] | null;
}

/** Resolve every durable job record except this process's own into a stop verdict. */
export async function resolveWindowsJobStopEvidence(
  options: { dataDir?: string; currentJobName?: string; execute?: WindowsJobQueryExecute } = {},
): Promise<WindowsJobStopResolution> {
  const { records, invalidPaths } = await readWindowsJobOwnerRecords(options.dataDir);
  const jobs = await queryWindowsJobsStopEvidence(
    records.filter((job) => job.jobName !== options.currentJobName),
    options,
  );
  const verifiedAt = Date.now();
  const controllerRecords = jobs.flatMap(({ job, evidence }) =>
    evidence.verdict === 'absent' && job.controller ? [{ ...job.controller, sessionId: job.sessionId }] : [],
  );
  const controllers = await queryWindowsControllers(controllerRecords, options);
  // Once a controller is proven gone its link set is final. Include any other job named by
  // the same execution, even when that job is unreadable or has no usable owner record.
  const { byJob, jobsLinkedTo } = await readWindowsJobLinkSnapshot(
    jobs.map(({ job }) => job.jobName),
    options.dataDir,
  );
  const resolution: WindowsJobStopResolution = { verifiedStopped: [], unresolved: [], controllers, jobsLinkedTo };
  for (const { job, evidence } of jobs) {
    const group = byJob.get(job.jobName);
    const links = group?.links ?? [];
    if (evidence.verdict === 'absent') {
      resolution.verifiedStopped.push({ job, verifiedAt, links, invalidLinkPaths: group?.invalidPaths ?? [] });
    } else {
      resolution.unresolved.push({
        jobName: job.jobName,
        verdict: evidence.verdict,
        reason: evidence.reason,
        invocationIds: links.map((link) => link.execution.invocationId),
        links,
      });
    }
  }
  for (const path of invalidPaths) {
    resolution.unresolved.push({
      jobName: '',
      verdict: 'unknown',
      reason: `owner_record_unreadable:${path}`,
      invocationIds: [],
    });
  }
  return resolution;
}

/**
 * A closed job proves its host's tree gone, but not that its controlling API cannot start another
 * host for the same execution. An API-member job (no controller) closed only when that API died.
 */
function controllerGone(resolution: WindowsJobStopResolution, job: WindowsJobOwnerEntry): boolean {
  return !job.controller || resolution.controllers.get(windowsControllerKey(job.controller)) === 'gone';
}

type WindowsJobExecutionIdentity = Omit<CliExecutionOwnerRef, 'executionId'> & { parentInvocationId: string };

function matchesLinkedExecution(record: WindowsJobExecutionIdentity, execution: CliExecutionOwnerRef): boolean {
  return (
    record.invocationId === execution.invocationId &&
    record.parentInvocationId === execution.executionId &&
    record.threadId === execution.threadId &&
    record.catId === execution.catId &&
    record.userId === execution.userId
  );
}

export interface WindowsJobTeardownPass {
  resolution: WindowsJobStopResolution;
  /** Executions whose teardown was recorded in this pass. */
  released: string[];
  /** Executions or links that keep their protection, with the exact reason. */
  preserved: Array<{ invocationId: string; reason: string }>;
  /**
   * Running executions with positive proof that an owner can still write them: exactly linked to a
   * job still present, or to a closed job whose exact controller API is alive and could start
   * another host. Only these join the live-owner exclusion; an unknown is not a live owner.
   */
  liveOwners: string[];
  /** False when a candidate's canonical record could not be read: no child may be interrupted then. */
  liveOwnersComplete: boolean;
}

// Physical teardown remains independent of the Host terminal and of older tracking flags.
function needsProviderStopProof(record: TurnExecutionRecord): boolean {
  return record.providerStartedAt !== undefined && record.providerTeardownAt === undefined;
}

/** Pending Job ownership is independent of a turn verdict or its host's exit. */
export async function pendingWindowsJobLink(
  record: TurnExecutionRecord,
  dataDir?: string,
): Promise<'none' | 'linked' | 'unknown'> {
  if (!needsProviderStopProof(record)) return 'none';
  const jobs = await readWindowsJobNamesLinkedTo(record.invocationId, dataDir);
  if (jobs === null) return process.platform === 'win32' ? 'unknown' : 'none';
  if (jobs.length === 0) return 'none';
  const { byJob } = await readWindowsJobLinkSnapshot(jobs, dataDir);
  return [...byJob.values()].some(({ links }) =>
    links.some(({ execution }) => matchesLinkedExecution(record, execution)),
  )
    ? 'linked'
    : 'unknown';
}

export interface OrphanWindowsJobTermination {
  attempted: boolean;
  stopped: boolean;
  jobNames: string[];
  terminatedPids: number[];
  remaining: Array<{ jobName: string; verdict: WindowsJobStopVerdict; reason: string; activeProcesses: number }>;
}

const execFileAsync = promisify(execFile);
const ORPHAN_TERMINATION_OPTIONS = { timeout: 10_000, windowsHide: true, maxBuffer: 1024 * 1024 };
const ORPHAN_POLL_ATTEMPTS = 10;
const ORPHAN_POLL_INTERVAL_MS = 200;

interface NativeOrphanRow {
  jobName: string;
  action: 'absent' | 'terminated' | 'refused' | 'unknown';
  state: WindowsJobStopVerdict;
  reason: string;
  activeProcesses: number;
  terminatedPid?: number;
}

function parseNativeOrphanRows(
  stdout: string,
  targets: readonly OrphanProviderJobTarget[],
): Map<string, NativeOrphanRow> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
  } catch {
    return null;
  }
  const values = Array.isArray(parsed) ? parsed : [parsed];
  if (values.length !== targets.length) return null;
  const rows = new Map<string, NativeOrphanRow>();
  for (const value of values) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const row = value as Record<string, unknown>;
    if (
      typeof row.jobName !== 'string' ||
      typeof row.reason !== 'string' ||
      (row.action !== 'absent' &&
        row.action !== 'terminated' &&
        row.action !== 'refused' &&
        row.action !== 'unknown') ||
      (row.state !== 'absent' && row.state !== 'present' && row.state !== 'unknown') ||
      typeof row.activeProcesses !== 'number' ||
      !Number.isSafeInteger(row.activeProcesses) ||
      row.activeProcesses < 0 ||
      rows.has(row.jobName)
    )
      return null;
    const target = targets.find((entry) => entry.jobName === row.jobName);
    if (!target) return null;
    if (row.action === 'terminated') {
      if (row.terminatedPid !== target.apiPid) return null;
    } else if (row.terminatedPid !== undefined) {
      return null;
    }
    if (row.action === 'absent' && row.state !== 'absent') return null;
    if (row.action === 'refused' && row.state !== 'present') return null;
    rows.set(row.jobName, {
      jobName: row.jobName,
      action: row.action,
      state: row.state,
      reason: row.reason.slice(0, 500),
      activeProcesses: row.activeProcesses,
      ...(typeof row.terminatedPid === 'number' ? { terminatedPid: row.terminatedPid } : {}),
    });
  }
  return targets.every((target) => rows.has(target.jobName)) ? rows : null;
}

async function ownerActivity(
  isOwnerActive: (() => boolean | Promise<boolean>) | undefined,
): Promise<'inactive' | 'active_owner_present' | 'active_owner_unverified' | 'active_owner_unknown'> {
  if (typeof isOwnerActive !== 'function') return 'active_owner_unverified';
  try {
    return (await isOwnerActive()) ? 'active_owner_present' : 'inactive';
  } catch {
    return 'active_owner_unknown';
  }
}

/**
 * Bounded hard fallback for an orphaned provider-host job. Only a present, exact
 * provider-host Job with an exclusive execution link, one complete owner record,
 * no active owner, and a recorded host process proven to be inside that same kernel
 * job is terminated. The native step binds the membership check and termination to
 * the opened process handle, so a stale/forged pid is never signalled; helper and
 * controller are verified outside the job and are never termination targets. Any
 * incomplete, ambiguous, mismatched, cross-session or legacy API-job evidence is
 * preserved and diagnosed. The caller must record provider teardown and re-read
 * the execution afterwards; this function never settles a turn or removes evidence.
 */
export async function terminateOrphanWindowsJobHosts(options: {
  executionId: string;
  /** Links are keyed by the child invocation id, not the parent execution id. */
  invocationIds: readonly string[];
  dataDir?: string;
  execute?: WindowsJobQueryExecute;
  /** Required fail-closed gate: the caller proves no live tracker/producer remains. */
  isOwnerActive?: () => boolean | Promise<boolean>;
}): Promise<OrphanWindowsJobTermination> {
  const invocationIds = [...new Set(options.invocationIds.filter((id) => typeof id === 'string' && id.length > 0))];
  const executionId = options.executionId;
  if (typeof executionId !== 'string' || executionId.length === 0) {
    return {
      attempted: false,
      stopped: false,
      jobNames: [],
      terminatedPids: [],
      remaining: [{ jobName: '', verdict: 'unknown', reason: 'execution_id_missing', activeProcesses: 0 }],
    };
  }
  const jobNameSet = new Set<string>();
  for (const invocationId of invocationIds) {
    const names = await readWindowsJobNamesLinkedTo(invocationId, options.dataDir);
    if (names === null)
      return {
        attempted: true,
        stopped: false,
        jobNames: [],
        terminatedPids: [],
        remaining: [{ jobName: '', verdict: 'unknown', reason: 'links_unreadable', activeProcesses: 0 }],
      };
    for (const name of names) jobNameSet.add(name);
  }
  const jobNames = [...jobNameSet];
  if (jobNames.length === 0) {
    return { attempted: false, stopped: false, jobNames: [], terminatedPids: [], remaining: [] };
  }
  const snapshot = await readWindowsJobLinkSnapshot(jobNames, options.dataDir);
  let snapshotStable = true;
  for (const invocationId of invocationIds) {
    const names = snapshot.jobsLinkedTo(invocationId);
    if (names === null || names.some((name) => !jobNameSet.has(name))) {
      snapshotStable = false;
      break;
    }
  }
  const owners = await readWindowsJobOwnerRecords(options.dataDir);
  const recordsByJob = new Map<string, WindowsJobOwnerEntry[]>();
  for (const record of owners.records) {
    if (!jobNameSet.has(record.jobName)) continue;
    recordsByJob.set(record.jobName, [...(recordsByJob.get(record.jobName) ?? []), record]);
  }
  const remainingStates = new Map<
    string,
    { verdict: WindowsJobStopVerdict; reason: string; activeProcesses: number }
  >();
  const targets: OrphanProviderJobTarget[] = [];
  for (const jobName of jobNames) {
    if (!snapshotStable) {
      remainingStates.set(jobName, { verdict: 'unknown', reason: 'link_set_unstable', activeProcesses: 0 });
      continue;
    }
    const group = snapshot.byJob.get(jobName);
    if (!group || group.invalidPaths.length > 0) {
      remainingStates.set(jobName, { verdict: 'unknown', reason: 'link_unreadable', activeProcesses: 0 });
      continue;
    }
    if (group.links.length === 0) {
      remainingStates.set(jobName, { verdict: 'unknown', reason: 'link_missing', activeProcesses: 0 });
      continue;
    }
    if (
      group.links.some(
        (link) => link.execution.executionId !== executionId || !invocationIds.includes(link.execution.invocationId),
      )
    ) {
      remainingStates.set(jobName, { verdict: 'unknown', reason: 'link_foreign_execution', activeProcesses: 0 });
      continue;
    }
    if (!jobName.startsWith(PROVIDER_JOB_NAME_PREFIX) || jobName.length <= PROVIDER_JOB_NAME_PREFIX.length) {
      remainingStates.set(jobName, { verdict: 'unknown', reason: 'job_not_provider_host', activeProcesses: 0 });
      continue;
    }
    if (owners.invalidPaths.length > 0) {
      remainingStates.set(jobName, { verdict: 'unknown', reason: 'owner_records_unreadable', activeProcesses: 0 });
      continue;
    }
    const matchingRecords = recordsByJob.get(jobName) ?? [];
    if (matchingRecords.length === 0) {
      remainingStates.set(jobName, { verdict: 'unknown', reason: 'owner_record_missing', activeProcesses: 0 });
      continue;
    }
    if (matchingRecords.length > 1) {
      remainingStates.set(jobName, { verdict: 'unknown', reason: 'owner_record_ambiguous', activeProcesses: 0 });
      continue;
    }
    const record = matchingRecords[0];
    if (!record.controller) {
      remainingStates.set(jobName, { verdict: 'unknown', reason: 'controller_missing', activeProcesses: 0 });
      continue;
    }
    if (
      record.apiPid === record.helperPid ||
      record.apiPid === record.controller.pid ||
      record.helperPid === record.controller.pid
    ) {
      remainingStates.set(jobName, { verdict: 'unknown', reason: 'owner_pid_alias', activeProcesses: 0 });
      continue;
    }
    if (record.apiPid === process.pid || record.helperPid === process.pid) {
      remainingStates.set(jobName, { verdict: 'unknown', reason: 'owner_pid_self', activeProcesses: 0 });
      continue;
    }
    targets.push({
      jobName,
      apiPid: record.apiPid,
      helperPid: record.helperPid,
      sessionId: record.sessionId,
      createdAt: record.createdAt,
      controller: record.controller,
    });
  }

  const terminatedPids: number[] = [];
  const terminatedJobs: OrphanProviderJobTarget[] = [];
  if (targets.length > 0) {
    const activity = await ownerActivity(options.isOwnerActive);
    if (activity !== 'inactive') {
      for (const target of targets)
        remainingStates.set(target.jobName, { verdict: 'unknown', reason: activity, activeProcesses: 0 });
    } else {
      const args = powershellArgs(orphanProviderJobTerminationScript(targets));
      try {
        const { stdout } = await (options.execute ?? execFileAsync)('powershell.exe', args, ORPHAN_TERMINATION_OPTIONS);
        const rows = parseNativeOrphanRows(stdout, targets);
        if (!rows) {
          for (const target of targets)
            remainingStates.set(target.jobName, {
              verdict: 'unknown',
              reason: 'native_result_incomplete',
              activeProcesses: 0,
            });
        } else {
          for (const target of targets) {
            const row = rows.get(target.jobName);
            if (!row) continue;
            if (row.action === 'terminated') {
              terminatedPids.push(target.apiPid);
              terminatedJobs.push(target);
            } else {
              remainingStates.set(target.jobName, {
                verdict: row.action === 'absent' ? 'absent' : row.state,
                reason: row.reason,
                activeProcesses: row.activeProcesses,
              });
            }
          }
        }
      } catch (error) {
        const reason = `native_termination_failed:${String(error)}`.slice(0, 500);
        for (const target of targets)
          remainingStates.set(target.jobName, { verdict: 'unknown', reason, activeProcesses: 0 });
      }
    }
  }

  if (terminatedJobs.length > 0) {
    const records = terminatedJobs.map(({ jobName, sessionId }) => ({ jobName, sessionId }));
    let states = new Map<string, { verdict: WindowsJobStopVerdict; reason: string; activeProcesses: number }>();
    for (let attempt = 0; attempt < ORPHAN_POLL_ATTEMPTS; attempt += 1) {
      const verdicts = await queryWindowsJobsStopEvidence(records, {
        ...(options.execute ? { execute: options.execute } : {}),
      });
      states = new Map(verdicts.map(({ job, evidence }) => [job.jobName, evidence]));
      if (terminatedJobs.every(({ jobName }) => states.get(jobName)?.verdict === 'absent')) break;
      await new Promise((resolve) => setTimeout(resolve, ORPHAN_POLL_INTERVAL_MS));
    }
    for (const { jobName } of terminatedJobs) {
      const state = states.get(jobName);
      if (state?.verdict === 'absent') {
        remainingStates.set(jobName, {
          verdict: 'absent',
          reason: 'job_closed_after_verified_host_termination',
          activeProcesses: 0,
        });
      } else if (state?.verdict === 'present') {
        remainingStates.set(jobName, {
          verdict: 'present',
          reason: 'job_still_present_after_verified_host_termination',
          activeProcesses: state.activeProcesses,
        });
      } else {
        remainingStates.set(jobName, {
          verdict: 'unknown',
          reason: state?.reason ?? 'job_query_after_termination_failed',
          activeProcesses: 0,
        });
      }
    }
  }

  const remaining = jobNames.map((jobName) => ({
    jobName,
    ...(remainingStates.get(jobName) ?? {
      verdict: 'unknown' as const,
      reason: 'job_not_processed',
      activeProcesses: 0,
    }),
  }));
  return {
    attempted: true,
    stopped: remaining.every((job) => job.verdict === 'absent'),
    jobNames,
    terminatedPids,
    remaining,
  };
}

export async function recordVerifiedWindowsJobTeardowns(options: {
  store: Pick<ITurnExecutionStore, 'get' | 'recordProviderTeardown'>;
  dataDir?: string;
  currentJobName?: string;
  execute?: WindowsJobQueryExecute;
}): Promise<WindowsJobTeardownPass> {
  const resolution = await resolveWindowsJobStopEvidence(options);
  const pass: WindowsJobTeardownPass = {
    resolution,
    released: [],
    liveOwners: [],
    liveOwnersComplete: true,
    preserved: [
      ...resolution.unresolved.flatMap((job) =>
        job.invocationIds.map((invocationId) => ({ invocationId, reason: `job_${job.verdict}:${job.reason}` })),
      ),
      ...resolution.verifiedStopped.flatMap((job) =>
        job.invalidLinkPaths.map((path) => ({ invocationId: `unknown:${path}`, reason: 'link_unreadable' })),
      ),
    ],
  };
  const closedJobs = new Map(resolution.verifiedStopped.map(({ job }) => [job.jobName, job]));
  // One execution can be linked to several closed jobs; it is decided once.
  const candidates = [
    ...new Map(
      resolution.verifiedStopped.flatMap((job) =>
        job.links.map(({ execution }) => [execution.invocationId, { execution, verifiedAt: job.verifiedAt }] as const),
      ),
    ).values(),
  ];
  for (const { execution, verifiedAt } of candidates) {
    // One unreachable record must not stop the others or fail the whole startup recovery.
    try {
      const record = await options.store.get(execution.invocationId);
      if (!record) continue;
      if (!matchesLinkedExecution(record, execution)) {
        pass.preserved.push({ invocationId: execution.invocationId, reason: 'link_identity_mismatch' });
        continue;
      }
      // Started-but-unconfirmed is the only state that needs the proof; the rest settle normally.
      if (!needsProviderStopProof(record)) continue;
      // One closed job says nothing about a writer in another (a retry can rebuild the provider in a
      // new host): every job this execution ran in must be among the verifiably closed ones.
      const linkedJobs = resolution.jobsLinkedTo(execution.invocationId);
      if (!linkedJobs || linkedJobs.some((jobName) => !closedJobs.has(jobName))) {
        pass.preserved.push({ invocationId: execution.invocationId, reason: 'linked_job_not_closed' });
        continue;
      }
      // Its API could still launch a new host into it: the execution keeps its protection until
      // every controlling API is verifiably gone.
      if (
        linkedJobs.some((name) => {
          const job = closedJobs.get(name);
          return !job || !controllerGone(resolution, job);
        })
      ) {
        pass.preserved.push({ invocationId: execution.invocationId, reason: 'controller_not_gone' });
        continue;
      }
      await options.store.recordProviderTeardown(execution.invocationId, verifiedAt);
      const committed = await options.store.get(execution.invocationId);
      if (!committed || !matchesLinkedExecution(committed, execution) || committed.providerTeardownAt === undefined) {
        pass.preserved.push({ invocationId: execution.invocationId, reason: 'teardown_not_committed' });
        continue;
      }
      pass.released.push(execution.invocationId);
    } catch (error) {
      pass.preserved.push({ invocationId: execution.invocationId, reason: `teardown_write_failed:${String(error)}` });
    }
  }
  for (const { execution } of liveOwnerLinks(resolution)) {
    // A link protects only the canonical execution it names exactly, never one a stray file mentions.
    try {
      const record = await options.store.get(execution.invocationId);
      if (record?.status === 'running' && matchesLinkedExecution(record, execution))
        pass.liveOwners.push(execution.invocationId);
    } catch {
      pass.liveOwnersComplete = false;
    }
  }
  return pass;
}

/**
 * The links that carry positive live-owner proof: a job still present, or a closed job whose exact
 * controller API is alive and can start another host. An unknown is never in here. Startup recovery
 * and every uncontrollable failed write read this one rule.
 */
function liveOwnerLinks(resolution: WindowsJobStopResolution): WindowsJobExecutionLinkEntry[] {
  return [
    ...resolution.unresolved.filter((job) => job.verdict === 'present').flatMap((job) => job.links ?? []),
    ...resolution.verifiedStopped
      .filter(
        ({ job }) => job.controller && resolution.controllers.get(windowsControllerKey(job.controller)) === 'alive',
      )
      .flatMap((job) => job.links),
  ];
}

/**
 * The first of these running executions that a live owner can still write, by the same rule startup
 * recovery uses; each must match its link exactly. Undefined when none has positive proof, so an
 * unknown settles through the ordinary failure path without a teardown.
 */
export async function findWindowsLiveOwner(options: {
  records: readonly TurnExecutionRecord[];
  store: Pick<ITurnExecutionStore, 'get'>;
  dataDir?: string;
  execute?: WindowsJobQueryExecute;
}): Promise<{ invocationId: string } | undefined> {
  const running = options.records.filter((record) => record.status === 'running');
  if (running.length === 0) return undefined;
  const live = liveOwnerLinks(await resolveWindowsJobStopEvidence(options));
  const candidates = live.filter((link) =>
    running.some(
      (record) => link.execution.invocationId === record.invocationId && matchesLinkedExecution(record, link.execution),
    ),
  );
  const owners = await Promise.all(
    candidates.map(async (link) => {
      const { invocationId } = link.execution;
      const current = await options.store.get(invocationId);
      // The query can outlive a normal stop. Discard its snapshot only after
      // the exact producer committed teardown and retired every job link.
      if (
        current &&
        matchesLinkedExecution(current, link.execution) &&
        current.status !== 'running' &&
        current.providerTeardownAt !== undefined &&
        (await readWindowsJobNamesLinkedTo(invocationId, options.dataDir))?.length === 0
      )
        return undefined;
      return { invocationId };
    }),
  );
  return owners.find((owner) => owner !== undefined);
}

/** Read physical stop proof for one exact execution without settling it or retiring its links. */
export async function readExactWindowsJobStopProof(options: {
  record: WindowsJobExecutionIdentity;
  dataDir?: string;
  execute?: WindowsJobQueryExecute;
}): Promise<
  { stopped: true; verifiedAt: number; links: WindowsJobExecutionLinkEntry[] } | { stopped: false; reason: string }
> {
  const { record } = options;
  const resolution = await resolveWindowsJobStopEvidence(options);
  // Every job this execution ran in must be verifiably closed: one closed job proves nothing about a
  // writer in another. A job still open names the reason the user sees.
  const owner = resolution.unresolved.find((job) => job.invocationIds.includes(record.invocationId));
  if (owner) return { stopped: false, reason: `job_${owner.verdict}:${owner.reason}` };
  const linkedJobs = await readWindowsJobNamesLinkedTo(record.invocationId, options.dataDir);
  if (!linkedJobs) return { stopped: false, reason: 'links_unreadable' };
  if (linkedJobs.length === 0) return { stopped: false, reason: 'no_windows_job_link' };
  const closed = resolution.verifiedStopped.filter(({ job }) => linkedJobs.includes(job.jobName));
  if (closed.length < linkedJobs.length) return { stopped: false, reason: 'linked_job_not_closed' };
  if (closed.some(({ job }) => !controllerGone(resolution, job)))
    return { stopped: false, reason: 'controller_not_gone' };
  const links = closed.flatMap((job) =>
    job.links.filter((entry) => entry.execution.invocationId === record.invocationId),
  );
  if (links.length < linkedJobs.length) return { stopped: false, reason: 'link_unreadable' };
  if (links.some((link) => !matchesLinkedExecution(record, link.execution)))
    return { stopped: false, reason: 'link_identity_mismatch' };
  return { stopped: true, verifiedAt: Math.max(...closed.map((job) => job.verifiedAt)), links };
}

/** Settle a user's Stop using exact Windows Job proof. Nothing is killed here. */
export async function stopWithWindowsJobProof(options: {
  store: Pick<ITurnExecutionStore, 'get' | 'recordProviderTeardown' | 'transitionTerminal'>;
  record: TurnExecutionRecord;
  dataDir?: string;
  execute?: WindowsJobQueryExecute;
}): Promise<{ stopped: true; record: TurnExecutionRecord } | { stopped: false; reason: string }> {
  const { record } = options;
  const proof = await readExactWindowsJobStopProof(options);
  if (!proof.stopped) return proof;
  const { links, verifiedAt } = proof;
  const current = await options.store.get(record.invocationId);
  if (!current || links.some((link) => !matchesLinkedExecution(current, link.execution)))
    return { stopped: false, reason: 'link_identity_mismatch' };
  // transitionTerminal intentionally preserves an earlier ending. Commit the independent physical
  // fact first, so a concurrent terminal cannot discard it before the last durable link is removed.
  await options.store.recordProviderTeardown(record.invocationId, verifiedAt);
  const committed = await options.store.get(record.invocationId);
  if (!committed || links.some((link) => !matchesLinkedExecution(committed, link.execution)))
    return { stopped: false, reason: 'link_identity_mismatch' };
  if (committed.providerTeardownAt === undefined) return { stopped: false, reason: 'teardown_not_committed' };
  const result = await options.store.transitionTerminal(record.invocationId, {
    status: 'canceled',
    endedAt: verifiedAt,
    terminalReason: 'user_cancel',
    providerTeardownAt: verifiedAt,
  });
  if (!result.record || result.record.status === 'running') return { stopped: false, reason: 'terminal_not_committed' };
  // The caller settles the ended turn's response next; the terminal record carries what it needs.
  for (const link of links) clearWindowsJobExecutionLink(link.path);
  return { stopped: true, record: result.record };
}

export async function clearSettledWindowsJobEvidence(options: {
  store: Pick<ITurnExecutionStore, 'get'>;
  pass: WindowsJobTeardownPass;
}): Promise<{ clearedLinks: number; clearedJobs: number }> {
  let clearedLinks = 0;
  let clearedJobs = 0;
  for (const { job, links, invalidLinkPaths } of options.pass.resolution.verifiedStopped) {
    let retained = invalidLinkPaths.length;
    for (const link of links) {
      const record = await options.store.get(link.execution.invocationId);
      if (
        record &&
        (record.status === 'running' ||
          needsProviderStopProof(record) ||
          !matchesLinkedExecution(record, link.execution))
      ) {
        retained += 1;
        continue;
      }
      clearWindowsJobExecutionLink(link.path);
      clearedLinks += 1;
    }
    if (retained > 0) continue;
    clearWindowsJobOwner(job.path);
    clearedJobs += 1;
  }
  return { clearedLinks, clearedJobs };
}
