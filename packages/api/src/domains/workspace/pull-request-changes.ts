import type { PullRequestChangesData, PullRequestChangesTarget } from '@cat-cafe/shared';
import { buildGhCliEnv } from '../../infrastructure/github/gh-cli-env.js';
import { executeGitHubProcess } from '../../infrastructure/github/gh-process.js';
import { classifyGhValidationFailure } from '../../infrastructure/github/github-object-validator.js';
import { readPullRequestFiles } from './pull-request-changes-files.js';
import { type WorktreeEntry, getWorktreeRoot, listWorkspaceRootEntries, WorkspaceSecurityError } from './workspace-security.js';

// Transport and rendered patch budgets are different: JSON escaping can expand
// each character sixfold. Two further rendered budgets bound metadata and hunks
// omitted from the final 2 MiB view. Larger responses remain honestly unavailable.
const COMPARISON_ENVELOPE_LIMIT = 8 * 2 * 1024 * 1024;

export interface PullRequestChangesDependencies {
  resolveRoot?: typeof getWorktreeRoot;
  /** Registered roots used to resolve a PR whose producer omitted the worktree coordinate. */
  listWorktrees?: typeof listWorkspaceRootEntries;
  /** Default resolves a registered worktree by matching its git `origin` to the PR repository. */
  resolveWorktreeForRepository?: (repoFullName: string) => Promise<{ root: string; worktreeId: string } | null>;
  execute?: typeof executeGitHubProcess;
  /** Set only by the authenticated chat read adapter; it grants no local file access. */
  allowForeignRepository?: boolean;
}

export class PullRequestChangesReadError extends Error {
  constructor(
    readonly code: string,
    readonly statusCode: number,
  ) {
    super(code);
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid response');
  return value as Record<string, unknown>;
}
function sha(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{40}$/.test(value)) throw new Error('Invalid SHA');
  return value;
}

