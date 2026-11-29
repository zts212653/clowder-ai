// What this checkout holds that the ref lacks, for the uncommitted docs census
// (doc-sync-uncommitted.mjs): every docs/**/*.md copy (working file, staged, conflicted
// stages, local commits) that differs from the ref, with author hints read from that copy, and
// the evidence that settles a recorded doc. Read-only: it never touches the index or files.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SIGNATURE_RE = /\[[^[\]\n]{1,40}\/[^[\]\n]{1,60}?\s*🐾\]/gu;
const FRONTMATTER_OWNER_RE = /^(?:owner|author|description_author):\s*(.+)$/m;

// `git status --porcelain=v1 -z` entries; renames carry the old path in the next field.
export function parsePorcelainZ(text) {
  const parts = String(text ?? '').split('\0');
  const entries = [];
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i];
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    if (xy[0] === 'R' || xy[0] === 'C') i += 1;
    entries.push({ xy, path: entry.slice(3) });
  }
  return entries;
}

// Keep a doc while any layer can still hold content; drop only plain or staged deletions.
export function isCensusPath(entry) {
  return /^docs\/.+\.md$/.test(entry.path) && !/^[ D][ D]$/.test(entry.xy);
}

// Which local versions of a doc are not on the ref. Layers: the working file, the staged copy
// (only when something is staged: an index equal to a lagging local HEAD proves nothing), and a
// local commit the ref doesn't have. Empty means everything local is already on the ref.
export function unpublishedLayers(layers, refBlob) {
  return layers.filter((layer) => layer.blob && layer.blob !== refBlob);
}

// Author hints from the file itself: last cat signature, frontmatter owner, delivery message.
export function authorHints(text) {
  const signatures = String(text ?? '').match(SIGNATURE_RE) ?? [];
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(String(text ?? ''))?.[1] ?? '';
  const field = (re) =>
    re
      .exec(frontmatter)?.[1]
      ?.trim()
      .replace(/^["']|["']$/g, '') || null;
  return {
    signature: signatures.at(-1) ?? null,
    frontmatterOwner: field(FRONTMATTER_OWNER_RE),
    // where it was delivered: the place to see whether the author said it was committed
    sourceMessage: field(/^source_message:\s*(.+)$/m),
    sourceThread: field(/^source_thread:\s*(.+)$/m),
  };
}

// Commit header for the log walks. The sha and subject matter: a merged PR is committed under the
// shared GitHub account, so the author name alone points at You, not at the cat who wrote it.
const LOG_FORMAT = '--format=@@COMMIT %ct %H %an%x09%s';
const NO_COMMIT = { atMs: 0, sha: null, author: null, subject: '' };

function commitHeader(line) {
  const [head, subject = ''] = line.slice(9).split('\t');
  const [at, sha, ...name] = head.trim().split(' ');
  return { atMs: Number(at) * 1000, sha: sha || null, author: name.join(' ') || null, subject };
}

// `git log LOG_FORMAT --raw --no-abbrev --no-renames` (newest first) -> per path: every blob id
// it had, which commit last replaced each blob on the ref, and the newest commit.
export function parseRawLog(text) {
  const byPath = new Map();
  let commit = NO_COMMIT;
  for (const line of String(text ?? '').split('\n')) {
    if (line.startsWith('@@COMMIT ')) {
      commit = commitHeader(line);
      continue;
    }
    const match = /^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) [A-Z]+\t(.+)$/.exec(line);
    if (!match) continue;
    const [, oldBlob, newBlob, path] = match;
    if (!byPath.has(path)) {
      byPath.set(path, { blobs: new Set(), lastCommitter: commit.author, lastCommit: commit, replacedBy: new Map() });
    }
    const record = byPath.get(path);
    record.blobs.add(oldBlob).add(newBlob);
    const seen = record.replacedBy.get(oldBlob);
    if (oldBlob !== newBlob && (!seen || seen.atMs < commit.atMs)) record.replacedBy.set(oldBlob, commit);
  }
  return byPath;
}

// `git log <ref>..HEAD LOG_FORMAT --name-only` -> per path its newest local-only commit.
export function parseNameOnlyLog(text) {
  const byPath = new Map();
  let commit = NO_COMMIT;
  for (const line of String(text ?? '').split('\n')) {
    if (line.startsWith('@@COMMIT ')) commit = commitHeader(line);
    else if (line.trim() && !byPath.has(line)) byPath.set(line, commit);
  }
  return byPath;
}

function refBlobs(run, ref, paths) {
  const blobs = new Map();
  for (const record of run('git', ['ls-tree', '-z', ref, '--', ...paths]).split('\0')) {
    const match = /^\d+ blob ([0-9a-f]+)\t(.+)$/s.exec(record);
    if (match) blobs.set(match[2], match[1]);
  }
  return blobs;
}

// One walk for all paths (a per-file `--find-object` took ~10s each on the shared checkout).
function pathHistory(run, ref, paths) {
  if (paths.length === 0) return new Map();
  const args = ['-c', 'core.quotePath=false', 'log', ref, '--since=180.days', LOG_FORMAT];
  return parseRawLog(run('git', [...args, '--raw', '--no-abbrev', '--no-renames', '--', ...paths]));
}

// Every docs/**/*.md that git status lists, plus docs that local commits changed and the ref
// lacks (the working tree is clean then, so git status alone misses them). Local changes are
// found by comparing trees from the merge base, so a doc added in a merge commit counts too;
// `log --name-only` shows no files for merges, and diffing each merge parent would list the
// main-side files a merge brought in as local.
function censusEntries(run, ref) {
  const entries = new Map();
  const status = run('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', 'docs']);
  for (const entry of parsePorcelainZ(status).filter(isCensusPath))
    entries.set(entry.path, { path: entry.path, xy: entry.xy });
  const changed = run('git', ['diff', '--name-only', '-z', '--no-renames', `${ref}...HEAD`, '--', 'docs'])
    .split('\0')
    .filter((path) => /^docs\/.+\.md$/.test(path));
  if (changed.length === 0) return [...entries.values()];
  const args = ['-c', 'core.quotePath=false', 'log', `${ref}..HEAD`, LOG_FORMAT, '--diff-merges=first-parent'];
  const commits = parseNameOnlyLog(run('git', [...args, '--name-only', '--', ...changed]));
  for (const path of changed) {
    const localCommit = commits.get(path) ?? { ...NO_COMMIT, atMs: Number.NaN };
    entries.set(path, { path, xy: entries.get(path)?.xy ?? '  ', localCommit });
  }
  return [...entries.values()];
}

