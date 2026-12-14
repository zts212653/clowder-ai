/**
 * Quarantine for the worktree reaper: the automatic action moves a directory aside instead of
 * deleting it, so anything no probe could see (hidden index state, custom refs, ignored files…)
 * stays restorable for `quarantineDays`. Only purge discards the quarantined contents, within the quarantine root.
 *
 * Layout: <parent>/.reaper-quarantine/<YYYYMMDDTHHMMSSmmmZ>-<txn8>/<name>, plus a write-ahead ledger.jsonl
 * with a restore command for every move; purge trusts only a destination's latest, transaction-matched
 * `done` record, stamped after the move finished. Registered worktrees move with `git worktree move`, so
 * they stay in `git worktree list` and can be moved back; standalone clones move with rename (same volume).
 */
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, sep, toNamespacedPath } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { verifyOriginalsState } from './worktree-original-state.mjs';
import { git, safeRealpath } from './worktree-reaper-probes.mjs';
import { riskNotes } from './worktree-reaper-risk.mjs';

export const QUARANTINE_DIRNAME = '.reaper-quarantine';
const escapedApostrophe = process.platform === 'win32' ? "''" : "'\\''";
const shellQuote = (value) => `'${value.replaceAll("'", escapedApostrophe)}'`;

export function quarantineRoot(parent) {
  return join(parent, QUARANTINE_DIRNAME);
}

/**
 * Directory-name stamp (e.g. 20260918T031500123Z) that keeps destinations unique. It is layout only:
 * a directory can be renamed, so the restore window is never read from it (review round 5).
 */
export function quarantineStamp(ms) {
  return new Date(ms).toISOString().replace(/[-:.]/g, '');
}

function ledgerFile(root) {
  return join(root, 'ledger.jsonl');
}

function appendLedger(root, record, now) {
  mkdirSync(root, { recursive: true });
  appendFileSync(ledgerFile(root), `${JSON.stringify({ at: new Date(now).toISOString(), ...record })}\n`);
}

function foldOwnerAction(move, audit) {
  if (move?.doneAt == null || move.terminal || move.txn !== audit.txn) return;
  if (move.record.notice?.userId !== audit.userId || move.record.from !== audit.from) return;
  if (audit.state === 'pending') {
    move.pendingAction = audit;
    return;
  }
  const intent = move.pendingAction;
  if (intent?.action !== audit.action || intent.attemptId !== audit.attemptId) return;
  if (audit.state === 'done') move.terminal = true;
  if (audit.state === 'aborted' || move.terminal) delete move.pendingAction;
}

export function registeredGitDirectory(path) {
  const result = git(path, ['rev-parse', '--absolute-git-dir']);
  return result.ok ? safeRealpath(result.out.trim()) : null;
}

function registeredRestoreCommand(repo, to, from) {
  return `git -C ${shellQuote(repo)} worktree move ${shellQuote(to)} ${shellQuote(from)}`;
}

/**
 * The only source of truth for "when was this quarantined". The ledger is folded per destination path in
 * log order, and the LATEST record for a destination decides its state:
 * - `pending` opens a transaction (txn id); the first `done` for that txn sets its completion time;
 * - any newer `pending`/`aborted` for the destination supersedes an older `done` (review round 6);
 * - a `done` with no matching open pending (forged, corrupted, reordered) authorises nothing.
 * Returns destination → epoch ms of its completed move, only for destinations whose latest state is a
 * matched `done`. Reconciliation alone can request pending intents in the detailed view.
 */
export function readQuarantineRecords(root, { details = false, activeOnly = false, includePending = false } = {}) {
  let text = '';
  try {
    text = readFileSync(ledgerFile(root), 'utf8');
  } catch {
    return new Map();
  }
  const state = new Map();
  for (const line of text.split('\n')) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (activeOnly && (rec?.action === 'restore' || rec?.action === 'purge')) {
      foldOwnerAction(state.get(rec.to), rec);
      continue;
    }
    if (rec?.action !== 'quarantine' || typeof rec.to !== 'string') continue;
    const at = Date.parse(rec.at ?? '');
    const open = state.get(rec.to);
    if (rec.state === 'pending' && typeof rec.txn === 'string' && rec.txn !== '') {
      state.set(rec.to, { txn: rec.txn, doneAt: null, record: rec });
    } else if (rec.state === 'done' && open && open.txn === rec.txn && Number.isFinite(at)) {
      // A worker and restart reconciliation can both record the same move. Keep the first receipt.
      if (open.doneAt === null) state.set(rec.to, { txn: open.txn, doneAt: at, record: rec });
    } else {
      state.set(rec.to, null); // aborted, unmatched done, or malformed: nothing authorised for this destination
    }
  }
  const records = new Map();
  for (const [to, s] of state) {
    if (!s || s.terminal || (s.doneAt === null && !(includePending && details))) continue;
    if (s.pendingAction && !includePending) continue;
    const record = s.pendingAction ? { ...s.record, pendingAction: s.pendingAction } : s.record;
    records.set(to, details ? record : s.doneAt);
  }
  return records;
}

