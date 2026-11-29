import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { alphaLaunchCoordinates, parseAlphaLaunchChild, parseAlphaLaunchOptions } from './alpha-launch-contract.mjs';
import { unfoldedJoin } from './shell-directory.mjs';

/**
 * Read historical argv as configuration only. Never execute it, resolve PATH,
 * authenticate its executable, or use this reader to admit a new child/Redis command.
 */
function recordedProgramIndex(child) {
  let index = 0;
  if (child[0] === 'env' || child[0] === '/usr/bin/env') {
    index++;
    while (/^[A-Za-z_]\w*=/.test(child[index] ?? '')) index++;
  }
  return index;
}

function recordedDirectOptions(child, mainRoot) {
  const index = recordedProgramIndex(child);
  const script = child[index];
  if (isRecordedAlphaScript(script, mainRoot)) {
    if (child[index + 1] !== 'start') throw new Error('recorded Alpha lifecycle is not a start configuration');
    const options = parseAlphaLaunchOptions(child.slice(index + 2));
    if (!options['--instance']) throw new Error('recorded direct Alpha requires its explicit isolated tuple');
    return options;
  }
  return null;
}

export function recordedAlphaConfiguration(child, mainRoot) {
  const options = recordedDirectOptions(child, mainRoot);
  if (options) return { coordinates: alphaLaunchCoordinates(mainRoot, options), options, recordedDirect: true };
  return { ...parseAlphaLaunchChild(child, mainRoot), recordedDirect: false };
}

const HISTORICAL_VALUES = new Set(['--env-file', '--dir', '--branch', '--remote', '--instance', '--ports']);
const HISTORICAL_FLAGS = new Set([
  '--force',
  '--no-install',
  '--no-sync',
  '--no-quick',
  '--foreground',
  '--allow-empty-redis',
]);

function recordedPhysicalPath(value) {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0'))
    throw new Error('Historical checkout directory is unproven');
  let ancestor = value;
  const missing = [];
  while (true) {
    try {
      return resolve(realpathSync.native(ancestor), ...missing);
    } catch (error) {
      // Released leaves still inherit the physical identity of their existing parent.
      // An existing dangling symlink is unknown, not a missing checkout component.
      if (error.code !== 'ENOENT' || lstatSync(ancestor, { throwIfNoEntry: false })) throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) throw error;
      missing.unshift(basename(ancestor));
      ancestor = parent;
    }
  }
}

function isRecordedAlphaScript(program, cwd) {
  if (typeof program !== 'string' || !program.includes('/') || basename(program) !== 'alpha-worktree.sh') return false;
  const candidate = isAbsolute(program) ? program : `${cwd}/${program}`;
  return recordedPhysicalPath(candidate) === join(recordedPhysicalPath(cwd), 'scripts/alpha-worktree.sh');
}

function historicalValue(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.startsWith('--'))
    throw new Error('Historical Alpha option has an unproven value');
  return value;
}

function historicalAlphaOptions(args) {
  const values = new Map();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--') break; // Remaining start-dev arguments do not select the Alpha checkout.
    if (HISTORICAL_VALUES.has(flag)) {
      const value = historicalValue(args[++index]);
      values.set(flag, [...(values.get(flag) ?? []), value]);
    } else if (!HISTORICAL_FLAGS.has(flag)) {
      throw new Error('Unknown historical Alpha option');
    }
  }
  return values;
}

function historicalAlphaResources(args, environment) {
  const values = historicalAlphaOptions(args);
  const bounded = parseAlphaLaunchOptions(
    ['--instance', '--ports'].flatMap((flag) => (values.get(flag) ?? []).flatMap((value) => [flag, value])),
  );
  const instance = bounded['--instance'];
  if (instance && (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(instance) || instance.length > 48))
    throw new Error('Unproven historical Alpha instance');
  const directories = (values.get('--dir') ?? []).map((value) => ({ value, option: true }));
  for (const assignment of environment) {
    const equals = assignment.indexOf('=');
    if (['CAT_CAFE_ALPHA_DIR', 'CAT_CAFE_MAIN_TEST_DIR'].includes(assignment.slice(0, equals)))
      directories.push({ value: historicalValue(assignment.slice(equals + 1)), option: false });
  }
  return { directories, instance };
}

function recordedResourcePaths({ value, option }, bases) {
  const paths = [];
  for (const base of bases) {
    // abs_path resolves the dirname through cd/pwd -P before appending the basename.
    // Collapse only that parent for logical cd; the other reading follows its links.
    const operand = option ? dirname(value) : value;
    for (const path of [unfoldedJoin(base, operand), resolve(base, operand)]) {
      const parent = recordedPhysicalPath(path);
      paths.push(option ? recordedPhysicalPath(unfoldedJoin(parent, basename(value))) : parent);
    }
  }
  return paths;
}

function historicalAlphaEntry(child, cwd) {
  const index = recordedProgramIndex(child);
  const program = child[index];
  const boundDirect = isRecordedAlphaScript(program, cwd);
  // Observation must not lose resources when a recorded entry link disappears.
  // This path shape selects possible resources; only boundDirect admits configuration.
  const direct =
    boundDirect ||
    (typeof program === 'string' &&
      basename(program) === 'alpha-worktree.sh' &&
      basename(dirname(program)) === 'scripts');
  const pnpm = program === 'pnpm' && child[index + 1] === 'alpha:start';
  if (!direct && !pnpm) return null;
  if (direct && child[index + 1] !== 'start') throw new Error('Historical Alpha lifecycle is not start');
  let args = child.slice(index + 2);
  if (pnpm && args[0] === '--') args = args.slice(1);
  return {
    args,
    environment: child.slice(1, index),
    logicalProject: direct ? dirname(dirname(resolve(cwd, program))) : resolve(cwd),
    boundDirect,
    pnpm,
  };
}

/** Observe historical resources, never admit a launch or read/source its env file. */
export function recordedAlphaCheckoutRoots(child, cwd, currentMainRoot) {
  const mainRoot = recordedPhysicalPath(cwd);
  if (!Array.isArray(child)) return [mainRoot];
  const entry = historicalAlphaEntry(child, cwd);
  if (!entry) return [mainRoot];
  const { directories, instance } = historicalAlphaResources(entry.args, entry.environment);
  // Pre-#5282 launchers could use explicit directories; later managed launchers reset
  // to the default. Retain both possibilities without inferring the record's version.
  const sameMain = currentMainRoot !== undefined && recordedPhysicalPath(currentMainRoot) === mainRoot;
  const { logicalProject } = entry;
  const releasedEntry =
    basename(logicalProject) === 'cat-cafe' && !lstatSync(logicalProject, { throwIfNoEntry: false });
  const sharedMain =
    basename(mainRoot) === 'cat-cafe' && sameMain && (entry.pnpm || entry.boundDirect || releasedEntry);
  const roots = new Set(sharedMain ? [] : [mainRoot]);
  const name = `cat-cafe-alpha${instance ? `-${instance}` : ''}`;
  // The launcher uses logical pwd from its script path; metadata identity is physical.
  // Keep both resource candidates instead of normalizing away the logical sibling.
  roots.add(join(dirname(mainRoot), name));
  roots.add(join(dirname(recordedPhysicalPath(logicalProject)), name));
  roots.add(join(dirname(logicalProject), name));
  const bases = new Set([mainRoot, resolve(cwd), logicalProject, recordedPhysicalPath(logicalProject)]);
  for (const path of directories.flatMap((directory) => recordedResourcePaths(directory, bases))) roots.add(path);
  return [...new Set([...roots].map(recordedPhysicalPath))];
}
