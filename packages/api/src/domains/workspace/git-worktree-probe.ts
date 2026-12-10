import { execFile } from 'node:child_process';
import { lstat, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';

const execFileAsync = promisify(execFile);
const WORKTREE_GIT_WORKER_TIMEOUT_MS = 10_000;

type GitResult = { ok: true; stdout: string } | { ok: false; err: unknown };

async function execGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv, timeout?: number): Promise<GitResult> {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd, env, timeout });
    return { ok: true, stdout };
  } catch (err) {
    return { ok: false, err };
  }
}

type WorktreeGitInput = { cwd: string; args: string[]; env: NodeJS.ProcessEnv };
type WorktreeGitResult = { ok: true; stdout: string } | { ok: false; err: unknown; details: object };

export async function execWorktreeGitInWorker({ cwd, args, env }: WorktreeGitInput): Promise<WorktreeGitResult> {
  // Give execFile time to stop Git and collect its result before the worker deadline.
  const result = await execGit(cwd, args, env, 8_000);
  // Error cloning omits the exit code and stderr needed to classify the repository.
  return result.ok ? result : { ...result, details: result.err instanceof Error ? { ...result.err } : {} };
}

export function execWorktreeGitOffLoop(input: WorktreeGitInput): Promise<GitResult> {
  type Reply = { ok: true; value: WorktreeGitResult } | { ok: false; error: { name: string; message: string } };
  return new Promise((resolve) => {
    const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
    let worker: Worker;
    try {
      worker = new Worker(new URL(`../../utils/module-worker.${extension}`, import.meta.url), {
        workerData: { moduleUrl: import.meta.url, exportName: 'execWorktreeGitInWorker', input },
        execArgv: [],
      });
    } catch (err) {
      resolve({ ok: false, err });
      return;
    }

    const timer = setTimeout(() => {
      finish({ ok: false, err: new Error(`Worktree Git worker timed out after ${WORKTREE_GIT_WORKER_TIMEOUT_MS} ms`) });
      void worker.terminate().catch(() => {});
    }, WORKTREE_GIT_WORKER_TIMEOUT_MS);
    function finish(result: GitResult) {
      clearTimeout(timer);
      resolve(result);
    }

    worker.once('message', (reply: Reply) => {
      if (!reply.ok) {
        finish({ ok: false, err: Object.assign(new Error(reply.error.message), { name: reply.error.name }) });
        return;
      }
      const result = reply.value;
      if (!result.ok && result.err instanceof Error) Object.assign(result.err, result.details);
      finish(result);
    });
    worker.once('error', (err) => finish({ ok: false, err }));
    worker.once('exit', (code) =>
      finish({ ok: false, err: new Error(`Worktree Git worker exited before returning a result (${code})`) }),
    );
  });
}

function isGitExecutableUnavailableError(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
  return code === 'ENOENT';
}

function isGitExit128(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
  return code === '128';
}

type MarkerMode = 'discovery' | 'strict';