/** Record a move that reconciliation verified in Git while its original intent is still open. */
export function completeRecoveredQuarantine(root, record) {
  const current = readQuarantineRecords(root, { details: true, activeOnly: true, includePending: true }).get(record.to);
  if (current?.state !== 'pending' || current.txn !== record.txn) return false;
  const { at: _pendingAt, ...intent } = current;
  appendLedger(root, { ...intent, state: 'done' }, Date.now());
  return true;
}

/**
 * `<stamp>-<txn8>/<name>`: the transaction id is part of the path, so a destination is never reused and no
 * historical ledger record can ever match a later move (review round 6). Refuses rather than overwrites.
 */
function freshDestination(root, name, startedAt, txn) {
  const dest = join(root, `${quarantineStamp(startedAt)}-${txn.slice(0, 8)}`, name);
  if (existsSync(dest)) throw new Error(`quarantine destination already exists: ${dest}`);
  return dest;
}

/**
 * Move one entry into quarantine, write-ahead: `pending` (with the restore command) is recorded BEFORE the
 * move, so a failed ledger write moves nothing; `done` after it succeeds; `aborted` if the move failed.
 * If the `done` write itself fails, the entry keeps its pending record (restore command included) and is
 * never purged, because purge only trusts done records. Returns the destination; throws on any failure.
 */
export function moveToQuarantine({ repo, root, entry, clock = Date.now }) {
  const txn = randomUUID();
  const startedAt = clock();
  const dest = freshDestination(root, entry.name, startedAt, txn);
  const restore = entry.registered
    ? registeredRestoreCommand(repo, dest, entry.path)
    : process.platform === 'win32'
      ? `Move-Item -LiteralPath ${shellQuote(dest)} -Destination ${shellQuote(entry.path)}`
      : `mv ${shellQuote(dest)} ${shellQuote(entry.path)}`;
  const gitDir = entry.notice && entry.registered ? registeredGitDirectory(entry.path) : null;
  if (entry.notice && entry.registered && !gitDir) throw new Error('worktree registration unavailable');
  const base = {
    action: 'quarantine',
    txn,
    from: entry.path,
    to: dest,
    ...(gitDir && { repo: safeRealpath(repo), gitDir }),
    kind: entry.kind,
    reason: entry.reason,
    restore,
    ...(entry.notice && { notice: entry.notice }),
    ...(entry.finishSourceRef
      ? { owner: entry.lifecycle.owner, head: entry.head, sourceRef: entry.finishSourceRef }
      : {}),
  };
  appendLedger(root, { ...base, state: 'pending' }, startedAt);
  try {
    mkdirSync(dirname(dest), { recursive: true });
    if (entry.registered) {
      const res = git(repo, ['worktree', 'move', entry.path, dest]); // no --force: locked/odd states refuse
      if (!res.ok) throw new Error('git worktree move refused');
    } else {
      renameSync(entry.path, dest);
    }
  } catch (err) {
    try {
      appendLedger(root, { ...base, state: 'aborted', error: err.message }, clock());
    } catch {}
    throw err;
  }
  // Sampled AFTER the move succeeded: the restore window starts when the directory is actually in quarantine,
  // not when the batch started (review round 7).
  try {
    appendLedger(root, { ...base, state: 'done' }, clock());
  } catch (cause) {
    const error = new Error(`quarantine moved but completion receipt failed: txn=${txn}`, { cause });
    error.recovery = { state: 'pending', txn, quarantinePath: dest, restore };
    throw error;
  }
  return dest;
}

/** Permanently discard one quarantined entry within the quarantine root. */
export function purgeQuarantined({ repo, root, entry }) {
  const rel = relative(root, entry.path);
  if (rel === '' || isAbsolute(rel) || rel.startsWith('..') || rel.split(sep).length < 2) {
    throw new Error(`refusing to purge outside quarantine: ${entry.path}`);
  }
  if (entry.registered) {
    const res = git(repo, ['worktree', 'remove', '--force', entry.path]);
    if (!res.ok) throw new Error('git worktree remove --force refused');
  } else {
    rmSync(entry.path, { recursive: true, force: true });
  }
  appendLedger(root, { action: 'purge', path: entry.path, kind: entry.kind }, Date.now());
  try {
    rmdirSync(dirname(entry.path)); // drop the day directory once empty
  } catch {}
}

