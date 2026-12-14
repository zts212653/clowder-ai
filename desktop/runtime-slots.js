'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { Worker } = require('node:worker_threads');
const { resolveExternalNodeEntry } = require('./subprocess-entry');
const { compareSemver, parseVersion } = require('./update-checker');
const { fileSha256 } = require('./scripts/fast-runtime-archive.cjs');

const DEFAULT_ENTRY = 'packages/api/dist/index.js';
const DESKTOP_ENTRY = 'packages/api/dist/index.desktop.js';
const REQUIRED_ENTRIES = [DEFAULT_ENTRY, 'packages/web/.next/BUILD_ID', 'packages/mcp-server/dist/index.js'];
const SLOT_LABELS = ['a', 'b'];
const fail = (code, message) => Object.assign(new Error(message), { code });

function inspectTree(workerData) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(resolveExternalNodeEntry('runtime-slot-worker.js'), { workerData });
    worker.once('message', (result) => {
      if (result.error) reject(fail(result.code || 'WORKER_FAILED', result.error));
      else resolve(result);
    });
    worker.once('error', reject);
    worker.once('exit', () => reject(fail('WORKER_EXITED', 'Runtime worker exited without a result')));
  });
}

// Only these fixed entry paths can affect boot. Include the presence or absence
// of index.desktop.js because ServiceManager prefers it over dist/index.js.
function entryDigest(root) {
  const entries = fs.existsSync(path.join(root, DESKTOP_ENTRY))
    ? [...REQUIRED_ENTRIES, DESKTOP_ENTRY]
    : REQUIRED_ENTRIES;
  const hash = crypto.createHash('sha256');
  for (const name of entries) {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || !stat.size || fs.realpathSync(file) !== file) {
      throw fail('INVALID_ENTRY', 'Expected physical runtime entry: ' + name);
    }
    hash.update(name + ':' + stat.size + ':').update(fs.readFileSync(file));
  }
  return hash.digest('hex');
}

