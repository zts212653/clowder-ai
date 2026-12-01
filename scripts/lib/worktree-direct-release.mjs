/** Explicit owner finish removes a checkout after a verified original-only archive. */
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, rmdirSync, statfsSync } from 'node:fs';
import { dirname, join, normalize, sep } from 'node:path';
import { captureOriginalsState, verifyOriginalsState } from './worktree-original-state.mjs';
import { OWNER_CANCELLATION_FIELDS, ownerCancellationFields } from './worktree-owner-cancellation.mjs';
import { parseWorktreePorcelain } from './worktree-reaper-core.mjs';
import { git } from './worktree-reaper-probes.mjs';
import {
  createReleaseArchive,
  RELEASE_ARCHIVES,
  releaseRestoreCommand,
  verifyReleaseArchive,
  verifySourceOriginals,
} from './worktree-release-archive.mjs';
import { appendRelease as append, discardReleaseArchive } from './worktree-release-transactions.mjs';

function freeBytes(path) {
  const st = statfsSync(path);
  return st.bavail * st.bsize;
}

export function removeFinishedWorktree({
  repo,
  root,
  entry,
  validate,
  actor,
  authorizationRef,
  coldSocketPath,
  clock = Date.now,
}) {
  if (typeof actor !== 'string' || !actor.trim() || typeof authorizationRef !== 'string' || !authorizationRef.trim())
    throw new Error('release actor and authorization source required');
  const txn = randomUUID();
  const archivePath = join(dirname(root), RELEASE_ARCHIVES, txn);
  const restore = releaseRestoreCommand(repo, entry, archivePath);
  const automatic = actor === 'worktree-lifecycle';
  const st = automatic ? lstatSync(entry.path) : null;
  const base = {
    repo,
    action: 'release',
    txn,
    from: entry.originalPath ?? entry.path,
    removedPath: entry.path,
    archivePath,
    owner: entry.lifecycle.owner,
    performedBy: actor,
    authorizationRef,
    sourceRef: entry.finishSourceRef,
    head: entry.head,
    ...(entry.lifecycle.origin ? { origin: entry.lifecycle.origin } : {}),
    ...(entry.mergedAt ? { mergedAt: entry.mergedAt } : {}),
    ...(entry.mergedPr ? { mergedPr: entry.mergedPr } : {}),
    ...ownerCancellationFields(entry),
    restore,
    ...(automatic
      ? { processPid: process.pid, sourceIdentity: { dev: st.dev, ino: st.ino }, lifecycle: entry.lifecycle }
      : {}),
  };
  let phase = 'preserving';
  append(root, { ...base, state: 'pending', ...(automatic ? { phase } : {}) }, clock());
  let done;
  let manifest;
  try {
    const archive = createReleaseArchive({ repo, entry, archivePath, txn, coldSocketPath });
    manifest = archive.manifest;
    const { manifestSha256 } = archive;
    verifyReleaseArchive(archivePath, manifestSha256, repo);
    validate();
    const originalsState = captureOriginalsState(entry, manifest);
    verifySourceOriginals(entry, manifest);
    const before = freeBytes(dirname(entry.path));
    // Refresh observations after hashing, immediately before the destructive boundary.
    validate();
    // Fence changes during the last observation without reopening full disk I/O.
    verifyOriginalsState(originalsState);
    if (automatic) append(root, { ...base, state: 'pending', phase: 'removing', manifestSha256 }, clock());
    phase = 'removing';
    const result = git(repo, ['worktree', 'remove', entry.path]);
    if (!result.ok || existsSync(entry.path)) throw new Error('git worktree remove refused');
    const after = freeBytes(dirname(entry.path));
    done = { ...base, state: 'done', manifestSha256, diskFreeBytesBefore: before, diskFreeBytesAfter: after };
    append(root, done, clock());
  } catch (cause) {
    if (automatic && existsSync(entry.path)) {
      try {
        // Validation or Git can race with disappearing originals. Keep their sole
        // recovery copy whenever a completed manifest no longer matches the source.
        if (manifest) verifySourceOriginals(entry, manifest);
        discardReleaseArchive(root, base);
        append(root, { ...base, state: 'aborted', reason: `${cause.message}; automatic retry paused` }, clock());
      } catch (cleanup) {
        append(
          root,
          { ...base, state: 'interrupted', reason: `${cause.message}; ${cleanup.message}; automatic retry paused` },
          clock(),
        );
      }
    }
    const status = existsSync(entry.path)
      ? 'worktree release incomplete'
      : 'working copy removed but release completion failed';
    const error = new Error(`${status}: txn=${txn}; ${cause.message}`, { cause });
    error.recovery = { state: 'pending', txn, archivePath, restore };
    throw error;
  }
  if (entry.path.startsWith(`${root}${sep}`)) {
    try {
      rmdirSync(dirname(entry.path));
    } catch {}
  }
  return done;
}

