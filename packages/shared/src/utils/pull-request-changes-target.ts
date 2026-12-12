import { prSubjectKey } from './subject-key.js';

export interface PullRequestChangesTarget {
  kind: 'github-pr';
  v: 1;
  repoFullName: string;
  prNumber: number;
  /**
   * Registered local worktree coordinate. The empty string means "not supplied":
   * the host resolves a worktree for the repository, or reads the PR remotely
   * when the caller explicitly permits a foreign repository.
   */
  worktreeId: string;
  threadId: string | null;
}

export interface PullRequestChangesData {
  target: PullRequestChangesTarget;
  comparison: { baseSha: string; headSha: string; mergeBaseSha: string };
  changedFiles: { path: string; status: string; previousPath?: string; patchState: 'available' | 'unavailable' }[];
  diff: string;
  totalChangedFiles: number;
  completeness: 'complete' | 'partial';
  omissions: ('filtered_paths' | 'file_limit' | 'missing_patch' | 'patch_limit')[];
}

const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9_.-]+$/;
function repository(value: string): boolean {
  const name = value.split('/')[1];
  return REPOSITORY.test(value) && name !== '.' && name !== '..';
}
const coordinate = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && !/[\u0000-\u001f\u007f]/.test(value);

/** Producers frequently omit a worktree coordinate: `null`, `undefined` and `''` all mean absent. */
export function normalizePullRequestWorktreeId(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'string' ? value.trim() : '';
}

export function parsePullRequestFullRef(ref: unknown): { repoFullName: string; prNumber: number } | null {
  if (typeof ref !== 'string') return null;
  const match = /^([^#]+)#([1-9]\d*)$/.exec(ref);
  if (!match || !repository(match[1] ?? '')) return null;
  const prNumber = Number(match[2]);
  if (!Number.isSafeInteger(prNumber)) return null;
  return { repoFullName: (match[1] ?? '').toLowerCase(), prNumber };
}

export function parsePullRequestChangesTarget(value: unknown): PullRequestChangesTarget | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const target = value as Record<string, unknown>;
  if (Object.keys(target).length !== 6 || target.kind !== 'github-pr' || target.v !== 1) return null;
  if (
    typeof target.repoFullName !== 'string' ||
    !repository(target.repoFullName) ||
    target.repoFullName !== target.repoFullName.toLowerCase()
  )
    return null;
  if (typeof target.prNumber !== 'number' || !Number.isSafeInteger(target.prNumber) || target.prNumber < 1) return null;
  // The empty string is the explicit "no local worktree" coordinate used by remote PR reads.
  const worktreeId = target.worktreeId === '' ? '' : coordinate(target.worktreeId) ? target.worktreeId : null;
  if (worktreeId === null) return null;
  const threadId = target.threadId === '' ? null : target.threadId;
  if (threadId !== null && (!coordinate(threadId) || threadId.length > 256)) return null;
  return {
    kind: 'github-pr',
    v: 1,
    repoFullName: target.repoFullName,
    prNumber: target.prNumber,
    worktreeId,
    threadId,
  };
}

export function encodePullRequestChangesTarget(target: PullRequestChangesTarget): string {
  if (!parsePullRequestChangesTarget(target)) throw new TypeError('Invalid PR Changes target');
  return encodeURIComponent(
    JSON.stringify([target.kind, target.v, target.repoFullName, target.prNumber, target.worktreeId, target.threadId]),
  );
}

export function decodePullRequestChangesTarget(key: string): PullRequestChangesTarget | null {
  try {
    const tuple: unknown = JSON.parse(decodeURIComponent(key));
    if (!Array.isArray(tuple) || tuple.length !== 6) return null;
    // Producers are allowed to omit optional coordinates (`null`/empty). Normalize them
    // to the documented canonical slots before validation so a remote PR is not
    // misreported as a malformed target.
    const normalized = [
      tuple[0],
      tuple[1],
      tuple[2],
      tuple[3],
      normalizePullRequestWorktreeId(tuple[4]),
      tuple[5] === undefined || tuple[5] === '' ? null : tuple[5],
    ];
    const target = parsePullRequestChangesTarget({
      kind: normalized[0],
      v: normalized[1],
      repoFullName: normalized[2],
      prNumber: normalized[3],
      worktreeId: normalized[4],
      threadId: normalized[5],
    });
    if (!target) return null;
    // Preserve the codec's canonical-identity guarantee across equivalent null/empty slots.
    return encodePullRequestChangesTarget(target) === encodeURIComponent(JSON.stringify(normalized)) ? target : null;
  } catch {
    return null;
  }
}

/** Content identity plus its existing root-admission coordinate; host thread is not identity. */
export function pullRequestChangesObjectId(target: PullRequestChangesTarget): string {
  return `surface:changes:pr:${encodeURIComponent(JSON.stringify([prSubjectKey(target.repoFullName, target.prNumber), target.worktreeId]))}`;
}