// Stage 0 is the staged copy; stages 1-3 (base, ours, theirs) are an unfinished merge.
export function parseIndexZ(text) {
  const staged = new Map();
  const unmerged = new Map();
  for (const record of String(text ?? '').split('\0')) {
    const match = /^\d+ ([0-9a-f]+) ([0-3])\t(.+)$/s.exec(record);
    if (!match) continue;
    const [, blob, stage, path] = match;
    if (stage === '0') staged.set(path, blob);
    else unmerged.set(path, { ...unmerged.get(path), [stage]: blob });
  }
  return { staged, unmerged };
}

function layersOf(repoRoot, entry, blobs, refBlob) {
  // the working file is its own layer only when git status lists the path
  const listed = entry.xy !== '  ' && existsSync(join(repoRoot, entry.path));
  const staged = entry.xy[0] !== ' ' && entry.xy[0] !== '?';
  // a conflicted doc stays open while any stage holds content the ref lacks; ours first
  const stages = blobs.index.unmerged.get(entry.path) ?? {};
  const conflicted = [stages[2], stages[3], stages[1]].find((blob) => blob && blob !== refBlob) ?? null;
  return [
    { name: entry.xy === '??' ? 'untracked' : 'modified', blob: listed ? blobs.working.get(entry.path) : null },
    { name: 'staged', blob: staged ? blobs.index.staged.get(entry.path) : null },
    { name: 'conflicted', blob: conflicted },
    { name: 'local-commit', blob: entry.localCommit ? blobs.head.get(entry.path) : null },
  ];
}

// Unpublished since the earlier of the last write and the local commit; a staged copy with
// neither (working file deleted) counts as old, so it is listed at once.
function unpublishedSince(writtenMs, committedMs) {
  const times = [writtenMs, committedMs].filter((t) => Number.isFinite(t));
  return times.length ? Math.min(...times) : 0;
}

const WORKING_LAYERS = new Set(['untracked', 'modified']);

