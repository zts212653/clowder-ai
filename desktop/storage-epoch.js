// Storage epoch isolation for the desktop launcher.
//
// A storage epoch is an independent copy of the writable desktop data layout:
//   <userDataDir>/epochs/v<N>/data/redis, project/, uploads/, global/, evidence.sqlite, ...
//
// The pointer file <userDataDir>/storage-epoch.json is the single source of truth for
// which epoch is active. Existing installs without a pointer keep using <userDataDir>
// itself (genesis epoch 1), so same-generation upgrades are seamless and no directory
// is ever renamed. When a fresh epoch is activated the previously active root is only
// registered as a read-only legacy source; the launcher never moves or rewrites it.
//
// A one-shot "start fresh" request is a small marker next to the pointer. It is
// consumed by the next startup, which is what the startup failure dialog's escape
// hatch writes before relaunching.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const POINTER_FILE = 'storage-epoch.json';
const POINTER_SCHEMA_VERSION = 1;
const EPOCHS_DIRECTORY = 'epochs';
const FRESH_REQUEST_FILE = 'storage-epoch-fresh.once';
const LOCK_DIRECTORY = '.storage-epoch.lock';
const TARGET_EPOCH_ENV = 'CAT_CAFE_TARGET_STORAGE_EPOCH';
const LOCK_STALE_MS = 15_000;
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_RETRY_MS = 20;

function pointerPath(userDataDir) {
  return path.join(path.resolve(userDataDir), POINTER_FILE);
}

function freshRequestPath(userDataDir) {
  return path.join(path.resolve(userDataDir), FRESH_REQUEST_FILE);
}

function epochSlotRelativeRoot(epoch) {
  return `${EPOCHS_DIRECTORY}/v${epoch}`;
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Busy wait fallback for runtimes without SharedArrayBuffer.
    }
  }
}

function genesisPointer() {
  return {
    schemaVersion: POINTER_SCHEMA_VERSION,
    currentEpoch: 1,
    activeEpoch: 1,
    activeRelativeRoot: '.',
    legacySources: [],
  };
}

/** Legacy source timestamps are epoch milliseconds (also tolerate ISO/numeric strings). */
function normalizeDetectedAt(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Normalize a pointer-relative path. Returns a forward-slash relative path, '.' for
 * the userDataDir itself, or null when the value is absolute, escapes the userDataDir
 * or is otherwise unusable. legacySources paths are read-only inputs, so anything
 * outside the boundary is rejected instead of being followed.
 */
function normalizeRelativeRoot(root, value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw) return null;
  if (raw === '.' || raw === './') return '.';
  if (raw.includes('\0')) return null;
  if (path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith('/') || raw.startsWith('\\')) return null;
  const normalized = path.posix.normalize(raw.replace(/\\/g, '/'));
  if (!normalized || normalized === '.' || normalized === '..') return null;
  if (normalized.startsWith('../') || normalized.startsWith('/')) return null;
  const resolved = path.resolve(root, normalized);
  const rootWithSeparator = `${path.resolve(root)}${path.sep}`;
  if (resolved !== path.resolve(root) && !resolved.startsWith(rootWithSeparator)) return null;
  return normalized.replace(/\/+$/, '');
}