// Git and its two audit appends are a single owner action. An OS-held SQLite lock is
// released if a worker exits; the JSONL ledger remains the only source of receipts.
function tryOwnerActionLock(root) {
  const lock = new DatabaseSync(join(root, 'owner-actions.mutex.sqlite'));
  try {
    lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    return lock;
  } catch (error) {
    lock.close();
    if (error.code === 'ERR_SQLITE_ERROR' && error.errcode === 5) return null;
    throw error;
  }
}

function legacyRestoreRepo({ restore, to, from }) {
  if (typeof restore !== 'string' || typeof to !== 'string' || typeof from !== 'string') return null;
  const prefix = "git -C '";
  const suffix = `' worktree move ${shellQuote(to)} ${shellQuote(from)}`;
  if (!restore.startsWith(prefix) || !restore.endsWith(suffix)) return null;
  // Only decode our quoted -C argument. Both move operands and the complete command must round-trip.
  const savedRepo = restore.slice(prefix.length, -suffix.length).replaceAll(escapedApostrophe, "'");
  return registeredRestoreCommand(savedRepo, to, from) === restore ? savedRepo : null;
}

function pathRoot(path) {
  // win32.parse stops at the UNC namespace marker in an extended-length share path.
  const extendedShare = sep === '\\' && /^[\\/]{2}\?[\\/]UNC[\\/][^\\/]+[\\/][^\\/]+[\\/]?/i.exec(path);
  return extendedShare ? extendedShare[0] : parse(path).root;
}

function pathUsesDirectoryLink(path) {
  const start = pathRoot(path).length;
  const components = sep === '\\' ? /[^\\/]+/g : /[^/]+/g;
  // Inspect the original prefixes: a trailing separator dereferences a link, and '..' may traverse one.
  for (const component of path.slice(start).matchAll(components)) {
    const end = start + component.index + component[0].length;
    if (lstatSync(path.slice(0, end)).isSymbolicLink()) return true;
  }
  return false;
}

/** Legacy moves recorded the owning repository in their literal restore command. */
export function belongsToQuarantineRepo(record, repo) {
  const canonicalRepo = safeRealpath(repo);
  if (record.repo) return record.repo === canonicalRepo;
  const savedRepo = legacyRestoreRepo(record);
  if (savedRepo === null) return false;
  if (savedRepo === canonicalRepo) return true;
  if (!isAbsolute(savedRepo)) return savedRepo === repo;
  // Probe only Windows volumes/shares already identified by the caller or its physical repository.
  if (sep === '\\') {
    const volume = (path) =>
      pathRoot(toNamespacedPath(path))
        .replace(/[\\/]+$/, '')
        .toLowerCase();
    const savedVolume = volume(savedRepo);
    if (savedVolume !== volume(repo) && savedVolume !== volume(canonicalRepo)) return false;
  }
  if (safeRealpath(savedRepo) !== canonicalRepo) return false;
  try {
    // A directory link can be retargeted after the move. Corroborate its current identity with Git.
    if (!pathUsesDirectoryLink(savedRepo)) return true;
    const gitDir =
      record.pendingAction?.gitDir ??
      record.gitDir ??
      registeredGitDirectory(record.to) ??
      registeredGitDirectory(record.from);
    const mainGitDir = registeredGitDirectory(canonicalRepo);
    return typeof gitDir === 'string' && !!mainGitDir && dirname(gitDir) === join(mainGitDir, 'worktrees');
  } catch {
    return false;
  }
}

export function reconcileOwnerQuarantineAction(root, record, observe) {
  const lock = tryOwnerActionLock(root);
  if (!lock) return false;
  try {
    const current = readQuarantineRecords(root, { details: true, activeOnly: true, includePending: true }).get(
      record.to,
    );
    if (current?.txn !== record.txn || !current.pendingAction) return false;
    const state = observe(current);
    if (!state) return false;
    const { at: _intentAt, ...audit } = current.pendingAction;
    appendLedger(root, { ...audit, state, reconciled: true }, Date.now());
    return true;
  } finally {
    lock.close();
  }
}

