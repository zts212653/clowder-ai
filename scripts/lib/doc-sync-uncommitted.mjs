// Uncommitted docs census for the daily doc guard (docs/ops/daily-doc-sync.md).
// Lists docs/**/*.md in this checkout that someone wrote but never published, so the duty
// cat can find the author. Compared with the ref (origin/main), not with local HEAD: a shared
// checkout's HEAD often lags, and a file equal to the ref version is already published.
// State lives in .cat-cafe/doc-sync/uncommitted.json (gitignored, per checkout).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { collectFiles, settledOnRef } from './doc-sync-checkout.mjs';

export const CENSUS_STATE = '.cat-cafe/doc-sync/uncommitted.json';
const HOUR_MS = 3600000;

// Carry state forward. `files` = every really unpublished doc (any age); only those older than
// the threshold enter the state, with the blobs of its unpublished copies. An entry is settled
// only when the ref settles it (`onRef`: path -> 'published' when the ref holds the recorded
// content, 'matches-main' when the copy here now equals the ref), or when its owner was found and the
// file is gone (moved to private/ or dropped). A file that vanished with nobody asked stays
// listed as `gone`, so nothing leaves the books unseen; an older version of the same path on
// the ref does not count as published.
function withBlobs(entry, file) {
  return file.blobs ? { ...entry, blobs: file.blobs } : entry;
}

export function nextCensus(prevState, files, nowIso, thresholdHours, onRef = new Map()) {
  const now = Date.parse(nowIso);
  const days = (ms) => Math.floor((now - ms) / (24 * HOUR_MS));
  const byPath = new Map(files.map((file) => [file.path, file]));
  const state = {};
  const resolved = [];
  const gone = [];
  for (const [path, entry] of Object.entries(prevState?.files ?? {})) {
    if (byPath.has(path)) state[path] = withBlobs(entry, byPath.get(path));
    else if (onRef.has(path)) resolved.push({ path, ...entry, reason: onRef.get(path) });
    else if (entry.owner) resolved.push({ path, ...entry, reason: 'removed' });
    else {
      state[path] = entry;
      gone.push({ path, kind: 'gone', ageDays: days(Date.parse(entry.firstSeenAt)), isNew: false });
    }
  }
  const added = new Set();
  for (const file of files) {
    if (state[file.path] || now - file.mtimeMs < thresholdHours * HOUR_MS) continue;
    state[file.path] = withBlobs({ firstSeenAt: nowIso, kind: file.kind }, file);
    added.add(file.path);
  }
  const needsOwner = files
    .filter((file) => state[file.path] && !state[file.path].owner)
    .map((file) => ({ ...file, ageDays: days(file.mtimeMs), isNew: added.has(file.path) }))
    .concat(gone);
  const tracked = Object.values(state);
  return {
    state: { files: state },
    report: {
      thresholdHours,
      open: tracked.length,
      owned: tracked.filter((entry) => entry.owner && entry.owner !== 'unowned').length,
      unowned: tracked.filter((entry) => entry.owner === 'unowned').length,
      added: added.size,
      needsOwner,
      resolved,
    },
  };
}

function readState(repoRoot) {
  const path = join(repoRoot, CENSUS_STATE);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { files: {} };
}

function writeState(repoRoot, state) {
  const path = join(repoRoot, CENSUS_STATE);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
}

export function uncommittedCensus({ run, repoRoot, ref, nowMs, thresholdHours = 24, write = false }) {
  const prev = readState(repoRoot);
  const files = collectFiles(run, repoRoot, ref);
  const present = new Set(files.map((file) => file.path));
  const missing = Object.keys(prev.files ?? {}).filter((path) => !present.has(path));
  const onRef = settledOnRef(run, repoRoot, ref, missing, prev.files ?? {});
  const next = nextCensus(prev, files, new Date(nowMs).toISOString(), thresholdHours, onRef);
  if (write) writeState(repoRoot, next.state);
  return next.report;
}

export function markUncommitted({ repoRoot, path, owner, note }) {
  const state = readState(repoRoot);
  const entry = state.files?.[path];
  if (!entry) throw new Error(`${path} is not in ${CENSUS_STATE}; run with --update-ledger first`);
  state.files[path] = { ...entry, owner, note: note?.trim() || undefined, markedAt: new Date().toISOString() };
  writeState(repoRoot, state);
  return state.files[path];
}

function censusLine(file) {
  if (file.kind === 'gone') {
    return `- ${file.path} gone from this checkout, never reached main (main lacks the recorded version; first seen ${file.ageDays}d ago) -- was it moved to private/ or dropped?`;
  }
  const hints = [
    ...fileHints(file),
    ...(file.otherCopies ?? []).map((copy) => `${copy.layer} copy: ${fileHints(copy).join(', ') || 'no author hint'}`),
    file.lastCommitter &&
      `${file.kind === 'local-commit' ? 'committed locally' : 'last commit'}: ${commitLabel({ ...file.lastCommit, author: file.lastCommitter })}`,
    ...(file.matchesOlderMain ?? []).map(
      (older) =>
        `${older.layer}: same bytes as an older main version, replaced by ${commitLabel({ ...older, author: older.by })} on ${new Date(older.atMs).toISOString().slice(0, 10)}: revert or old copy?`,
    ),
  ].filter(Boolean);
  const tag = file.isNew ? ' [new]' : '';
  const where = file.layers?.join('+') ?? file.kind;
  return `- ${file.path}${tag} ${where}, ${file.ageDays}d -- ${hints.join('; ') || 'no author hint'}`;
}

function fileHints(hints) {
  const delivered = hints.sourceMessage && `delivered in ${hints.sourceThread ?? '?'}#${hints.sourceMessage}`;
  return [hints.signature, hints.frontmatterOwner && `owner: ${hints.frontmatterOwner}`, delivered].filter(Boolean);
}

function commitLabel({ sha, subject, author }) {
  const title = subject && subject.length > 60 ? `${subject.slice(0, 57)}...` : subject;
  return [sha?.slice(0, 10), title && `"${title}"`, author && `(${author})`].filter(Boolean).join(' ');
}

export function renderCensus(census) {
  if (!census) return [];
  const lines = [
    '',
    `## Unpublished docs in this checkout (older than ${census.thresholdHours}h)`,
    `Open ${census.open} (owner known ${census.owned}, no owner found ${census.unowned}); new today ${census.added}; ` +
      `settled since last scan ${census.resolved.length}.`,
  ];
  for (const file of census.needsOwner) lines.push(censusLine(file));
  for (const entry of census.resolved) {
    const what = {
      published: 'now on main',
      'matches-main': 'now matches main, but main does not have the recorded version',
      removed: 'removed before reaching main',
    }[entry.reason];
    lines.push(`- ${entry.path} ${what} (owner ${entry.owner ?? 'unmarked'})`);
  }
  return lines;
}
