/**
 * Workspace Git Routes — F082 Git Health Panel
 *
 * GET  /api/workspace/git-log     — commit history
 * GET  /api/workspace/git-status  — working tree status (staged/unstaged/untracked)
 * GET  /api/workspace/git-show    — single commit changed-file summary
 * GET  /api/workspace/git-health  — stale branches, orphan worktrees, runtime drift
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { FastifyPluginAsync } from 'fastify';
import {
  compareGitStatusEntries,
  type GitStatusEntry,
  GitStatusReadError,
  readGitStatus,
} from '../domains/workspace/git-status.js';
import { probeGitWorkTree } from '../domains/workspace/git-worktree-probe.js';
import { getWorktreeRoot, WorkspaceSecurityError } from '../domains/workspace/workspace-security.js';
import { addLocalOwnerGate } from './local-owner-gate.js';

const execFileAsync = promisify(execFile);

export { isGitWorkTree, probeGitRepository, probeGitWorkTree } from '../domains/workspace/git-worktree-probe.js';

// ── Parsers (exported for unit testing) ─────────────────────────────

export interface GitCommit {
  hash: string;
  short: string;
  author: string;
  date: string;
  subject: string;
}

export function parseGitLog(stdout: string): GitCommit[] {
  if (!stdout.trim()) return [];
  return stdout
    .trim()
    .split('\n')
    .map((line) => {
      const [hash = '', author = '', date = '', ...subjectParts] = line.split('\0');
      return { hash, short: hash.slice(0, 8), author, date, subject: subjectParts.join('\0') };
    });
}

export interface GitStatusResult {
  staged: Array<{ status: string; path: string }>;
  unstaged: Array<{ status: string; path: string }>;
  untracked: Array<{ status: string; path: string }>;
}

export function appendGitStatus(result: GitStatusResult, entry: GitStatusEntry): void {
  const [x = ' ', y = ' '] = entry.status;
  const path = entry.path;
  if (x === '?' && y === '?') {
    result.untracked.push({ status: '??', path });
    return;
  }
  if (x !== ' ' && x !== '?') result.staged.push({ status: x, path });
  if (y !== ' ' && y !== '?') result.unstaged.push({ status: y, path });
}

export function parseGitShow(statOutput: string): Array<{ path: string; summary: string }> {
  return statOutput
    .trim()
    .split('\n')
    .filter((l) => l.includes('|'))
    .map((l) => {
      const [pathPart, ...rest] = l.split('|');
      return { path: (pathPart ?? '').trim(), summary: rest.join('|').trim() };
    });
}

// ── Phase 2: Health Dashboard Parsers ────────────────────────────────

export interface StaleBranch {
  name: string;
  lastCommitDate: string;
  author: string;
  mergedInto: string;
}

const PROTECTED_BRANCHES = new Set(['main', 'master', 'next', 'develop']);

// ref-filter (git branch --format) uses %00 for NUL — git-log's %x00 is not
// ref-filter syntax and comes back as literal text, fusing name/date/author
// into one bogus branch name (even main landed in the stale list).
export const STALE_BRANCH_FORMAT = '%(refname:short)%00%(committerdate:iso-strict)%00%(authorname)';

export function parseStaleBranches(stdout: string, mergedInto = 'main'): StaleBranch[] {
  if (!stdout.trim()) return [];
  return stdout
    .trim()
    .split('\n')
    .map((line) => {
      const clean = line.replace(/^\*\s*/, '').trim();
      const [name = '', lastCommitDate = '', author = ''] = clean.split('\x00');
      return { name: name.trim(), lastCommitDate, author, mergedInto };
    })
    .filter((b) => b.name && b.name !== mergedInto && !PROTECTED_BRANCHES.has(b.name));
}