// Author hints come from each unpublished copy itself, never from a published one on disk; when
// the copies disagree, every other copy's hints are kept with its name.
function copyHints(run, repoRoot, entry, open) {
  const seen = new Map();
  for (const layer of open) {
    if (seen.has(layer.blob)) continue;
    const text = WORKING_LAYERS.has(layer.name)
      ? readFileSync(join(repoRoot, entry.path), 'utf8')
      : run('git', ['cat-file', 'blob', layer.blob]);
    seen.set(layer.blob, { layer: layer.name, ...authorHints(text) });
  }
  const [first, ...rest] = [...seen.values()];
  const { layer: _layer, ...hints } = first;
  const same = (other) =>
    ['signature', 'frontmatterOwner', 'sourceMessage', 'sourceThread'].every((k) => other[k] === hints[k]);
  const others = rest.filter((other) => !same(other));
  return { ...hints, ...(others.length ? { otherCopies: others } : {}) };
}

function describe(run, repoRoot, entry, open, history) {
  const abs = join(repoRoot, entry.path);
  const onDisk = existsSync(abs);
  const kind = open[0].name;
  const record = history.get(entry.path);
  // per layer: the disk can hold an old main version while the staged copy is a new draft, and
  // restoring both from main would drop that draft
  const olderMain = open.flatMap((layer) => {
    const replaced = record?.replacedBy.get(layer.blob);
    return replaced
      ? [{ layer: layer.name, by: replaced.author, atMs: replaced.atMs, sha: replaced.sha, subject: replaced.subject }]
      : [];
  });
  const last = kind === 'local-commit' ? entry.localCommit : record?.lastCommit;
  return {
    path: entry.path,
    kind,
    layers: open.map((layer) => layer.name),
    blobs: [...new Set(open.map((layer) => layer.blob))],
    mtimeMs: unpublishedSince(onDisk ? statSync(abs).mtimeMs : null, entry.localCommit?.atMs),
    ...copyHints(run, repoRoot, entry, open),
    lastCommitter: last?.author ?? null,
    ...(last?.sha ? { lastCommit: { sha: last.sha, subject: last.subject } } : {}),
    ...(olderMain.length ? { matchesOlderMain: olderMain } : {}),
  };
}

// published: every local version equals the ref. Bytes equal to an older ref version are still
// listed: a lagging copy and a deliberate revert look the same to git (the shared:sync rule,
// #6535); the hint names who replaced that version, to ask.
export function collectFiles(run, repoRoot, ref) {
  const entries = censusEntries(run, ref);
  if (entries.length === 0) return [];
  const paths = entries.map((entry) => entry.path);
  const present = paths.filter((path) => existsSync(join(repoRoot, path)));
  const hashed = present.length
    ? run('git', ['hash-object', '--', ...present])
        .trim()
        .split('\n')
    : [];
  const blobs = {
    working: new Map(present.map((path, i) => [path, hashed[i]])),
    index: parseIndexZ(run('git', ['ls-files', '-s', '-z', '--', ...paths])),
    head: refBlobs(run, 'HEAD', paths),
  };
  const onRef = refBlobs(run, ref, paths);
  const open = new Map(
    entries.map((entry) => {
      const refBlob = onRef.get(entry.path);
      return [entry.path, unpublishedLayers(layersOf(repoRoot, entry, blobs, refBlob), refBlob)];
    }),
  );
  const history = pathHistory(
    run,
    ref,
    paths.filter((path) => onRef.has(path) && open.get(path).length > 0),
  );
  return entries
    .filter((entry) => open.get(entry.path).length > 0)
    .map((entry) => describe(run, repoRoot, entry, open.get(entry.path), history));
}

// A recorded doc that is no longer unpublished settles against the ref only with evidence:
// 'published' when the ref holds the content we recorded; 'matches-main' when the file on disk
// is now exactly the ref's (edited before publishing, or put back to main), reported once so
// the duty cat sees the recorded version did not reach main. The same path with some other
// version proves nothing, and neither does the index of a deleted tracked file.
export function settledOnRef(run, repoRoot, ref, missing, recorded) {
  if (missing.length === 0) return new Map();
  const onRef = refBlobs(run, ref, missing);
  const candidates = missing.filter((path) => onRef.has(path));
  if (candidates.length === 0) return new Map();
  const present = candidates.filter((path) => existsSync(join(repoRoot, path)));
  const hashed = present.length
    ? run('git', ['hash-object', '--', ...present])
        .trim()
        .split('\n')
    : [];
  const disk = new Map(present.map((path, i) => [path, hashed[i]]));
  const settled = new Map();
  for (const path of candidates) {
    const blob = onRef.get(path);
    if ((recorded[path]?.blobs ?? []).includes(blob)) settled.set(path, 'published');
    else if (disk.get(path) === blob) settled.set(path, 'matches-main');
  }
  return settled;
}
