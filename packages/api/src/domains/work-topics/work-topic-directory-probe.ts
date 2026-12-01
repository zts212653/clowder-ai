import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import type {
  WorkTopicDirectoryAvailability,
  WorkTopicDirectoryBinding,
  WorkTopicDirectoryProbe,
} from '@cat-cafe/shared';
import { classifyProjectSelection, resolvePersistentProjectPathDetailed } from '../../utils/persistent-project-path.js';
import { resolveWorktreeIdByPath } from '../workspace/workspace-security.js';

export type BindingPathFailure = 'invalid_sub_path' | 'missing' | 'not_directory' | 'io_error';

export type BindingPathResult = { ok: true; path: string } | { ok: false; reason: BindingPathFailure };

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

/**
 * Resolve the effective directory of a binding.
 *
 * The optional relative `subPath` is joined under `canonicalPath`, then both the
 * lexical result and the realpath must stay inside `canonicalPath`, so a symlink
 * cannot turn a stored sub-path into an escape hatch.
 */
export async function resolveBindingEffectivePath(binding: WorkTopicDirectoryBinding): Promise<BindingPathResult> {
  const subPath = binding.subPath?.trim();
  const root = resolve(binding.canonicalPath);
  const lexical = resolve(root, subPath && subPath.length > 0 ? subPath : '.');
  const lexicalRelative = relative(root, lexical);
  if (lexicalRelative.startsWith('..') || isAbsolute(lexicalRelative)) {
    return { ok: false, reason: 'invalid_sub_path' };
  }
  try {
    const [canonicalRoot, canonicalTarget] = await Promise.all([realpath(root), realpath(lexical)]);
    const resolvedRelative = relative(canonicalRoot, canonicalTarget);
    if (resolvedRelative.startsWith('..') || isAbsolute(resolvedRelative)) {
      return { ok: false, reason: 'invalid_sub_path' };
    }
    const info = await stat(canonicalTarget);
    if (!info.isDirectory()) return { ok: false, reason: 'not_directory' };
    return { ok: true, path: canonicalTarget };
  } catch (error) {
    return { ok: false, reason: ['ENOENT', 'ENOTDIR'].includes(errorCode(error) ?? '') ? 'missing' : 'io_error' };
  }
}

const START_REASON_BY_PERSISTENT: Readonly<Record<string, Exclude<WorkTopicDirectoryAvailability, 'ready'>>> = {
  not_found: 'missing',
  not_directory: 'not_directory',
  denied_root: 'denied_root',
  io_error: 'io_error',
  runtime_read_only: 'runtime_read_only',
  runtime_root_invalid: 'runtime_read_only',
  runtime_workspace_missing: 'runtime_read_only',
  runtime_target_unmappable: 'runtime_read_only',
  configuration_unknown: 'denied_root',
};

export type StartThreadCheck =
  | { ok: true; path: string }
  | { ok: false; reason: Exclude<WorkTopicDirectoryAvailability, 'ready'> };

/** Execution admission is the Host's existing persistent-project-path gate, reused verbatim. */
export async function checkStartThread(path: string): Promise<StartThreadCheck> {
  const validated = await resolvePersistentProjectPathDetailed(path);
  if (!validated.ok) {
    return { ok: false, reason: START_REASON_BY_PERSISTENT[validated.reason] ?? 'io_error' };
  }
  // A topic binding is explicit. The ordinary project redirect would launch in a different directory.
  if (validated.remappedFrom) return { ok: false, reason: 'runtime_read_only' };
  const restriction = await classifyProjectSelection(validated.path);
  if (restriction) return { ok: false, reason: START_REASON_BY_PERSISTENT[restriction] ?? 'denied_root' };
  return { ok: true, path: validated.path };
}

export interface WorkTopicProbeDeps {
  readonly checkStartThread?: (path: string) => Promise<StartThreadCheck>;
  readonly resolveBrowseWorktree?: (path: string) => Promise<string | undefined>;
}

async function defaultBrowseWorktree(path: string): Promise<string | undefined> {
  try {
    return await resolveWorktreeIdByPath(path);
  } catch {
    /* Browsing is a separate gate: an unregistered path is browse-unavailable, not an error. */
    return undefined;
  }
}

/**
 * Dual-state probe: `canStartThread` (execution admission) and `canBrowseFiles`
 * (F063 workspace browsing) are independent gates and never inferred from each other.
 * Probing is read-only — it never registers a linked root.
 */
export async function probeDirectoryBinding(input: {
  binding: WorkTopicDirectoryBinding;
  isDefaultForNewThreads: boolean;
  deps?: WorkTopicProbeDeps;
}): Promise<WorkTopicDirectoryProbe> {
  const checkStart = input.deps?.checkStartThread ?? checkStartThread;
  const resolveBrowse = input.deps?.resolveBrowseWorktree ?? defaultBrowseWorktree;
  // Both gates use the binding's EFFECTIVE directory (root + validated subPath):
  // admitting the root while executing in a sub-directory is a lie on both sides.
  const effective = await resolveBindingEffectivePath(input.binding);
  const start: StartThreadCheck = effective.ok
    ? await checkStart(effective.path)
    : { ok: false, reason: effective.reason };
  const pathMissing = !start.ok && start.reason === 'missing';
  const browseWorktreeId = effective.ok && !pathMissing ? await resolveBrowse(effective.path) : undefined;
  return {
    binding: input.binding,
    isDefaultForNewThreads: input.isDefaultForNewThreads,
    canStartThread: start.ok,
    ...(start.ok ? {} : { startThreadReason: start.reason }),
    canBrowseFiles: browseWorktreeId !== undefined,
    ...(browseWorktreeId ? { browseWorktreeId } : {}),
  };
}