function normalizeLegacySources(root, raw, warnings) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    warnings.push('storage-epoch pointer legacySources is not an array; ignored');
    return [];
  }
  const result = [];
  const seenRelativeRoots = new Set();
  const usedIds = new Set();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      warnings.push('storage-epoch pointer contains an invalid legacy source entry; ignored');
      continue;
    }
    const relativeRoot = normalizeRelativeRoot(root, entry.relativeRoot);
    if (!relativeRoot) {
      warnings.push('storage-epoch pointer contains a legacy source outside the user data directory; ignored');
      continue;
    }
    if (seenRelativeRoots.has(relativeRoot)) {
      warnings.push(`storage-epoch pointer contains a duplicate legacy source (${relativeRoot}); ignored`);
      continue;
    }
    let epoch = Number.isInteger(entry.epoch) && entry.epoch > 0 ? entry.epoch : null;
    if (epoch === null) {
      const match = new RegExp(`^${EPOCHS_DIRECTORY}/v(\\d+)$`).exec(relativeRoot);
      epoch = match ? Number(match[1]) : relativeRoot === '.' ? 1 : result.length + 1;
    }
    let id =
      typeof entry.id === 'string' && entry.id.trim() && !/[/\\]/.test(entry.id)
        ? entry.id.trim()
        : `legacy-epoch-${epoch}`;
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}-${suffix}`)) suffix += 1;
      id = `${id}-${suffix}`;
    }
    seenRelativeRoots.add(relativeRoot);
    usedIds.add(id);
    result.push({
      id,
      epoch,
      relativeRoot,
      detectedAt: normalizeDetectedAt(entry.detectedAt),
      dismissed: entry.dismissed === true,
    });
  }
  return result;
}

function normalizePointer(root, raw, warnings) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.schemaVersion !== POINTER_SCHEMA_VERSION) {
    warnings.push(`storage-epoch pointer schemaVersion is not ${POINTER_SCHEMA_VERSION}; treating it as corrupt`);
    return null;
  }
  if (!Number.isInteger(raw.activeEpoch) || raw.activeEpoch < 1) return null;
  const activeEpoch = raw.activeEpoch;
  const currentEpoch =
    Number.isInteger(raw.currentEpoch) && raw.currentEpoch >= activeEpoch ? raw.currentEpoch : activeEpoch;
  let activeRelativeRoot;
  if (raw.activeRelativeRoot === undefined || raw.activeRelativeRoot === null) {
    activeRelativeRoot = activeEpoch === 1 ? '.' : epochSlotRelativeRoot(activeEpoch);
  } else {
    activeRelativeRoot = normalizeRelativeRoot(root, raw.activeRelativeRoot);
    if (!activeRelativeRoot) return null;
  }
  return {
    schemaVersion: POINTER_SCHEMA_VERSION,
    currentEpoch,
    activeEpoch,
    activeRelativeRoot,
    legacySources: normalizeLegacySources(root, raw.legacySources, warnings),
  };
}

/**
 * Read the pointer without changing anything. Corruption never deletes or rewrites
 * the file: callers get `corrupt: true` and a warning, and should fall back to the
 * genesis root (the old data stays where it is).
 */
function loadPointerState(root) {
  const file = pointerPath(root);
  const warnings = [];
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, corrupt: false, path: file, pointer: null, warnings };
    warnings.push(
      `storage-epoch pointer could not be read (${error.code || error.message}); keeping the file and falling back to the genesis root`,
    );
    return { exists: true, corrupt: true, path: file, pointer: null, warnings };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    warnings.push('storage-epoch pointer is not valid JSON; keeping the file and falling back to the genesis root');
    return { exists: true, corrupt: true, path: file, pointer: null, warnings };
  }
  const pointer = normalizePointer(root, parsed, warnings);
  if (!pointer) {
    warnings.push(
      'storage-epoch pointer has an unsupported shape; keeping the file and falling back to the genesis root',
    );
    return { exists: true, corrupt: true, path: file, pointer: null, warnings };
  }
  return { exists: true, corrupt: false, path: file, pointer, warnings };
}

function resolveEpochRoot(root, relativeRoot) {
  return relativeRoot === '.' ? path.resolve(root) : path.resolve(root, relativeRoot);
}

function toResolvedState(root, pointer, warnings) {
  const legacySources = pointer.legacySources.map((source) => ({
    id: source.id,
    epoch: source.epoch,
    root: resolveEpochRoot(root, source.relativeRoot),
    relativeRoot: source.relativeRoot,
    detectedAt: source.detectedAt ?? null,
    dismissed: source.dismissed === true,
  }));
  return {
    userDataDir: path.resolve(root),
    pointerFile: pointerPath(root),
    activeEpoch: pointer.activeEpoch,
    activeRelativeRoot: pointer.activeRelativeRoot,
    activeRoot: resolveEpochRoot(root, pointer.activeRelativeRoot),
    pointer: {
      schemaVersion: POINTER_SCHEMA_VERSION,
      currentEpoch: pointer.currentEpoch,
      activeEpoch: pointer.activeEpoch,
      activeRelativeRoot: pointer.activeRelativeRoot,
      legacySources: pointer.legacySources.map((source) => ({ ...source })),
    },
    legacySources,
    warnings: [...warnings],
  };
}

function writeJsonAtomic(file, value) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const text = `${JSON.stringify(value, null, 2)}\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(temp, text, 'utf8');
  let lastError;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.renameSync(temp, file);
      return;
    } catch (error) {
      lastError = error;
      // Windows antivirus/indexers briefly lock the target; retry the atomic rename.
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) break;
      sleepSync(20 * (attempt + 1));
    }
  }
  try {
    fs.rmSync(temp, { force: true });
  } catch {}
  throw lastError;
}

