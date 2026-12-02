import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { findMonorepoRoot } from './monorepo-root.js';

/**
 * Work-topic private directory guard.
 *
 * `<effective workspace root>/topics/<topicId>/` is topic-private: it is reachable
 * only through the owner-scoped topic file API. The generic F063 workspace file
 * authorization is instance-wide (a shared root such as the workspace root may
 * cover this subtree), so it must explicitly refuse the topic subtree instead of
 * relying on the topic API being the only caller.
 *
 * One normalized root rule is shared by creation, browsing and authorization.
 * When `CAT_CAFE_WORKSPACE_ROOT` is unset the effective root is the same monorepo
 * root that `resolveDefaultThreadWorkspace()` falls back to, so the topic service
 * can never create a directory the guard does not protect.
 */

export function effectiveWorkspaceRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CAT_CAFE_WORKSPACE_ROOT?.trim();
  return resolve(configured || findMonorepoRoot(process.cwd()));
}

export function resolveTopicPrivateRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  return [join(effectiveWorkspaceRoot(env), 'topics')];
}

function comparable(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

/** `child` is the same as or below `parent` (case-insensitive on Windows). */
export function isWithinPath(parent: string, child: string): boolean {
  const rel = relative(comparable(parent), comparable(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Canonicalize the deepest existing ancestor, then re-append the missing tail. */
export async function canonicalizeExistingPrefix(target: string): Promise<string> {
  let current = resolve(target);
  const missing: string[] = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return missing.length > 0 ? join(real, ...missing.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(target);
      missing.push(basename(current));
      current = parent;
    }
  }
}

interface TopicPrivateRoots {
  readonly key: string;
  readonly lexical: string[];
  readonly canonical: string[];
}

let cachedRoots: TopicPrivateRoots | null = null;

async function topicPrivateRoots(env: NodeJS.ProcessEnv): Promise<TopicPrivateRoots> {
  const key = effectiveWorkspaceRoot(env);
  if (cachedRoots?.key === key) return cachedRoots;
  const lexical = resolveTopicPrivateRoots(env);
  const canonical = await Promise.all(lexical.map((root) => canonicalizeExistingPrefix(root)));
  cachedRoots = { key, lexical, canonical };
  return cachedRoots;
}

/**
 * Only a real topic directory is private.
 *
 * `topics/<topicId>/` uses the WorkTopic id space (`wtopic_...`); an ordinary
 * pre-existing directory such as `topics/legacy-project/` keeps its normal
 * workspace access. The pattern is the durable id shape, so the guard never
 * depends on a store read (and cannot be widened by a missing record).
 */
const TOPIC_DIR_SEGMENT = /^wtopic_[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

function insideTopicDir(root: string, candidate: string): boolean {
  if (!isWithinPath(root, candidate)) return false;
  const rel = relative(comparable(root), comparable(candidate));
  if (!rel) return false;
  const first = rel.split(sep)[0] ?? '';
  return TOPIC_DIR_SEGMENT.test(first);
}

/** Cheap, filesystem-free pre-check for one topic private directory. */
export function isTopicPrivatePathLexical(candidate: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveTopicPrivateRoots(env).some((root) => insideTopicDir(root, candidate));
}

/** Canonical check for callers that already resolved the real path. */
export async function isTopicPrivateCanonicalPath(
  canonicalCandidate: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const roots = await topicPrivateRoots(env);
  return roots.canonical.some((root) => insideTopicDir(root, canonicalCandidate));
}

/** Full check: lexical first, then canonical (catches a symlink into the subtree). */
export async function isTopicPrivatePath(candidate: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (isTopicPrivatePathLexical(candidate, env)) return true;
  return isTopicPrivateCanonicalPath(await canonicalizeExistingPrefix(candidate), env);
}

/**
 * Validate a directory that is about to be created for a topic.
 *
 * The lexical target must sit under the configured `topics/` root, and every
 * existing ancestor must still canonicalize inside the workspace root, so a
 * symlinked `topics` directory cannot redirect creation outside the workspace.
 */
export async function assertTopicDirectoryTarget(target: string, workspaceRoot: string): Promise<void> {
  const topicsRoot = resolve(workspaceRoot, 'topics');
  if (!isWithinPath(topicsRoot, target) || comparable(topicsRoot) === comparable(target)) {
    throw Object.assign(new Error('Topic directory must be a child of the topics root'), {
      code: 'TOPIC_DIR_UNSAFE',
    });
  }
  const canonicalWorkspace = await canonicalizeExistingPrefix(workspaceRoot);
  const canonicalParent = await canonicalizeExistingPrefix(dirname(target));
  if (!isWithinPath(canonicalWorkspace, canonicalParent)) {
    throw Object.assign(new Error('Topic directory escapes the canonical workspace root'), {
      code: 'TOPIC_DIR_UNSAFE',
    });
  }
  // The caller's workspace root is the authoritative creation boundary; the
  // effective-root rule above keeps that root identical to the one the generic
  // authorization guard protects.
}