export function repositoryFromRemote(remote: string): string | null {
  const value = remote.trim();
  const match =
    /^(?:git@github\.com:|https:\/\/github\.com\/|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(
      value,
    );
  return match?.[1]?.toLowerCase() ?? null;
}

export async function readPullRequestChanges(
  target: PullRequestChangesTarget,
  dependencies: PullRequestChangesDependencies = {},
): Promise<
  PullRequestChangesData & {
    pullRequest: {
      state: 'OPEN' | 'CLOSED' | 'MERGED';
      isDraft: boolean;
      headSha: string;
      baseRef?: string;
      headRef?: string;
      additions?: number;
      deletions?: number;
      url?: string;
    };
  }
> {
  const execute = dependencies.execute ?? executeGitHubProcess;
  const deadline = Date.now() + 20_000;
  async function run(command: string, args: string[], maxBuffer: number): Promise<string> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new PullRequestChangesReadError('unavailable', 503);
    return (
      await execute(command, args, {
        timeout: Math.min(10_000, remaining),
        maxBuffer,
        windowsHide: true,
        ...(command === 'gh' ? { env: buildGhCliEnv() } : {}),
      })
    ).stdout;
  }
  const resolveRemoteWorktree = async (repoFullName: string) => {
    if (dependencies.resolveWorktreeForRepository)
      return dependencies.resolveWorktreeForRepository(repoFullName);
    const entries: WorktreeEntry[] = await (dependencies.listWorktrees ?? listWorkspaceRootEntries)();
    for (const entry of entries) {
      try {
        const remote = await run('git', ['-C', entry.root, 'remote', 'get-url', 'origin'], 4096);
        if (repositoryFromRemote(remote) === repoFullName) return { root: entry.root, worktreeId: entry.id };
      } catch {
        // A registered root without an origin is simply not a candidate.
      }
    }
    return null;
  };
  let root: string | null = null;
  let resolvedTarget = target;
  try {
    if (target.worktreeId !== '') {
      root = await (dependencies.resolveRoot ?? getWorktreeRoot)(target.worktreeId);
    } else {
      // Home/chat artifact producers can omit the worktree when the reviews projection is
      // not worktree-scoped. Resolve the repository's registered worktree instead of rejecting.
      const resolved = await resolveRemoteWorktree(target.repoFullName);
      if (resolved) {
        root = resolved.root;
        resolvedTarget = { ...target, worktreeId: resolved.worktreeId };
      } else if (!dependencies.allowForeignRepository) {
        throw new PullRequestChangesReadError('root_unavailable', 404);
      }
    }
  } catch (error) {
    if (error instanceof PullRequestChangesReadError) throw error;
    if (error instanceof WorkspaceSecurityError)
      throw new PullRequestChangesReadError('root_unavailable', error.code === 'NOT_FOUND' ? 404 : 403);
    throw new PullRequestChangesReadError('root_unavailable', 503);
  }
  target = resolvedTarget;
  try {
    if (!dependencies.allowForeignRepository) {
      const remote = await run('git', ['-C', root!, 'remote', 'get-url', 'origin'], 4096);
      if (repositoryFromRemote(remote) !== target.repoFullName)
        throw new PullRequestChangesReadError('repository_mismatch', 409);
    }
    const pull = object(
      JSON.parse(await run('gh', ['api', `repos/${target.repoFullName}/pulls/${target.prNumber}`], 256 * 1024)),
    );
    const rawBase =
      pull.base && typeof pull.base === 'object' && !Array.isArray(pull.base)
        ? (pull.base as Record<string, unknown>)
        : {};
    const rawBaseRepository =
      rawBase.repo && typeof rawBase.repo === 'object' && !Array.isArray(rawBase.repo)
        ? (rawBase.repo as Record<string, unknown>)
        : {};
    const baseRepository =
      typeof rawBaseRepository.full_name === 'string' ? rawBaseRepository.full_name : target.repoFullName;
    if (baseRepository.toLowerCase() !== target.repoFullName)
      throw new PullRequestChangesReadError('repository_mismatch', 409);
    if (
      pull.number !== target.prNumber ||
      typeof pull.changed_files !== 'number' ||
      !Number.isSafeInteger(pull.changed_files) ||
      pull.changed_files < 0
    )
      throw new Error('Invalid PR identity');
    // An omitted/blank declared base must not reject the target. Resolve the repository's
    // real default branch instead of assuming `main` (repos also use master/next/...).
    let baseSha = typeof rawBase.sha === 'string' && /^[a-f0-9]{40}$/.test(rawBase.sha) ? rawBase.sha : undefined;
    let baseRef = typeof rawBase.ref === 'string' && rawBase.ref.trim() ? rawBase.ref.trim() : undefined;
    if (!baseSha) {
      const repositoryInfo = object(
        JSON.parse(await run('gh', ['api', `repos/${target.repoFullName}`], 128 * 1024)),
      );
      const defaultBranch =
        typeof repositoryInfo.default_branch === 'string' ? repositoryInfo.default_branch.trim() : '';
      if (!defaultBranch) throw new Error('Repository default branch is unavailable');
      baseRef = defaultBranch;
      const defaultBranchInfo = object(
        JSON.parse(
          await run(
            'gh',
            ['api', `repos/${target.repoFullName}/branches/${encodeURIComponent(defaultBranch)}`],
            128 * 1024,
          ),
        ),
      );
      baseSha = sha(object(defaultBranchInfo.commit).sha);
    }
    const head = object(pull.head);
    const headSha = sha(head.sha);
    if ((pull.state !== 'open' && pull.state !== 'closed') || typeof pull.draft !== 'boolean')
      throw new Error('Invalid PR state');
    const comparison = object(
      JSON.parse(
        await run(
          'gh',
          ['api', `repos/${target.repoFullName}/compare/${baseSha}...${headSha}?per_page=100&page=1`],
          COMPARISON_ENVELOPE_LIMIT,
        ),
      ),
    );
    if (sha(object(comparison.base_commit).sha) !== baseSha) throw new Error('Invalid comparison base');
    const mergeBaseSha = sha(object(comparison.merge_base_commit).sha);
    return {
      target,
      comparison: { baseSha, headSha, mergeBaseSha },
      pullRequest: {
        state: pull.merged === true ? 'MERGED' : pull.state === 'open' ? 'OPEN' : 'CLOSED',
        isDraft: pull.draft,
        headSha,
        ...(baseRef ? { baseRef } : {}),
        ...(typeof head.ref === 'string' ? { headRef: head.ref } : {}),
        ...(typeof pull.additions === 'number' && Number.isSafeInteger(pull.additions) && pull.additions >= 0
          ? { additions: pull.additions }
          : {}),
        ...(typeof pull.deletions === 'number' && Number.isSafeInteger(pull.deletions) && pull.deletions >= 0
          ? { deletions: pull.deletions }
          : {}),
        url: `https://github.com/${target.repoFullName}/pull/${target.prNumber}`,
      },
      ...readPullRequestFiles(comparison.files, pull.changed_files),
    };
  } catch (error) {
    if (error instanceof PullRequestChangesReadError) throw error;
    const kind = classifyGhValidationFailure(error);
    const status = {
      authentication_required: 401,
      permission_denied: 403,
      rate_limited: 429,
      not_found: 404,
      unavailable: 503,
    };
    throw new PullRequestChangesReadError(kind, status[kind]);
  }
}