// A null version means the original installed A. Pre-extracted bytes carry no
// authority to start until a single rename publishes a verified pointer.
function createRuntimeSlots({
  userDataRoot,
  installRoot,
  shellVersion,
  platform = process.platform,
  arch = process.arch,
}) {
  if (!parseVersion(shellVersion) || !fs.statSync(installRoot).isDirectory()) throw new Error('Invalid desktop shell');
  const directory = path.join(userDataRoot, 'runtime-slots');
  fs.mkdirSync(directory, { recursive: true });
  if (fs.lstatSync(directory).isSymbolicLink()) throw new Error('Invalid runtime slots directory');
  const root = fs.realpathSync(directory);
  const pointer = path.join(root, 'active-runtime.json');
  const bootId = crypto.randomUUID();
  const slotDir = (label) => {
    if (!SLOT_LABELS.includes(label)) throw fail('INVALID_SLOT', 'Invalid runtime slot');
    return path.join(root, 'slot-' + label);
  };
  const baseline = {
    schemaVersion: 1,
    shellVersion,
    platform,
    arch,
    activeSlot: 'a',
    previousSlot: null,
    version: null,
    pendingTrial: false,
    failedVersions: [],
    lastRollback: null,
  };
  let state = baseline;
  let staged;
  function publish(next) {
    const temporary = pointer + '.' + crypto.randomUUID();
    fs.writeFileSync(temporary, JSON.stringify(next), { flag: 'wx', flush: true });
    fs.renameSync(temporary, pointer);
    state = next;
  }
  const resolveRoot = () => (state.version ? slotDir(state.activeSlot) : installRoot);
  const read = () => ({
    ...structuredClone(state),
    activeKind: state.version ? 'slot' : 'install',
    activeRoot: resolveRoot(),
  });

  function validSlot(label, version, expected) {
    if (!SLOT_LABELS.includes(label) || !parseVersion(version) || !expected) return false;
    try {
      return entryDigest(slotDir(label)) === expected;
    } catch {
      return false;
    }
  }

  function rollback(reason) {
    if (!state.version) return { ...read(), rolledBack: false };
    const { activeSlot, version, previousSlot, previousVersion, previousDigest } = state;
    const restore = previousSlot !== activeSlot && validSlot(previousSlot, previousVersion, previousDigest);
    const next = restore
      ? { ...baseline, activeSlot: previousSlot, version: previousVersion, digest: previousDigest }
      : { ...baseline };
    next.failedVersions = [...new Set([...state.failedVersions, version])];
    next.lastRollback = { reason, fromSlot: activeSlot, fromVersion: version, toSlot: next.activeSlot, at: Date.now() };
    // A failed service can still hold files. Only a subsequent stage may retire the slot.
    publish(next);
    return { ...read(), rolledBack: true, reason, failedVersion: version };
  }

  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(pointer, 'utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
  }
  if (
    saved?.schemaVersion !== 1 ||
    saved.shellVersion !== shellVersion ||
    !SLOT_LABELS.includes(saved.activeSlot) ||
    !Array.isArray(saved.failedVersions) ||
    !saved.failedVersions.every(parseVersion)
  ) {
    publish(baseline);
  } else if (!saved.version) {
    publish({ ...baseline, failedVersions: saved.failedVersions, lastRollback: saved.lastRollback });
  } else if (
    !parseVersion(saved.version) ||
    (saved.platform && saved.platform !== platform) ||
    (saved.arch && saved.arch !== arch)
  ) {
    publish(baseline);
  } else {
    state = saved;
    if (!validSlot(state.activeSlot, state.version, state.digest)) rollback('active_slot_invalid');
  }

  async function stage(archive, target) {
    const { targetVersion: version, minShellVersion, maxShellVersion, entry } = target;
    if (state.pendingTrial) throw fail('TRIAL_PENDING', 'A trial is pending');
    if (state.failedVersions.some((bad) => compareSemver(bad, version) === 0)) {
      throw fail('FAILED_VERSION', 'Version previously failed health checks');
    }
    if (entry !== DEFAULT_ENTRY) throw fail('INVALID_ENTRY', 'Invalid runtime entry');
    if (
      target.kind !== 'fast-runtime' ||
      target.shellVersion !== shellVersion ||
      compareSemver(version, state.version ?? shellVersion) <= 0 ||
      compareSemver(shellVersion, minShellVersion) < 0 ||
      compareSemver(shellVersion, maxShellVersion) > 0
    ) {
      throw fail('SHELL_INCOMPATIBLE', 'Not a compatible runtime upgrade');
    }
    const stat = fs.lstatSync(archive);
    if (!stat.isFile() || !stat.size || stat.size !== target.size)
      throw fail('ARCHIVE_SIZE_MISMATCH', 'Unexpected archive size');
    if ((await fileSha256(archive)) !== target.sha256)
      throw fail('ARCHIVE_CHECKSUM_MISMATCH', 'Archive checksum mismatch');

    const slot = state.activeSlot === 'a' ? 'b' : 'a';
    const temporary = fs.mkdtempSync(path.join(root, '.staging-'));
    try {
      const tree = await inspectTree({ archive, root: temporary, installRoot, expectedSha256: target.sha256 });
      const digest = entryDigest(temporary);
      // Once replacing the old fallback its bytes must no longer be eligible for rollback.
      if (state.previousSlot === slot) {
        publish({ ...state, previousSlot: null, previousVersion: null, previousDigest: null });
      }
      staged = undefined;
      await fs.promises.rm(slotDir(slot), { recursive: true, force: true });
      fs.renameSync(temporary, slotDir(slot));
      const receipt = Object.freeze({ slot, version, treeSha256: tree.sha256 });
      staged = { receipt, digest, verified: false };
      return receipt;
    } finally {
      if (fs.existsSync(temporary)) await fs.promises.rm(temporary, { recursive: true, force: true });
    }
  }

  function requireReceipt(receipt) {
    if (!staged || staged.receipt !== receipt) throw fail('RECEIPT_MISMATCH', 'No matching in-memory stage');
    return staged;
  }

  async function verify(receipt) {
    const candidate = requireReceipt(receipt);
    candidate.verified = false;
    const tree = await inspectTree({ root: slotDir(receipt.slot) });
    if (tree.sha256 !== receipt.treeSha256) throw fail('RUNTIME_SLOT_TAMPERED', 'Staged runtime content changed');
    candidate.verified = true;
    return { ok: true, ...receipt };
  }

  async function activate(receipt) {
    const { digest, verified } = requireReceipt(receipt);
    if (!verified || !validSlot(receipt.slot, receipt.version, digest)) {
      throw fail('RUNTIME_SLOT_TAMPERED', 'Runtime entry changed or full verification failed');
    }
    publish({
      ...baseline,
      activeSlot: receipt.slot,
      version: receipt.version,
      digest,
      pendingTrial: true,
      previousSlot: state.activeSlot,
      previousVersion: state.version,
      previousDigest: state.digest,
      failedVersions: state.failedVersions,
    });
    staged = undefined;
    return read();
  }

  function beginTrial() {
    if (!state.pendingTrial) return { ...read(), trial: false };
    if (state.trialBootId === bootId) return { ...read(), trial: true, alreadyStarted: true };
    if (state.trialBootId) return { ...rollback('trial_crashed'), trial: false };
    publish({ ...state, trialBootId: bootId });
    return { ...read(), trial: true, firstStart: true };
  }

  async function confirmTrial({ probeHealth, rendererReady, timeoutMs = 30_000, pollIntervalMs = 250 }) {
    if (!state.pendingTrial || state.trialBootId !== bootId) return { confirmed: false, reason: 'no_pending_trial' };
    let timer;
    let waiting = true;
    let phase = 'trial_timeout';
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(phase), timeoutMs);
    });
    // Probe again after the first screen, never confirm from an earlier /health
    // response from a process that may already have exited.
    const ready = async () => {
      const rendered = await rendererReady;
      if (!rendered) return 'trial_renderer_failed';
      phase = 'trial_health_failed';
      while (waiting) {
        const health = await Promise.resolve()
          .then(probeHealth)
          .catch(() => false);
        if (health === true || health?.ok === true) return null;
        if (waiting) await delay(pollIntervalMs);
      }
      return phase;
    };
    // The combined startup promise also rejects when a service fails before first paint.
    const reason = await Promise.race([ready(), timeout]).catch(() => 'startup_failed');
    waiting = false;
    clearTimeout(timer);
    if (reason) return { confirmed: false, ...rollback(reason) };
    if (!state.pendingTrial || state.trialBootId !== bootId) return { confirmed: false, reason: 'trial_superseded' };
    publish({ ...state, pendingTrial: false, trialBootId: undefined });
    return { confirmed: true, health: true, renderer: true, activeSlot: state.activeSlot, version: state.version };
  }

  return { read, resolveRoot, stage, verify, activate, beginTrial, confirmTrial, rollback };
}

module.exports = { createRuntimeSlots, DEFAULT_ENTRY };