/** Read local refs only; never fetch or use the selected topic HEAD as a default. */
async function healthBase(root: string): Promise<string | null> {
  const { stdout } = await execFileAsync(
    'git',
    ['for-each-ref', '--format=%(refname)%00%(symref)', 'refs/heads/', 'refs/remotes/'],
    { cwd: root, timeout: 5000 },
  );
  const refs = new Map(
    stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [ref, target] = line.split('\0');
        return [ref, target] as [string, string];
      }),
  );
  const defaults = [...refs].filter(
    ([ref, target]) => ref.startsWith('refs/remotes/') && ref.endsWith('/HEAD') && refs.has(target),
  );
  const remoteDefault =
    defaults.find(([ref]) => ref === 'refs/remotes/origin/HEAD')?.[1] ??
    (defaults.length === 1 ? defaults[0][1] : null);
  if (remoteDefault && refs.has(remoteDefault)) return remoteDefault;
  for (const name of ['main', 'master', 'next', 'develop']) {
    const ref = `refs/heads/${name}`;
    if (refs.has(ref)) return ref;
  }
  return null;
}

export interface WorktreeHealthEntry {
  path: string;
  branch: string;
  head: string;
  isOrphan: boolean;
}

function applyWorktreeLine(line: string, current: Partial<WorktreeHealthEntry>): void {
  if (line.startsWith('worktree ')) current.path = line.slice(9);
  else if (line.startsWith('HEAD ')) current.head = line.slice(5, 13);
  else if (line.startsWith('branch ')) current.branch = line.slice(7).replace('refs/heads/', '');
  else if (line === 'detached') current.branch = '(detached)';
}

export function parseWorktreeHealth(porcelainOutput: string, mergedBranches: Set<string>): WorktreeHealthEntry[] {
  const entries: WorktreeHealthEntry[] = [];
  let current: Partial<WorktreeHealthEntry> = {};
  for (const line of porcelainOutput.split('\n')) {
    if (line === '' && current.path) {
      entries.push({
        path: current.path,
        branch: current.branch ?? '(unknown)',
        head: current.head ?? '',
        isOrphan: current.branch ? mergedBranches.has(current.branch) : false,
      });
      current = {};
    } else {
      applyWorktreeLine(line, current);
    }
  }
  return entries;
}

export interface DriftCommit {
  short: string;
  subject: string;
}

export interface RuntimeDrift {
  available: boolean;
  aheadOfMain: number;
  behindMain: number;
  runtimeHead: string;
  mainHead: string;
  behindCommits: DriftCommit[];
}

export function parseDriftCommits(logOutput: string): DriftCommit[] {
  if (!logOutput.trim()) return [];
  return logOutput
    .trim()
    .split('\n')
    .map((line) => {
      const [short = '', ...rest] = line.split(' ');
      return { short, subject: rest.join(' ') };
    });
}

export function parseRuntimeDrift(
  revListOutput: string,
  mainHead: string,
  runtimeHead: string,
  behindCommits: DriftCommit[] = [],
): RuntimeDrift {
  const [left = '0', right = '0'] = revListOutput.trim().split('\t');
  return {
    available: true,
    behindMain: Number(left) || 0,
    aheadOfMain: Number(right) || 0,
    mainHead,
    runtimeHead,
    behindCommits,
  };
}

async function detectRuntimeDrift(repoRoot: string, mainBranch: string): Promise<RuntimeDrift | null> {
  const runtimePath = process.env.RUNTIME_REPO_PATH;
  if (!runtimePath) return null;
  try {
    // Use the same resolved base as health, never the selected worktree's HEAD.
    const { stdout: mainRef } = await execFileAsync('git', ['rev-parse', '--short', mainBranch], {
      cwd: repoRoot,
      timeout: 3000,
    });
    const { stdout: rtRef } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: runtimePath,
      timeout: 3000,
    });
    const { stdout: drift } = await execFileAsync(
      'git',
      ['rev-list', '--left-right', '--count', `${mainBranch}...${rtRef.trim()}`],
      { cwd: repoRoot, timeout: 5000 },
    );
    // Fetch commits that main has but runtime doesn't (behind commits)
    const { stdout: logOut } = await execFileAsync(
      'git',
      ['log', '--oneline', '-n', '20', `${rtRef.trim()}..${mainBranch}`],
      { cwd: repoRoot, timeout: 5000 },
    );
    const behindCommits = parseDriftCommits(logOut);
    return parseRuntimeDrift(drift, mainRef.trim(), rtRef.trim(), behindCommits);
  } catch {
    return { available: false, aheadOfMain: 0, behindMain: 0, runtimeHead: '', mainHead: '', behindCommits: [] };
  }
}