function restoreRegisteredWorktree(repo, root, record, gitDir) {
  const { from: destination, to: source, notice } = record;
  if (lstatSync(destination, { throwIfNoEntry: false })) return false;
  if (process.platform !== 'win32' || statSync(source).dev === statSync(dirname(destination)).dev) {
    return git(repo, ['worktree', 'move', source, destination]).ok;
  }
  // The ledger path is inside the selected quarantine, and the recorded destination must be absent.
  const inside = relative(root, source);
  if (
    !inside ||
    isAbsolute(inside) ||
    inside.startsWith('..') ||
    pathUsesDirectoryLink(source) ||
    pathUsesDirectoryLink(dirname(destination)) ||
    existsSync(join(gitDir, 'locked')) ||
    existsSync(join(gitDir, 'modules'))
  )
    return false;

  const staging = mkdtempSync(join(dirname(destination), '.clowder-restore-'));
  const copy = join(staging, 'worktree');
  let published = false;
  let repairAttempted = false;
  try {
    cpSync(source, copy, {
      recursive: true,
      errorOnExist: true,
      force: false,
      verbatimSymlinks: true,
      preserveTimestamps: true,
    });
    if (lstatSync(destination, { throwIfNoEntry: false })) return false;
    // Publish the verified staging path with a same-volume rename.
    renameSync(copy, destination);
    published = true;
    const head = git(destination, ['rev-parse', 'HEAD']);
    if (!head.ok || head.out.trim() !== notice.head)
      throw new Error('restore HEAD does not match the quarantine receipt');
    repairAttempted = true;
    if (!git(repo, ['worktree', 'repair', destination]).ok) throw new Error('git worktree repair refused');
    const list = git(repo, ['worktree', 'list', '--porcelain', '-z']);
    const physicalDestination = safeRealpath(destination);
    const registered =
      list.ok &&
      list.out
        .split('\0')
        .some(
          (line) =>
            line.startsWith('worktree ') && safeRealpath(line.slice('worktree '.length)) === physicalDestination,
        );
    const status = git(destination, ['status', '--porcelain=v1', '--untracked-files=all']);
    if (!registered || registeredGitDirectory(destination) !== gitDir || !status.ok || status.out !== '') {
      throw new Error('restored worktree registration or state does not match HEAD');
    }
  } catch {
    if (repairAttempted) {
      // Keep the source present throughout validation so Git can restore its original registration.
      git(repo, ['worktree', 'repair', source]);
    }
    if (published) renameSync(destination, copy);
    return false;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  // Source cleanup occurs after the copied worktree is valid and Git owns its new path.
  rmSync(source, { recursive: true });
  return true;
}

/** A completed account-owned move grants one reversible or individually confirmed registered action. */
export async function actOnRegisteredQuarantine({ repo, root, record, userId, action, validate }) {
  const lock = tryOwnerActionLock(root);
  if (!lock) return { reason: 'item-busy' };
  try {
    const current = readQuarantineRecords(root, { details: true, activeOnly: true }).get(record.to);
    if (current?.txn !== record.txn || current.notice?.userId !== userId) return { reason: 'item-unavailable' };
    const permission = await validate();
    if (permission.reason) return permission;
    const head = git(record.to, ['rev-parse', 'HEAD']);
    if (!head.ok || head.out.trim() !== current.notice.head) return { reason: 'item-unavailable' };
    const gitDir = registeredGitDirectory(record.to);
    if (!gitDir || (current.gitDir && current.gitDir !== gitDir)) return { reason: 'item-unavailable' };
    const audit = {
      action,
      txn: record.txn,
      attemptId: randomUUID(),
      userId,
      from: record.from,
      to: record.to,
      gitDir,
    };
    appendLedger(root, { ...audit, state: 'pending' }, Date.now());
    if (action === 'purge') {
      let reason;
      try {
        if (riskNotes(record.to) !== '') reason = 'preserved-git-state';
        else verifyOriginalsState(permission.originals);
      } catch {
        reason = 'original-state-changed';
      }
      if (reason) {
        appendLedger(root, { ...audit, state: 'aborted', reason }, Date.now());
        return { reason };
      }
    }
    let succeeded = false;
    try {
      succeeded =
        action === 'restore'
          ? restoreRegisteredWorktree(repo, root, current, gitDir)
          : git(repo, ['worktree', 'remove', record.to]).ok;
    } catch {
      // A filesystem or Git failure must not create a completed restore receipt.
    }
    appendLedger(root, { ...audit, state: succeeded ? 'done' : 'aborted' }, Date.now());
    return succeeded ? { state: action === 'restore' ? 'restored' : 'purged' } : { reason: 'git-refused' };
  } finally {
    lock.close();
  }
}