function isMissingPath(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : null;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function hasGitMarkerInParents(cwd: string, mode: MarkerMode = 'discovery'): Promise<boolean> {
  const inspect = mode === 'strict' ? lstat : stat;
  let current = resolve(cwd);
  while (true) {
    if (
      await inspect(join(current, '.git')).then(
        () => true,
        (err: unknown) => mode === 'strict' && !isMissingPath(err),
      )
    )
      return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

async function hasBareGitRepositoryMarkers(
  cwd: string,
  mode: MarkerMode = 'discovery',
  runGit = execGit,
): Promise<boolean> {
  const root = resolve(cwd);
  const inspect = mode === 'strict' ? lstat : stat;
  let inaccessible = false;
  const readMarker = (name: string) =>
    inspect(join(root, name)).catch((err: unknown) => {
      if (mode === 'strict' && !isMissingPath(err)) inaccessible = true;
      return null;
    });
  const stats = await Promise.all(['HEAD', 'objects', 'refs'].map(readMarker));
  if (inaccessible) return true;
  const [head, objects, refs] = stats;
  if (head?.isFile() && objects?.isDirectory() && refs?.isDirectory()) return true;
  if (mode !== 'strict' || !stats.some(Boolean)) return false;

  // Canonical storage can survive removal of both HEAD and local config.
  // Generic objects/refs directories alone are not repository evidence.
  if (objects?.isDirectory() && refs?.isDirectory()) {
    const storage = await Promise.all(['objects/info', 'objects/pack', 'refs/heads', 'refs/tags'].map(readMarker));
    if (inaccessible || storage.every((entry) => entry?.isDirectory())) return true;
  }

  // A partial bare layout is recognizable from its repository-local config.
  // Ask Git to parse it; ordinary HEAD/objects names alone prove nothing.
  const config = await runGit(
    root,
    ['config', '--includes', '--file', join(root, 'config'), '--type=bool', '--get', 'core.bare'],
    {
      ...process.env,
      LC_ALL: 'C',
    },
  );
  return config.ok && config.stdout.trim() === 'true';
}

export type GitRepositoryProbe = 'git' | 'not-git' | 'unavailable';

function isConfirmedNonRepositoryError(err: unknown): boolean {
  const stderr = typeof err === 'object' && err !== null && 'stderr' in err ? err.stderr : null;
  return (
    isGitExit128(err) &&
    typeof stderr === 'string' &&
    (/(?:^|\n)fatal: not a git repository \(or any (?:of the parent directories|parent up to mount point [^\r\n]+)\)(?:: \.git)?(?:\r?\n|$)/.test(
      stderr,
    ) ||
      /(?:^|\n)致命错误：不是 git 仓库（或者任何父目录）：\.git(?:\r?\n|$)/.test(stderr))
  );
}

/**
 * A valid repository context includes bare repositories, whose log still works.
 * Exit 128 also covers config/permission failures. Only Git's confirmed
 * non-repository diagnostic can establish the normal empty state; filesystem
 * markers merely prevent damaged repositories from being called non-Git.
 */
export async function probeGitRepository(cwd: string): Promise<GitRepositoryProbe> {
  const result = await execGit(cwd, ['rev-parse', '--git-dir'], { ...process.env, LC_ALL: 'C' });
  if (result.ok) return result.stdout.trim() ? 'git' : 'unavailable';
  if (
    isConfirmedNonRepositoryError(result.err) &&
    !(await hasGitMarkerInParents(cwd, 'strict')) &&
    !(await hasBareGitRepositoryMarkers(cwd, 'strict'))
  )
    return 'not-git';
  return 'unavailable';
}

export type GitWorkTreeProbe = 'git' | 'bare' | 'not-git' | 'unavailable';

/**
 * Classify the registered root for user-visible Git reads: a normal worktree,
 * a readable bare repository (log works, worktree-only reads need a tree), a
 * confirmed non-Git directory, or a failed probe.
 */
export async function probeGitWorkTree(cwd: string): Promise<GitWorkTreeProbe> {
  const repository = await probeGitRepository(cwd);
  if (repository !== 'git') return repository;
  const inside = await execGit(cwd, ['rev-parse', '--is-inside-work-tree'], { ...process.env, LC_ALL: 'C' });
  if (!inside.ok) return 'unavailable';
  return inside.stdout.trim() === 'true' ? 'git' : 'bare';
}

export async function isGitWorkTree(cwd: string): Promise<boolean> {
  const probe = await probeGitRepository(cwd);
  if (probe === 'unavailable') throw new Error('Git repository probe failed');
  if (probe === 'not-git') return false;
  const inside = await execGit(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok) throw inside.err;
  return inside.stdout.trim() === 'true';
}

const WORKTREE_CACHE_TTL_MS = 4_000;
const WORKTREE_CACHE_MAX_ROOTS = 128;
type WorktreeListing = { kind: 'listed'; stdout: string } | { kind: 'not-git' | 'unavailable' };
const worktreeLists = new Map<string, { expiresAt: number; value: Promise<WorktreeListing> }>();
let worktreeProbeCount = 0;

export function invalidateGitWorktreeCache(cwd?: string) {
  if (cwd === undefined) worktreeLists.clear();
  else worktreeLists.delete(resolve(cwd));
}

/** Process count sampled by slow-route diagnostics. */
export function gitWorktreeProbeCount() {
  return worktreeProbeCount;
}

async function loadGitWorktreeListing(cwd: string): Promise<WorktreeListing> {
  const env = { ...process.env, LC_ALL: 'C' };
  const runGit: typeof execGit = (root, args) => {
    worktreeProbeCount += 1;
    // Async execFile still creates the Windows process on the calling thread.
    return process.platform === 'win32' ? execWorktreeGitOffLoop({ cwd: root, args, env }) : execGit(root, args, env);
  };
  const result = await runGit(cwd, ['worktree', 'list', '--porcelain']);
  if (result.ok) return { kind: 'listed', stdout: result.stdout };
  if (isGitExecutableUnavailableError(result.err)) return { kind: 'unavailable' };
  if (!isGitExit128(result.err) || (await hasGitMarkerInParents(cwd, 'strict'))) throw result.err;

  const nonRepository = isConfirmedNonRepositoryError(result.err);
  const bare = await hasBareGitRepositoryMarkers(cwd, 'strict', runGit);
  if (nonRepository && !bare) return { kind: 'not-git' };
  if (!nonRepository && bare) {
    // An ambiguous list failure can hide the bare repository's own configuration diagnostic.
    const diagnostic = await runGit(cwd, ['rev-parse', '--is-bare-repository']);
    if (!diagnostic.ok && !isGitExecutableUnavailableError(diagnostic.err)) throw diagnostic.err;
  }
  throw result.err;
}

export async function readGitWorktreeListing(cwd: string): Promise<WorktreeListing> {
  const key = resolve(cwd);
  const cached = worktreeLists.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  if (!cached && worktreeLists.size >= WORKTREE_CACHE_MAX_ROOTS) {
    const oldest = worktreeLists.keys().next();
    if (!oldest.done) worktreeLists.delete(oldest.value);
  }
  const newEntry = {
    expiresAt: Infinity,
    value: loadGitWorktreeListing(key).then(
      (listing) => {
        newEntry.expiresAt = Date.now() + WORKTREE_CACHE_TTL_MS;
        return listing;
      },
      (error: unknown) => {
        if (worktreeLists.get(key) === newEntry) worktreeLists.delete(key);
        throw error;
      },
    ),
  };
  worktreeLists.set(key, newEntry);
  return newEntry.value;
}

export async function readGitWorktreeList(cwd: string): Promise<string | null> {
  const listing = await readGitWorktreeListing(cwd);
  return listing.kind === 'listed' ? listing.stdout : null;
}
