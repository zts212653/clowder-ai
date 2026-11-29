import { isAbsolute, join, resolve } from 'node:path';
import { assertContainedDatabasePath, assertContainedInputTree, assertContainedPath } from './contained-path.js';

/** A named path refusal is a conflict with this instance's boundary, not an owner authorization decision. */
export class NamedAlphaPathRefusal extends Error {
  readonly statusCode = 409;
  readonly code = 'NAMED_ALPHA_PATH_REFUSED';
}

export function namedAlphaPathRoots(coordinates: { alphaRoot: string; mainRoot: string }) {
  const dataDir = join(coordinates.alphaRoot, '.cat-cafe');
  return { dataDir, privateRoots: [dataDir], readRoots: [join(coordinates.mainRoot, 'docs'), dataDir] };
}

/** The mandatory bootstrap validates the entire frozen tuple before importing consumers. */
function roots(env: NodeJS.ProcessEnv) {
  if (env.CAT_CAFE_ALPHA_COORDINATES === undefined) return undefined;
  const value: unknown = JSON.parse(env.CAT_CAFE_ALPHA_COORDINATES);
  if (!value || typeof value !== 'object' || !('alphaRoot' in value) || !('mainRoot' in value)) {
    throw new NamedAlphaPathRefusal('Named Alpha path policy requires its validated coordinates');
  }
  const canonical = (path: unknown): path is string =>
    typeof path === 'string' && isAbsolute(path) && resolve(path) === path;
  if (!canonical(value.alphaRoot) || !canonical(value.mainRoot)) {
    throw new NamedAlphaPathRefusal('Named Alpha path policy requires canonical roots');
  }
  return namedAlphaPathRoots({ alphaRoot: value.alphaRoot, mainRoot: value.mainRoot });
}

function enforce(operation: () => void): void {
  try {
    operation();
  } catch (error) {
    throw new NamedAlphaPathRefusal(error instanceof Error ? error.message : 'Named Alpha path refused');
  }
}

export function assertNamedAlphaInput(path: string, env: NodeJS.ProcessEnv = process.env): void {
  const policy = roots(env);
  if (policy) enforce(() => assertContainedInputTree(path, policy.readRoots));
}

/** Personal inputs never borrow the canonical documentation read allowance. */
export function assertNamedAlphaPrivateInput(path: string, env: NodeJS.ProcessEnv = process.env): void {
  const policy = roots(env);
  if (policy) enforce(() => assertContainedInputTree(path, policy.privateRoots));
}

const PRIVATE_COLLECTIONS = new Set(['domain:personal-memory', 'domain:user-profile', 'world:diary', 'global:methods']);

export function assertNamedAlphaCollectionInput(collection: { id: string; root: string }): void {
  if (PRIVATE_COLLECTIONS.has(collection.id)) assertNamedAlphaPrivateInput(collection.root);
  else assertNamedAlphaInput(collection.root);
}

export function assertNamedAlphaWritablePath(path: string, env: NodeJS.ProcessEnv = process.env): void {
  const policy = roots(env);
  if (policy)
    enforce(() => {
      assertContainedPath(path, policy.privateRoots);
    });
}

export function assertNamedAlphaDatabase(path: string, env: NodeJS.ProcessEnv = process.env): void {
  const policy = roots(env);
  // An injected in-memory store has no filesystem output; the production tuple still pins persistent paths.
  if (policy && path !== ':memory:')
    enforce(() => {
      assertContainedDatabasePath(path, policy.privateRoots);
    });
}