function acquirePointerLock(lockDir, warn) {
  const started = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') {
        // A read-only/unavailable data root is reported by the pointer write itself.
        warn?.(`storage-epoch lock unavailable (${error.code || error.message}); continuing without a lock`);
        return false;
      }
    }
    let stale = false;
    try {
      stale = Date.now() - fs.statSync(lockDir).mtimeMs > LOCK_STALE_MS;
    } catch {}
    if (stale) {
      try {
        fs.rmSync(lockDir, { recursive: true, force: true });
      } catch {}
      continue;
    }
    if (Date.now() - started > LOCK_TIMEOUT_MS) {
      warn?.('storage-epoch lock wait timed out; continuing without a lock');
      return false;
    }
    sleepSync(LOCK_RETRY_MS);
  }
}

function withPointerLock(root, fn, warn) {
  fs.mkdirSync(root, { recursive: true });
  const lockDir = path.join(root, LOCK_DIRECTORY);
  const acquired = acquirePointerLock(lockDir, warn);
  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        fs.rmSync(lockDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

function readFreshRequest(root) {
  const file = freshRequestPath(root);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    return { valid: false };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { valid: false };
    return { ...parsed, valid: true };
  } catch {
    return { valid: false };
  }
}

function removeFreshRequest(root, warn) {
  const file = freshRequestPath(root);
  try {
    fs.rmSync(file, { force: true });
  } catch (error) {
    warn?.(`storage-epoch fresh request could not be removed: ${error.message}`);
  }
}

function parseTargetEpoch(raw, warn) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  if (!/^\d+$/.test(text)) {
    warn?.(`${TARGET_EPOCH_ENV} is not a positive integer ("${raw}"); ignored`);
    return null;
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1) {
    warn?.(`${TARGET_EPOCH_ENV} is not a positive integer ("${raw}"); ignored`);
    return null;
  }
  return value;
}

function maxExistingEpoch(root) {
  let max = 0;
  try {
    for (const entry of fs.readdirSync(path.join(root, EPOCHS_DIRECTORY), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const match = /^v(\d+)$/.exec(entry.name);
      if (match) max = Math.max(max, Number(match[1]));
    }
  } catch {}
  return max;
}

function chooseFreshEpoch(root, state, requestedEpoch) {
  const activeEpoch = state.activeEpoch;
  const legacyEpochs = state.legacySources.map((source) => source.epoch).filter((epoch) => Number.isInteger(epoch));
  const used = Math.max(activeEpoch, state.pointer.currentEpoch || 0, maxExistingEpoch(root), ...legacyEpochs, 0);
  if (Number.isInteger(requestedEpoch) && requestedEpoch > activeEpoch) {
    // An explicit target is honored only when its slot does not already exist: never
    // write a new epoch on top of a leftover or previously used slot.
    if (requestedEpoch > used && !fs.existsSync(path.join(root, EPOCHS_DIRECTORY, `v${requestedEpoch}`))) {
      return requestedEpoch;
    }
  }
  return Math.max(used, activeEpoch) + 1;
}

function preserveCorruptPointer(root, file) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let backup = path.join(root, `${POINTER_FILE}.corrupt-${stamp}.bak`);
  let suffix = 1;
  while (fs.existsSync(backup)) backup = path.join(root, `${POINTER_FILE}.corrupt-${stamp}-${++suffix}.bak`);
  // Preserve the unreadable pointer before replacing it; refuse to overwrite if the
  // backup cannot be written, so a corrupt pointer is never destroyed silently.
  fs.copyFileSync(file, backup);
  return backup;
}

function resolveNow(now) {
  if (typeof now === 'function') return now();
  return Number.isFinite(now) ? now : Date.now();
}