/** The latest matched pending/completion pair; later attempts or quarantine invalidate an older release. */
export function completedDirectRelease({ repo, root, path }) {
  let lines;
  try {
    lines = readFileSync(join(root, 'ledger.jsonl'), 'utf8').split('\n');
  } catch {
    return null;
  }
  const records = new Map();
  for (const line of lines) {
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r.from !== path) continue;
    if (r.action === 'quarantine') {
      records.delete(path);
      continue;
    }
    if (r.action !== 'release' || (r.repo !== undefined && r.repo !== repo)) continue;
    const previous = records.get(r.from);
    if (r.state === 'pending') records.set(r.from, { pending: r, done: null });
    else if (
      (r.state === 'done' || (r.state === 'reconciled-removed' && r.performedBy === 'worktree-lifecycle')) &&
      previous?.pending.txn === r.txn &&
      previous.done === null &&
      [
        'archivePath',
        'removedPath',
        'owner',
        'performedBy',
        'authorizationRef',
        'sourceRef',
        'head',
        'restore',
        'mergedAt',
        'mergedPr',
        ...OWNER_CANCELLATION_FIELDS,
      ].every((key) => previous.pending[key] === r[key]) &&
      JSON.stringify(previous.pending.origin) === JSON.stringify(r.origin) &&
      Number.isFinite(Date.parse(r.at)) &&
      Date.parse(r.at) >= Date.parse(previous.pending.at)
    )
      records.set(r.from, { ...previous, done: r });
    else records.delete(r.from);
  }
  return records.get(path)?.done ?? null;
}

function present(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

export function directReleaseReceipt({ repo, root, path, owner, sourceRef }) {
  const r = completedDirectRelease({ repo, root, path });
  if (!r || r.owner !== owner || r.sourceRef !== sourceRef || present(path) || present(r.removedPath)) return null;
  const registration = git(repo, ['worktree', 'list', '--porcelain']);
  if (
    !registration.ok ||
    parseWorktreePorcelain(registration.out).some((row) => [path, r.removedPath].includes(normalize(row.path)))
  )
    return null;
  const archiveRoot = join(dirname(root), RELEASE_ARCHIVES);
  if (dirname(r.archivePath) !== archiveRoot) throw new Error('release archive outside archive root');
  const manifest = verifyReleaseArchive(r.archivePath, r.manifestSha256, repo);
  if (
    manifest.repo !== repo ||
    manifest.path !== path ||
    manifest.removedPath !== r.removedPath ||
    manifest.head !== r.head ||
    manifest.owner !== owner ||
    manifest.sourceRef !== sourceRef ||
    manifest.mergedAt !== r.mergedAt ||
    manifest.mergedPr !== r.mergedPr ||
    OWNER_CANCELLATION_FIELDS.some((key) => manifest[key] !== r[key]) ||
    (r.disposition === 'abandoned' && JSON.stringify(manifest.origin) !== JSON.stringify(r.origin))
  )
    throw new Error('release archive receipt mismatch');
  return {
    state: 'released',
    storageDisposition: 'removed',
    path,
    owner,
    sourceRef,
    head: r.head,
    ...(r.state === 'reconciled-removed' ? { completionState: r.state } : {}),
    ...(r.mergedAt ? { mergedAt: r.mergedAt } : {}),
    ...(r.mergedPr ? { mergedPr: r.mergedPr } : {}),
    ...ownerCancellationFields(r),
    ...(r.disposition === 'abandoned' ? { origin: r.origin } : {}),
    archivePath: r.archivePath,
    restore: r.restore,
    diskFreeBytesBefore: r.diskFreeBytesBefore,
    diskFreeBytesAfter: r.diskFreeBytesAfter,
  };
}
