/** A metadata fence over the paths known before the last process observation. */
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isRebuildableWorktreePath } from './worktree-release-archive.mjs';

function stamp(path) {
  const st = lstatSync(path, { bigint: true });
  // Reading/hashing changes atime. Inode, mode, size and nanosecond change times
  // detect replacement, rewriting (even with restored mtime) and namespace edits.
  return [st.dev, st.ino, st.mode, st.size, st.mtimeNs, st.ctimeNs].join(':');
}

export function captureOriginalsState(entry, manifest) {
  const paths = [];
  function directories(relative = '') {
    const path = join(entry.path, relative);
    if (!lstatSync(path).isDirectory()) throw new Error('original directory changed before removal');
    paths.push([path, stamp(path)]);
    for (const child of readdirSync(path, { withFileTypes: true })) {
      const next = join(relative, child.name);
      if (child.isDirectory() && child.name !== '.git' && !isRebuildableWorktreePath(`${next}/`)) directories(next);
    }
  }
  // Capture even empty directories: a new ignored file can otherwise appear in
  // a pre-existing subdirectory without changing any known original's parent.
  directories();
  for (const original of manifest.originals) {
    const path = join(entry.path, original.path);
    paths.push([path, stamp(path)]);
  }
  return paths;
}

export function verifyOriginalsState(paths) {
  // No discovery, subprocess, content read or hash here. Cost is one lstat per
  // previously captured path, independent of the byte volume of the originals.
  for (const [path, expected] of paths) {
    let actual;
    try {
      actual = stamp(path);
    } catch {
      throw new Error('original state changed before removal');
    }
    if (actual !== expected) throw new Error('original state changed before removal');
  }
}
