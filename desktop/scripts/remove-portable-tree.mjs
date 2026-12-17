#!/usr/bin/env node
import { lstatSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE =
  'usage: remove-portable-tree.mjs --root <verified-root> --target <generated-child> --kind <staging|worktree>';
const STAGING_NAME = /^ClowderAI-\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const WORKTREE_NAME = /^clowder-release-\d{14}-[0-9a-f]{8}$/u;
const KINDS = new Set(['staging', 'worktree']);

function fail(message) {
  throw new Error(message);
}

function normalizeForCompare(target) {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(left, right) {
  return normalizeForCompare(left) === normalizeForCompare(right);
}

function inspectGeneratedPath(target, label) {
  const absolute = path.resolve(target);
  const parsed = path.parse(absolute);
  if (absolute === parsed.root) fail(`${label} cannot be a filesystem root: ${absolute}`);
  let stat;
  try {
    stat = lstatSync(absolute);
  } catch (error) {
    if (error && error.code === 'ENOENT') fail(`${label} does not exist: ${absolute}`);
    throw new Error(`cannot inspect ${label}: ${absolute} (${error?.message ?? String(error)})`, { cause: error });
  }
  const parent = path.dirname(absolute);
  let parentReal;
  try {
    parentReal = realpathSync.native(parent);
  } catch (error) {
    throw new Error(`cannot resolve parent of ${label} with realpath: ${parent} (${error?.message ?? String(error)})`, {
      cause: error,
    });
  }
  let real;
  try {
    real = realpathSync.native(absolute);
  } catch (error) {
    throw new Error(`cannot resolve ${label} with realpath: ${absolute} (${error?.message ?? String(error)})`, {
      cause: error,
    });
  }
  const expected = path.join(parentReal, path.basename(absolute));
  if (stat.isSymbolicLink() || !samePath(real, expected)) {
    fail(`refusing symbolic link or junction for ${label}: ${absolute}`);
  }
  return { absolute, real, stat };
}

export function removePortableTree({ root, target, kind }) {
  if (typeof root !== 'string' || root.trim() === '') fail('root must be a non-empty literal path');
  if (typeof target !== 'string' || target.trim() === '') fail('target must be a non-empty literal path');
  if (typeof kind !== 'string' || !KINDS.has(kind)) fail(`unsupported generated tree kind: ${kind ?? '(missing)'}`);

  const rootAbsolute = path.resolve(root);
  const targetAbsolute = path.resolve(target);
  if (!samePath(path.dirname(targetAbsolute), rootAbsolute)) {
    fail(`target must be a direct child of the verified root: ${targetAbsolute} (root: ${rootAbsolute})`);
  }
  const name = path.basename(targetAbsolute);
  const expectedName = kind === 'staging' ? STAGING_NAME : WORKTREE_NAME;
  if (!expectedName.test(name)) {
    fail(`target name is not a valid generated ${kind} directory name: ${name}`);
  }

  const rootInfo = inspectGeneratedPath(rootAbsolute, 'root');
  if (!rootInfo.stat.isDirectory()) fail(`root must be a real directory: ${rootAbsolute}`);
  const targetInfo = inspectGeneratedPath(targetAbsolute, 'target');
  if (!targetInfo.stat.isDirectory()) fail(`target must be a real directory: ${targetAbsolute}`);
  if (!samePath(targetInfo.real, path.join(rootInfo.real, name))) {
    fail(`target real path is outside the verified root: ${targetInfo.real}`);
  }

  try {
    rmSync(targetAbsolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    throw new Error(`failed to remove tree: ${targetAbsolute} (${error?.message ?? String(error)})`, { cause: error });
  }
  let remaining = false;
  try {
    lstatSync(targetAbsolute);
    remaining = true;
  } catch (error) {
    if (!(error && error.code === 'ENOENT')) {
      throw new Error(`cannot verify removal of tree: ${targetAbsolute} (${error?.message ?? String(error)})`, {
        cause: error,
      });
    }
  }
  if (remaining) throw new Error(`tree still exists after removal: ${targetAbsolute}`);
  return { root: rootAbsolute, target: targetAbsolute, kind, removed: true };
}

function parseCliArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') {
      console.log(USAGE);
      process.exit(0);
    }
    if (argument === '--root' || argument === '--target' || argument === '--kind') {
      const value = argv[++index];
      if (value === undefined) fail(`${argument} requires a value`);
      options[argument.slice(2)] = value;
      continue;
    }
    fail(`unknown argument: ${argument}\n${USAGE}`);
  }
  if (options.root === undefined || options.target === undefined || options.kind === undefined) {
    fail(USAGE);
  }
  return options;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    removePortableTree(parseCliArgs(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
