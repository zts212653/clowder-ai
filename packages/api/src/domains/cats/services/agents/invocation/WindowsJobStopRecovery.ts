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

import type { CliExecutionOwnerRef } from '../../../../../utils/cli-process-ownership.js';
import {
  clearWindowsJobExecutionLink,
  readWindowsJobLinkSnapshot,
  readWindowsJobNamesLinkedTo,
  type WindowsJobExecutionLinkEntry,
} from '../../../../../utils/windows-job-execution-links.js';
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

/**
 * Bounded hard fallback for an orphaned provider-host job: when an execution no
 * longer has a live tracker or queue producer, a still-present job whose owning host
 * outlived the orphan grace is terminated by killing the host pid recorded in the
 * job owner record (the helper exits and closes the job, reaping the tree). The
 * caller must record provider teardown and re-read the execution afterwards; this
 * function never settles a turn or removes evidence by itself.
 */
export async function terminateOrphanWindowsJobHosts(options: {
  executionId: string;
  /** Links are keyed by the child invocation id, not the parent execution id. */
  invocationIds: readonly string[];
  dataDir?: string;
  execute?: WindowsJobQueryExecute;
}): Promise<OrphanWindowsJobTermination> {
  const jobNameSet = new Set<string>();
  for (const invocationId of options.invocationIds) {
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
  const { records } = await readWindowsJobOwnerRecords(options.dataDir);
  const targets = records.filter((record) => jobNames.includes(record.jobName));
  const readVerdicts = async () => {
    const resolution = await resolveWindowsJobStopEvidence({ dataDir: options.dataDir, execute: options.execute });
    const states = new Map<string, { verdict: WindowsJobStopVerdict; reason: string; activeProcesses: number }>();
    for (const { job } of resolution.verifiedStopped)
      states.set(job.jobName, { verdict: 'absent', reason: 'job_absent', activeProcesses: 0 });
    for (const job of resolution.unresolved)
      states.set(job.jobName, { verdict: job.verdict, reason: job.reason, activeProcesses: 0 });
    for (const name of jobNames)
      if (!states.has(name)) states.set(name, { verdict: 'unknown', reason: 'job_not_in_resolution', activeProcesses: 0 });
    return states;
  };
  let states = await readVerdicts();
  const terminatedPids: number[] = [];
  for (const record of targets) {
    if (states.get(record.jobName)?.verdict !== 'present') continue;
    // The owner record's apiPid is the provider-host process inside the job. Killing
    // it closes the job (the helper then exits); the controller API is a different pid.
    for (const pid of [record.apiPid, record.helperPid]) {
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || terminatedPids.includes(pid)) continue;
      try {
        process.kill(pid, 'SIGKILL');
        terminatedPids.push(pid);
        if (pid === record.apiPid) break;
      } catch {
        // Try the helper (which holds the job handle) before giving up on this job.
      }
    }
  }
  for (let attempt = 0; attempt < 10; attempt += 1) {
    states = await readVerdicts();
    if (jobNames.every((name) => states.get(name)?.verdict === 'absent')) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const remaining = jobNames.map((jobName) => ({
    jobName,
    ...(states.get(jobName) ?? { verdict: 'unknown' as const, reason: 'job_not_in_resolution', activeProcesses: 0 }),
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
