/** Explicit owner finish removes a checkout after a verified original-only archive. */
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, rmdirSync, statfsSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { parseWorktreePorcelain } from './worktree-reaper-core.mjs';
import { git, safeRealpath } from './worktree-reaper-probes.mjs';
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

function outsideCheckout(root, realRoot, path) {
  const target = safeRealpath(resolve(path));
  const within = relative(realRoot, target);
  return !within || isAbsolute(within) || within === '..' || within.startsWith(`..${sep}`);
}

/**
 * Refuse before archiving or removing when a dependency link resolves outside the checkout.
 * Literal `lstat` entries are inspected; the external target itself is never traversed.
 */
export function requireNoExternalDependencyLinks(root) {
  const realRoot = safeRealpath(root);
  const stack = [root];
  let seen = 0;
  const inspectLink = (path) => {
    if (!relative(root, path).split(sep).includes('node_modules')) return;
    // A link to the checkout root itself is outside the checkout for this guard (fail-closed).
    if (outsideCheckout(root, realRoot, resolve(dirname(path), readlinkSync(path))))
      throw new Error('dependency link outside the checkout; unlink it or retain');
  };
  const entries = (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true });
    } catch {
      throw new Error('dependency link inventory unknown');
    }
  };
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of entries(dir)) {
      const path = join(dir, entry.name);
      let link = entry.isSymbolicLink();
      if (!link && entry.isDirectory()) {
        // Windows junctions can be reported as directories; lstat is authoritative.
        try {
          link = lstatSync(path).isSymbolicLink();
        } catch {
          throw new Error('dependency link inventory unknown');
        }
      }
      if (link) {
        if (++seen > 50000) throw new Error('dependency link inventory unknown');
        inspectLink(path);
      } else if (entry.isDirectory()) {
        // Directory entries only: the scan does not walk regular files.
        if (++seen > 50000) throw new Error('dependency link inventory unknown');
        stack.push(path);
      }
    }
  }
}

/** Git for Windows can leave a dangling pnpm junction after successfully unregistering the checkout. */
function removeDanglingDependencyDirectories(root) {
  const directories = [];
  function inspect(dir) {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const entry = lstatSync(path);
      if (entry.isSymbolicLink()) {
        const target = safeRealpath(resolve(dir, readlinkSync(path)));
        const within = relative(root, target);
        if (
          !relative(root, path).split(sep).includes('node_modules') ||
          !within ||
          isAbsolute(within) ||
          within === '..' ||
          within.startsWith(`..${sep}`) ||
          existsSync(target)
        )
          throw new Error('unexpected link remains after removing disposable worktree');
        directories.push(path);
      } else if (entry.isDirectory()) inspect(path);
      else throw new Error('unexpected file remains after removing disposable worktree');
    }
    directories.push(dir);
  }
  if (!lstatSync(root).isDirectory()) throw new Error('disposable root changed during removal');
  inspect(root);
  for (const dir of directories) rmdirSync(dir);
}

export function removeFinishedWorktree({ repo, root, entry, validate, actor, authorizationRef, clock = Date.now }) {
  if (typeof actor !== 'string' || !actor.trim() || typeof authorizationRef !== 'string' || !authorizationRef.trim())
    throw new Error('release actor and authorization source required');
  requireNoExternalDependencyLinks(entry.path);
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
    const archive = createReleaseArchive({ repo, entry, archivePath, txn });
    manifest = archive.manifest;
    const { manifestSha256 } = archive;
    verifyReleaseArchive(archivePath, manifestSha256, repo);
    validate();
    verifySourceOriginals(entry, manifest);
    const before = freeBytes(dirname(entry.path));
    // Refresh observations after hashing, immediately before the destructive boundary.
    validate();
    if (automatic) append(root, { ...base, state: 'pending', phase: 'removing', manifestSha256 }, clock());
    phase = 'removing';
    const longPaths = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];
    const result = git(repo, [...longPaths, 'worktree', 'remove', entry.path]);
    if (result.ok && longPaths.length && entry.lifecycle?.policy === 'disposable' && existsSync(entry.path))
      removeDanglingDependencyDirectories(entry.path);
    if (!result.ok || existsSync(entry.path)) throw new Error('git worktree remove refused');
    const after = freeBytes(dirname(entry.path));
    done = { ...base, state: 'done', manifestSha256, diskFreeBytesBefore: before, diskFreeBytesAfter: after };
    append(root, done, clock());
  } catch (cause) {
    if (automatic && existsSync(entry.path)) {
      try {
        // Git can fail after partially removing a tree. Keep the sole recovery copy in that case.
        if (phase === 'removing') verifySourceOriginals(entry, manifest);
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

/** The latest matched pending/done pair; later attempts or quarantine invalidate an older release. */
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
      r.state === 'done' &&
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
    manifest.mergedPr !== r.mergedPr
  )
    throw new Error('release archive receipt mismatch');
  return {
    state: 'released',
    storageDisposition: 'removed',
    path,
    owner,
    sourceRef,
    head: r.head,
    ...(r.mergedAt ? { mergedAt: r.mergedAt } : {}),
    ...(r.mergedPr ? { mergedPr: r.mergedPr } : {}),
    archivePath: r.archivePath,
    restore: r.restore,
    diskFreeBytesBefore: r.diskFreeBytesBefore,
    diskFreeBytesAfter: r.diskFreeBytesAfter,
  };
}