// ── Routes ──────────────────────────────────────────────────────────

function isGitCommandFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  const code = String((error as { code?: unknown }).code);
  return code === 'ENOENT' || code === '128';
}

async function resolveGitRoot(
  worktreeId: string,
  reply: { status: (code: number) => unknown },
): Promise<string | null> {
  try {
    return await getWorktreeRoot(worktreeId);
  } catch (error) {
    if (isGitCommandFailure(error)) {
      reply.status(503);
      return null;
    }
    throw error;
  }
}

export const workspaceGitRoutes: FastifyPluginAsync = async (app) => {
  addLocalOwnerGate(app);
  // GET /api/workspace/git-log
  app.get<{
    Querystring: { worktreeId?: string; limit?: string };
  }>('/api/workspace/git-log', async (request, reply) => {
    const { worktreeId, limit = '50' } = request.query;
    if (!worktreeId) {
      reply.status(400);
      return { error: 'worktreeId required' };
    }
    try {
      const root = await resolveGitRoot(worktreeId, reply);
      if (!root) return { error: 'Git is unavailable', code: 'git_unavailable' };
      const probe = await probeGitWorkTree(root);
      if (probe === 'unavailable') {
        reply.status(503);
        return { error: 'Git is unavailable', code: 'git_unavailable' };
      }
      if (probe === 'not-git') {
        return { worktreeId, isGitRepository: false, commits: [] };
      }
      const n = Math.min(Math.max(1, Number(limit) || 50), 200);
      const { stdout } = await execFileAsync(
        'git',
        ['log', '-n', String(n), '--pretty=format:%H%x00%an%x00%aI%x00%s'],
        {
          cwd: root,
          timeout: 5000,
        },
      );
      return { worktreeId, commits: parseGitLog(stdout) };
    } catch (e) {
      if (e instanceof WorkspaceSecurityError) {
        reply.status(e.code === 'NOT_FOUND' ? 404 : 403);
        return { error: e.message };
      }
      throw e;
    }
  });

  // GET /api/workspace/git-status
  app.get<{
    Querystring: { worktreeId?: string };
  }>('/api/workspace/git-status', async (request, reply) => {
    const { worktreeId } = request.query;
    if (!worktreeId) {
      reply.status(400);
      return { error: 'worktreeId required' };
    }
    try {
      const root = await resolveGitRoot(worktreeId, reply);
      if (!root) return { error: 'Git is unavailable', code: 'git_unavailable' };
      const probe = await probeGitWorkTree(root);
      if (probe === 'unavailable') {
        reply.status(503);
        return { error: 'Git is unavailable', code: 'git_unavailable' };
      }
      if (probe === 'bare') {
        reply.status(409);
        return { error: 'Git worktree required', code: 'git_worktree_required' };
      }
      if (probe === 'not-git') {
        return {
          worktreeId,
          isGitRepository: false,
          branch: '',
          staged: [],
          unstaged: [],
          untracked: [],
        };
      }
      const status: GitStatusResult = { staged: [], unstaged: [], untracked: [] };
      await readGitStatus(root, (entry) => appendGitStatus(status, entry));
      for (const entries of Object.values(status)) entries.sort(compareGitStatusEntries);
      const { stdout: branchOut } = await execFileAsync('git', ['branch', '--show-current'], {
        cwd: root,
        timeout: 3000,
      });
      return { worktreeId, branch: branchOut.trim(), ...status };
    } catch (e) {
      if (e instanceof GitStatusReadError) {
        request.log.warn({ worktreeId, gitStatus: e.diagnostics }, 'workspace Git status failed');
      }
      if (e instanceof WorkspaceSecurityError) {
        reply.status(e.code === 'NOT_FOUND' ? 404 : 403);
        return { error: e.message };
      }
      throw e;
    }
  });

  // GET /api/workspace/git-show
  app.get<{
    Querystring: { worktreeId?: string; hash?: string };
  }>('/api/workspace/git-show', async (request, reply) => {
    const { worktreeId, hash } = request.query;
    if (!worktreeId || !hash) {
      reply.status(400);
      return { error: 'worktreeId and hash required' };
    }
    if (!/^[0-9a-f]{7,40}$/i.test(hash)) {
      reply.status(400);
      return { error: 'invalid hash' };
    }
    try {
      const root = await resolveGitRoot(worktreeId, reply);
      if (!root) return { error: 'Git is unavailable', code: 'git_unavailable' };
      const { stdout } = await execFileAsync('git', ['show', '--stat', '--no-color', hash], {
        cwd: root,
        timeout: 5000,
      });
      const parts = stdout.split('\n\n');
      const statSection = parts.length > 1 ? parts.slice(1).join('\n\n') : '';
      return { worktreeId, hash, files: parseGitShow(statSection) };
    } catch (e) {
      if (e instanceof WorkspaceSecurityError) {
        reply.status(e.code === 'NOT_FOUND' ? 404 : 403);
        return { error: e.message };
      }
      throw e;
    }
  });

  // GET /api/workspace/git-health (Phase 2)
  app.get<{
    Querystring: { worktreeId?: string };
  }>('/api/workspace/git-health', async (request, reply) => {
    const { worktreeId } = request.query;
    if (!worktreeId) {
      reply.status(400);
      return { error: 'worktreeId required' };
    }
    try {
      const root = await resolveGitRoot(worktreeId, reply);
      if (!root) return { error: 'Git is unavailable', code: 'git_unavailable' };
      const probe = await probeGitWorkTree(root);
      if (probe === 'unavailable') {
        reply.status(503);
        return { error: 'Git is unavailable', code: 'git_unavailable' };
      }
      if (probe === 'bare') {
        reply.status(409);
        return { error: 'Git worktree required', code: 'git_worktree_required' };
      }
      if (probe === 'not-git') {
        return { isGitRepository: false, staleBranches: [], worktrees: [], runtimeDrift: null };
      }

      const base = await healthBase(root);
      if (!base) {
        reply.status(503);
        return { error: 'Repository default branch is unavailable', code: 'git_base_unavailable' };
      }
      const baseName = base.replace(/^refs\/(heads|remotes)\//, '');
      // 1. Branches merged into the repository's resolved default.
      const { stdout: mergedOut } = await execFileAsync(
        'git',
        ['branch', '--merged', base, `--format=${STALE_BRANCH_FORMAT}`],
        { cwd: root, timeout: 5000 },
      );
      const localBase = base.replace(/^refs\/(?:heads\/|remotes\/[^/]+\/)/, '');
      const staleBranches = parseStaleBranches(mergedOut, baseName).filter((branch) => branch.name !== localBase);

      // 2. Worktree health
      const mergedNames = new Set(staleBranches.map((b) => b.name));
      const { stdout: wtOut } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], {
        cwd: root,
        timeout: 5000,
      });
      const worktrees = parseWorktreeHealth(wtOut, mergedNames);

      // 3. Runtime drift (optional — needs RUNTIME_REPO_PATH env)
      const runtimeDrift = await detectRuntimeDrift(root, base);

      return { baseBranch: baseName, staleBranches, worktrees, runtimeDrift };
    } catch (e) {
      if (e instanceof WorkspaceSecurityError) {
        reply.status(e.code === 'NOT_FOUND' ? 404 : 403);
        return { error: e.message };
      }
      throw e;
    }
  });
};
