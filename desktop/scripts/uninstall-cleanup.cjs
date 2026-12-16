#!/usr/bin/env node
// Progress-reporting uninstall cleaner for the tar-extracted runtime payload.
// Inno's uninstaller runs this before its own [UninstallDelete] fallback so the
// progress form moves while 30K+ files are removed. It never follows reparse
// points and only removes the fixed payload directories below the install root.
const fs = require('node:fs');
const path = require('node:path');

const MODULES = ['packages', 'desktop-dist', 'node', 'bundled', 'node_modules'];
const LINK_PATH = path.join('scripts', 'node_modules');
const PROGRESS_INTERVAL_MS = 100;
const PROGRESS_INTERVAL_FILES = 50;
const DELETE_RETRIES = 4;

function toLongPath(value) {
  if (process.platform !== 'win32') return value;
  const resolved = path.resolve(value);
  if (resolved.startsWith('\\\\?\\')) return resolved;
  if (resolved.startsWith('\\\\')) return '\\\\?\\UNC\\' + resolved.slice(2);
  return '\\\\?\\' + resolved;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function retry(operation) {
  let lastError;
  for (let attempt = 0; attempt < DELETE_RETRIES; attempt++) {
    try {
      return operation();
    } catch (error) {
      lastError = error;
      if (!['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES'].includes(error.code)) break;
      sleepSync(40 * (attempt + 1));
    }
  }
  throw lastError;
}

function isReparsePoint(target) {
  try {
    return fs.lstatSync(toLongPath(target)).isSymbolicLink();
  } catch {
    return false;
  }
}

function removeLink(target) {
  try {
    fs.unlinkSync(toLongPath(target));
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'EISDIR') throw error;
    // Windows directory junctions are removed with rmdir, never with rm -r.
    fs.rmdirSync(toLongPath(target));
  }
}

