/**
 * #1838: which executions a Windows API job owned.
 *
 * Written at provider entry, before the provider is marked started, so an execution whose API was
 * killed mid-turn is still joinable to its job's stop verdict after a restart. Keyed by job name,
 * never by API pid: a dead API's pid can be reused, and a pid-keyed link could let one job's absence
 * release another instance's execution. The link carries the full execution identity so recovery
 * can check it against the ledger before releasing anything.
 */

import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type CliExecutionOwnerRef, resolveCatCafeDataRoot } from './cli-process-ownership.js';
import { isClowderJobName } from './windows-job-native.js';

const WINDOWS_JOB_LINKS_DIRECTORY = 'windows-job-execution-links';

export interface WindowsJobExecutionLink {
  v: 1;
  jobName: string;
  execution: CliExecutionOwnerRef;
  linkedAt: number;
}

export type WindowsJobExecutionLinkEntry = WindowsJobExecutionLink & { path: string };

export function resolveWindowsJobLinksDirectory(dataDir?: string): string {
  return join(resolveCatCafeDataRoot(dataDir), WINDOWS_JOB_LINKS_DIRECTORY);
}

function linkFileName(jobName: string, invocationId: string): string {
  // Encoded so both parts stay inside one file-name segment.
  return `${encodeURIComponent(jobName)}.${encodeURIComponent(invocationId)}.json`;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function parseWindowsJobExecutionLink(value: unknown): WindowsJobExecutionLink | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const execution = record.execution as Record<string, unknown> | null | undefined;
  if (record.v !== 1 || typeof execution !== 'object' || execution === null) return null;
  if (!nonEmpty(record.jobName) || !isClowderJobName(record.jobName)) return null;
  const { executionId, invocationId, threadId, catId, userId } = execution;
  if (!nonEmpty(executionId) || !nonEmpty(invocationId) || !nonEmpty(threadId)) return null;
  if (!nonEmpty(catId) || !nonEmpty(userId)) return null;
  if (typeof record.linkedAt !== 'number' || !Number.isSafeInteger(record.linkedAt) || record.linkedAt <= 0)
    return null;
  return {
    v: 1,
    jobName: record.jobName,
    execution: { executionId, invocationId, threadId, catId, userId },
    linkedAt: record.linkedAt,
  };
}

/**
 * Durably link one execution to the job that owns its provider. Atomic, because this record exists
 * for the case where the API is killed at an arbitrary moment: a torn link would leave its
 * execution protected forever.
 */
export function recordWindowsJobExecutionLink(options: {
  dataDir?: string;
  jobName: string;
  execution: CliExecutionOwnerRef;
}): WindowsJobExecutionLinkEntry {
  const directory = resolveWindowsJobLinksDirectory(options.dataDir);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const link: WindowsJobExecutionLink = {
    v: 1,
    jobName: options.jobName,
    execution: { ...options.execution },
    linkedAt: Date.now(),
  };
  const path = join(directory, linkFileName(options.jobName, options.execution.invocationId));
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, `${JSON.stringify(link)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    renameSync(temporaryPath, path);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
  return { ...link, path };
}

interface WindowsJobLinkGroup {
  links: WindowsJobExecutionLinkEntry[];
  invalidPaths: string[];
}

/** One post-controller directory view for a recovery pass. A filename alone can keep a job protected. */
export async function readWindowsJobLinkSnapshot(jobNames: readonly string[], dataDir?: string) {
  const directory = resolveWindowsJobLinksDirectory(dataDir);
  const byJob = new Map<string, WindowsJobLinkGroup>(jobNames.map((name) => [name, { links: [], invalidPaths: [] }]));
  const byPrefix = new Map([...byJob].map(([name, group]) => [encodeURIComponent(name), group]));
  const byInvocation = new Map<string, string[]>();
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    if (!missing) for (const group of byJob.values()) group.invalidPaths.push(directory);
    return { byJob, jobsLinkedTo: () => (missing ? [] : null) };
  }

  const candidates = names.flatMap((name) => {
    if (!name.endsWith('.json')) return [];
    const stem = name.slice(0, -5);
    const groups: Array<{ prefix: string; group: WindowsJobLinkGroup }> = [];
    // Dots are allowed within either encoded segment. Failed bodies still count for every
    // filename suffix the previous exact invocation lookup would have matched.
    for (let dot = stem.indexOf('.'); dot !== -1; dot = stem.indexOf('.', dot + 1)) {
      const prefix = stem.slice(0, dot);
      const invocation = stem.slice(dot + 1);
      const jobs = byInvocation.get(invocation);
      if (jobs) jobs.push(prefix);
      else byInvocation.set(invocation, [prefix]);
      const group = byPrefix.get(prefix);
      if (group) groups.push({ prefix, group });
    }
    return groups.length ? [{ name, groups }] : [];
  });
  for (let offset = 0; offset < candidates.length; offset += 32) {
    const batch = await Promise.all(
      candidates.slice(offset, offset + 32).map(async ({ name, groups }) => {
        const path = join(directory, name);
        const link = await readFile(path, 'utf8')
          .then((text) => parseWindowsJobExecutionLink(JSON.parse(text)))
          .catch(() => null);
        return { name, groups, path, link };
      }),
    );
    for (const { name, groups, path, link } of batch) {
      for (const { prefix, group } of groups) {
        if (
          link &&
          encodeURIComponent(link.jobName) === prefix &&
          name === linkFileName(link.jobName, link.execution.invocationId)
        ) {
          group.links.push({ ...link, path });
        } else group.invalidPaths.push(path);
      }
    }
  }
  return {
    byJob,
    jobsLinkedTo(invocationId: string): string[] | null {
      try {
        return (byInvocation.get(encodeURIComponent(invocationId)) ?? []).map((name) => decodeURIComponent(name));
      } catch {
        return null;
      }
    },
  };
}

/**
 * The job of every link that names this invocation, read from file names alone so that a link whose
 * content cannot be read still counts. A stop needs every one of these jobs closed. Null when the
 * links cannot be listed, since then no set of jobs is known to be complete.
 */
function linkedWindowsJobNames(names: string[], invocationId: string): string[] | null {
  const suffix = `.${encodeURIComponent(invocationId)}.json`;
  // A foreign name that merely ends like this one decodes to a job no closed job matches, so it keeps
  // the protection instead of releasing anything.
  try {
    return names
      .filter((name) => name.endsWith(suffix))
      .map((name) => decodeURIComponent(name.slice(0, -suffix.length)));
  } catch {
    return null;
  }
}

export async function readWindowsJobNamesLinkedTo(invocationId: string, dataDir?: string): Promise<string[] | null> {
  try {
    return linkedWindowsJobNames(await readdir(resolveWindowsJobLinksDirectory(dataDir)), invocationId);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
  }
}

/** The synchronous lease API needs the same fail-closed directory evidence. */
export function readWindowsJobNamesLinkedToSync(invocationId: string, dataDir?: string): string[] | null {
  try {
    return linkedWindowsJobNames(readdirSync(resolveWindowsJobLinksDirectory(dataDir)), invocationId);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
  }
}

export function clearWindowsJobExecutionLink(path: string): void {
  rmSync(path, { force: true });
}