function activateFreshEpochLocked(root, loaded, { requestedEpoch = null, warn, now = Date.now() } = {}) {
  const pointer = loaded.pointer ?? genesisPointer();
  const state = toResolvedState(root, pointer, []);
  const epoch = chooseFreshEpoch(root, state, requestedEpoch);
  const relativeRoot = epochSlotRelativeRoot(epoch);
  fs.mkdirSync(path.join(root, EPOCHS_DIRECTORY, `v${epoch}`), { recursive: true });
  const legacySources = pointer.legacySources.map((source) => ({ ...source }));
  const currentRelativeRoot = pointer.activeRelativeRoot;
  if (!legacySources.some((source) => source.relativeRoot === currentRelativeRoot)) {
    const usedIds = new Set(legacySources.map((source) => source.id));
    let id = `legacy-epoch-${pointer.activeEpoch}`;
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}-${suffix}`)) suffix += 1;
      id = `${id}-${suffix}`;
    }
    legacySources.push({
      id,
      epoch: pointer.activeEpoch,
      relativeRoot: currentRelativeRoot,
      detectedAt: now,
      dismissed: false,
    });
  }
  const nextPointer = {
    schemaVersion: POINTER_SCHEMA_VERSION,
    currentEpoch: epoch,
    activeEpoch: epoch,
    activeRelativeRoot: relativeRoot,
    legacySources,
  };
  try {
    writeJsonAtomic(pointerPath(root), nextPointer);
  } catch (error) {
    warn?.(`storage-epoch pointer could not be written: ${error.message}`);
    throw error;
  }
  return nextPointer;
}

/**
 * Read the pointer without side effects. `detectedAt` on legacy sources is epoch
 * milliseconds. Returns
 * `{ userDataDir, path, exists, corrupt, pointer, warnings }`.
 */
function readStorageEpochPointer(userDataDir) {
  const root = path.resolve(userDataDir);
  const loaded = loadPointerState(root);
  return { userDataDir: root, path: loaded.path, ...loaded };
}

/**
 * Resolve the active epoch root for a launch.
 *
 * - Existing installs without a pointer use <userDataDir> itself (genesis epoch 1).
 * - A pending one-shot fresh request is consumed and activates a new epoch slot.
 * - CAT_CAFE_TARGET_STORAGE_EPOCH raises the active epoch when it is above the
 *   current one (auto-creating the new slot and sealing the old root).
 * - Both may be present: a pending request always advances at least one epoch and the
 *   target env is a floor; the effective epoch is `max(target, current + 1)`.
 * - readOnly: true never mutates anything (no request consumed, no target applied).
 */
function resolveActiveEpochRoot(userDataDir, opts = {}) {
  const root = path.resolve(userDataDir);
  const env = opts.env ?? process.env;
  const now = resolveNow(opts.now);
  const log = typeof opts.log === 'function' ? opts.log : null;
  const logWarning = (message) => {
    try {
      log?.(`Warning: ${message}`);
    } catch {}
  };
  const loaded = loadPointerState(root);
  if (opts.readOnly === true) {
    const warnings = [...loaded.warnings];
    const pointer = loaded.pointer ?? genesisPointer();
    return {
      ...toResolvedState(root, pointer, warnings),
      activated: false,
      appliedRequest: false,
      consumedRequest: false,
      appliedTargetEpoch: null,
      pendingRequest: false,
    };
  }
  // Fast path: no transition requested, so do not write anything (including locks).
  const rawTarget = env[TARGET_EPOCH_ENV];
  const quickTarget = parseTargetEpoch(rawTarget);
  const quickPointer = loaded.pointer ?? genesisPointer();
  const quickRequest = readFreshRequest(root);
  const quickNeedsActivation =
    Boolean(quickRequest) || (quickTarget !== null && quickTarget > quickPointer.activeEpoch);
  if (!quickNeedsActivation) {
    const warnings = [...loaded.warnings];
    if (rawTarget !== undefined && rawTarget !== null && String(rawTarget).trim() !== '' && quickTarget === null) {
      warnings.push(`${TARGET_EPOCH_ENV} is not a positive integer ("${rawTarget}"); ignored`);
    }
    for (const warning of warnings) logWarning(warning);
    return {
      ...toResolvedState(root, quickPointer, warnings),
      activated: false,
      appliedRequest: false,
      consumedRequest: false,
      appliedTargetEpoch: null,
      pendingRequest: false,
    };
  }
  // Slow path: serialize the read-modify-write of the pointer and the request marker.
  return withPointerLock(
    root,
    () => {
      const fresh = loadPointerState(root);
      const warnings = [...fresh.warnings];
      const warn = (message) => {
        warnings.push(message);
        logWarning(message);
      };
      let pointer = fresh.pointer ?? genesisPointer();
      if (fresh.exists && fresh.corrupt) {
        warn(
          'storage-epoch pointer is corrupt; falling back to the genesis root and preserving the file until the next activation',
        );
      }
      const pending = readFreshRequest(root);
      const target = parseTargetEpoch(env[TARGET_EPOCH_ENV], warn);
      const currentEpoch = pointer.activeEpoch;
      let activationEpoch = null;
      let appliedRequest = false;
      let appliedTarget = false;
      let requestAlreadyApplied = false;
      let consumedRequest = false;
      if (pending) {
        if (!pending.valid) {
          warn('storage-epoch fresh request marker is unreadable; ignoring and removing it');
        } else {
          const baseEpoch = Number.isInteger(pending.baseEpoch) && pending.baseEpoch > 0 ? pending.baseEpoch : null;
          if (baseEpoch !== null && currentEpoch > baseEpoch) {
            // A previous/concurrent launch already activated after this request was written.
            requestAlreadyApplied = true;
          } else {
            activationEpoch = Math.max(activationEpoch ?? 0, currentEpoch + 1);
            appliedRequest = true;
          }
        }
      }
      if (target !== null && target > currentEpoch) {
        activationEpoch = Math.max(activationEpoch ?? 0, target);
        appliedTarget = true;
      }
      let activated = false;
      if (activationEpoch !== null) {
        if (fresh.exists && fresh.corrupt) preserveCorruptPointer(root, fresh.path);
        pointer = activateFreshEpochLocked(root, fresh, { requestedEpoch: activationEpoch, warn, now });
        activated = true;
      }
      if (pending) {
        removeFreshRequest(root, warn);
        consumedRequest = true;
      }
      const state = toResolvedState(root, pointer, warnings);
      return {
        ...state,
        activated,
        appliedRequest,
        consumedRequest,
        requestAlreadyApplied,
        appliedTargetEpoch: activated && appliedTarget ? state.activeEpoch : null,
        pendingRequest: false,
      };
    },
    logWarning,
  );
}

/**
 * Activate a fresh epoch slot now: create the next free `<userDataDir>/epochs/v<N>`,
 * register the previously active root as a read-only legacy source and atomically
 * update the pointer. Old roots are never renamed or modified.
 *
 * Each call creates one new epoch. Pass `fromEpoch` to make a retried activation
 * idempotent (no-op when the pointer already advanced past that epoch).
 */
function activateFreshEpoch(userDataDir, opts = {}) {
  const root = path.resolve(userDataDir);
  const now = resolveNow(opts.now);
  const log = typeof opts.log === 'function' ? opts.log : null;
  const logWarning = (message) => {
    try {
      log?.(`Warning: ${message}`);
    } catch {}
  };
  return withPointerLock(
    root,
    () => {
      const loaded = loadPointerState(root);
      const warnings = [...loaded.warnings];
      const warn = (message) => {
        warnings.push(message);
        logWarning(message);
      };
      const currentState = toResolvedState(root, loaded.pointer ?? genesisPointer(), []);
      const fromEpoch = Number.isInteger(opts.fromEpoch) && opts.fromEpoch > 0 ? opts.fromEpoch : null;
      if (fromEpoch !== null && currentState.activeEpoch > fromEpoch) {
        return {
          ...toResolvedState(root, loaded.pointer ?? genesisPointer(), warnings),
          activated: false,
          alreadyActive: true,
        };
      }
      const explicitEpoch = Number.isInteger(opts.targetEpoch)
        ? opts.targetEpoch
        : Number.isInteger(opts.epoch)
          ? opts.epoch
          : null;
      const requestedEpoch = explicitEpoch !== null && explicitEpoch > currentState.activeEpoch ? explicitEpoch : null;
      for (const warning of warnings) logWarning(warning);
      if (loaded.exists && loaded.corrupt) preserveCorruptPointer(root, loaded.path);
      const pointer = activateFreshEpochLocked(root, loaded, { requestedEpoch, warn, now });
      return { ...toResolvedState(root, pointer, warnings), activated: true };
    },
    logWarning,
  );
}

/**
 * Write the one-shot "start a fresh epoch on the next launch" marker. Does not
 * create the epoch or move any directory: the next resolveActiveEpochRoot consumes it.
 */
function requestFreshEpochOnce(userDataDir, opts = {}) {
  const root = path.resolve(userDataDir);
  fs.mkdirSync(root, { recursive: true });
  let baseEpoch = 1;
  try {
    const loaded = loadPointerState(root);
    baseEpoch = loaded.pointer?.activeEpoch ?? 1;
  } catch {}
  const request = {
    schemaVersion: POINTER_SCHEMA_VERSION,
    scope: 'single-launch',
    requestedAt: new Date(resolveNow(opts.now)).toISOString(),
    baseEpoch,
    requestId: randomUUID(),
  };
  writeJsonAtomic(freshRequestPath(root), request);
  return { ...request, path: freshRequestPath(root) };
}

/**
 * Consume the one-shot request marker. Returns the parsed request when one existed
 * (or null when there was none/unreadable). The marker is removed even when it is
 * unreadable so a broken flag cannot retry forever.
 */
function consumeFreshEpochRequest(userDataDir) {
  const root = path.resolve(userDataDir);
  const file = freshRequestPath(root);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    fs.rmSync(file, { force: true });
  } catch {}
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Mark a legacy source as dismissed in the pointer (API owns its own migration state). */
function dismissLegacySource(userDataDir, sourceId, opts = {}) {
  const root = path.resolve(userDataDir);
  const log = typeof opts.log === 'function' ? opts.log : null;
  const logWarning = (message) => {
    try {
      log?.(`Warning: ${message}`);
    } catch {}
  };
  return withPointerLock(
    root,
    () => {
      const loaded = loadPointerState(root);
      const warnings = [...loaded.warnings];
      if (!loaded.pointer) {
        return { ...toResolvedState(root, genesisPointer(), warnings), changed: false, dismissed: false };
      }
      let changed = false;
      const legacySources = loaded.pointer.legacySources.map((source) => {
        if (source.id === sourceId || source.relativeRoot === sourceId) {
          if (source.dismissed === true) return source;
          changed = true;
          return { ...source, dismissed: true };
        }
        return source;
      });
      const pointer = changed ? { ...loaded.pointer, legacySources } : loaded.pointer;
      if (changed) writeJsonAtomic(pointerPath(root), pointer);
      return { ...toResolvedState(root, pointer, warnings), changed, dismissed: changed };
    },
    logWarning,
  );
}

/**
 * Build the Desktop -> API environment fragment for a resolved epoch state.
 * legacySources keep absolute `root` and relativeRoot so the API can authorize the
 * read-only legacy roots without ever rewriting the pointer.
 */
function buildStorageEpochEnv(state) {
  const userDataDir = path.resolve(state?.userDataDir ?? '.');
  const activeEpoch = Number.isInteger(state?.activeEpoch) && state.activeEpoch > 0 ? state.activeEpoch : 1;
  const legacySources = Array.isArray(state?.legacySources) ? state.legacySources : [];
  const legacyRoots = legacySources.map((source) => ({
    id: source.id,
    epoch: source.epoch,
    relativeRoot: source.relativeRoot,
    root: source.root ?? resolveEpochRoot(userDataDir, source.relativeRoot),
    detectedAt: source.detectedAt ?? null,
    dismissed: source.dismissed === true,
  }));
  return {
    CAT_CAFE_STORAGE_EPOCH: String(activeEpoch),
    CAT_CAFE_LEGACY_STORAGE_ROOTS: JSON.stringify(legacyRoots),
    CAT_CAFE_STORAGE_EPOCH_FILE: state?.pointerFile ?? pointerPath(userDataDir),
  };
}

module.exports = {
  POINTER_FILE,
  POINTER_SCHEMA_VERSION,
  EPOCHS_DIRECTORY,
  FRESH_REQUEST_FILE,
  TARGET_EPOCH_ENV,
  pointerPath,
  freshRequestPath,
  epochSlotRelativeRoot,
  readStorageEpochPointer,
  resolveActiveEpochRoot,
  activateFreshEpoch,
  requestFreshEpochOnce,
  consumeFreshEpochRequest,
  dismissLegacySource,
  buildStorageEpochEnv,
};