function assertInsideApp(appRoot, target) {
  const relative = path.relative(appRoot, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Refusing to touch path outside the installation: ${target}`);
  }
}

function assertSafeAppRoot(appDir) {
  if (!appDir || !path.isAbsolute(appDir)) throw new Error('AppDir must be absolute');
  const appRoot = fs.realpathSync.native(appDir);
  const parsed = path.parse(appRoot);
  if (appRoot === parsed.root) throw new Error('Refusing to clean a drive root');
  if (path.basename(appRoot).toLowerCase() === 'user-state') {
    throw new Error('Refusing to clean a user data directory');
  }
  return appRoot;
}

function collectFiles(target, options, stats) {
  const longTarget = toLongPath(target);
  let info;
  try {
    info = fs.lstatSync(longTarget);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (info.isSymbolicLink()) {
    stats.files++;
    return;
  }
  if (!info.isDirectory()) {
    stats.files++;
    return;
  }
  const entries = fs.readdirSync(longTarget, { withFileTypes: true });
  for (const entry of entries) {
    if (options.protectedNames.has(entry.name)) continue;
    const child = path.join(target, entry.name);
    if (entry.isSymbolicLink()) {
      stats.files++;
      continue;
    }
    if (entry.isDirectory()) {
      collectFiles(child, options, stats);
    } else {
      stats.files++;
    }
  }
}

function deleteTree(target, options, state) {
  const longTarget = toLongPath(target);
  let info;
  try {
    info = fs.lstatSync(longTarget);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (info.isSymbolicLink()) {
    if (!options.dryRun) retry(() => removeLink(target));
    state.done++;
    options.onProgress(state);
    return;
  }
  if (!info.isDirectory()) {
    if (!options.dryRun) {
      if (path.resolve(target).toLowerCase() === options.runningNode.toLowerCase()) {
        state.skipped++;
        options.onProgress(state);
        return;
      }
      retry(() => fs.unlinkSync(longTarget));
    }
    state.done++;
    options.onProgress(state);
    return;
  }

  const entries = fs.readdirSync(longTarget, { withFileTypes: true });
  for (const entry of entries) {
    if (options.protectedNames.has(entry.name)) continue;
    const child = path.join(target, entry.name);
    if (entry.isSymbolicLink()) {
      if (!options.dryRun) retry(() => removeLink(child));
      state.done++;
      options.onProgress(state);
    } else if (entry.isDirectory()) {
      deleteTree(child, options, state);
    } else {
      if (!options.dryRun) {
        if (path.resolve(child).toLowerCase() === options.runningNode.toLowerCase()) {
          state.skipped++;
          options.onProgress(state);
          continue;
        }
        retry(() => fs.unlinkSync(toLongPath(child)));
      }
      state.done++;
      options.onProgress(state);
    }
  }
  if (!options.dryRun) {
    try {
      retry(() => fs.rmdirSync(longTarget));
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
    }
  }
}

function runCleanup(appDir, options = {}) {
  const appRoot = assertSafeAppRoot(appDir);
  const started = Date.now();
  const emit = options.emit ?? (() => {});
  const protectedNames = new Set(
    options.protectedNames ?? ['user-state', 'desktop-instance.json', 'desktop-data-root.json'],
  );
  const runningNode = options.runningNode ? path.resolve(options.runningNode) : '';
  const state = { done: 0, total: 0, skipped: 0, module: '' };
  let lastProgressAt = 0;
  let lastProgressDone = 0;

  const report = (force = false) => {
    const now = Date.now();
    if (
      !force &&
      now - lastProgressAt < PROGRESS_INTERVAL_MS &&
      state.done - lastProgressDone < PROGRESS_INTERVAL_FILES
    ) {
      return;
    }
    lastProgressAt = now;
    lastProgressDone = state.done;
    const processed = state.done + state.skipped;
    const percent = state.total === 0 ? 100 : Math.min(100, Math.floor((processed / state.total) * 100));
    emit(`PROGRESS|${percent}|${state.module}|${processed}|${state.total}`);
  };

  // Count first so PROGRESS is monotonic; the pre-scan is metadata-only and
  // never follows a link. Inno has already painted the first stage by now.
  const link = path.join(appRoot, LINK_PATH);
  const linkExists = fs.existsSync(link) || isReparsePoint(link);
  if (linkExists) {
    assertInsideApp(appRoot, link);
    const linkStats = { files: 0 };
    collectFiles(link, { protectedNames }, linkStats);
    state.total += linkStats.files;
  }
  const moduleStats = new Map();
  for (const name of MODULES) {
    const target = path.join(appRoot, name);
    assertInsideApp(appRoot, target);
    if (!fs.existsSync(target) && !isReparsePoint(target)) continue;
    const stats = { files: 0 };
    collectFiles(target, { protectedNames }, stats);
    moduleStats.set(name, stats);
    state.total += stats.files;
  }

  emit('STAGE|unlink|start');
  const linkStarted = Date.now();
  if (linkExists) {
    const info = fs.lstatSync(toLongPath(link));
    if (info.isSymbolicLink()) {
      if (!options.dryRun) retry(() => removeLink(link));
      state.done++;
    } else {
      // A real directory here is legacy payload; clean it as a normal directory.
      deleteTree(link, { protectedNames, runningNode, dryRun: options.dryRun, onProgress: () => report() }, state);
    }
  }
  emit(`STAGE|unlink|done|${Date.now() - linkStarted}`);

  for (const name of MODULES) {
    const stats = moduleStats.get(name);
    if (!stats) continue;
    const target = path.join(appRoot, name);
    const moduleStarted = Date.now();
    state.module = name;
    emit(`STAGE|${name}|start|${stats.files}`);
    report(true);
    deleteTree(target, { protectedNames, runningNode, dryRun: options.dryRun, onProgress: () => report() }, state);
    report(true);
    emit(`STAGE|${name}|done|${Date.now() - moduleStarted}`);
  }

  state.module = 'finish';
  report(true);
  emit(`DONE|${state.total}|${state.skipped}|${Date.now() - started}`);
  return {
    appRoot,
    total: state.total,
    done: state.done,
    skipped: state.skipped,
    elapsedMs: Date.now() - started,
  };
}

function parseArgs(argv) {
  const result = { dryRun: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--app') result.appDir = argv[++index];
    else if (arg === '--running-node') result.runningNode = argv[++index];
    else if (arg === '--dry-run') result.dryRun = true;
  }
  return result;
}

if (require.main === module) {
  try {
    const options = parseArgs(process.argv.slice(2));
    runCleanup(options.appDir, {
      dryRun: options.dryRun,
      runningNode: options.runningNode,
      emit: (line) => process.stdout.write(line + '\n'),
    });
  } catch (error) {
    process.stderr.write(`ERROR|${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { MODULES, LINK_PATH, assertSafeAppRoot, collectFiles, deleteTree, runCleanup };
