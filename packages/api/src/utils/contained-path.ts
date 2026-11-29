import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

function contains(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix === '' || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`));
}

/** Inspect components with lstat: existsSync would miss a dangling link that SQLite can follow on creation. */
export function assertContainedPath(path: string, roots: readonly string[], allowLinks = false): string {
  if (!isAbsolute(path) || resolve(path) !== path || !roots.some((root) => contains(root, path))) {
    throw new Error(`Named Alpha path is outside its admitted roots: ${path}`);
  }
  let cursor = parse(path).root;
  for (const part of path.slice(cursor.length).split(sep).filter(Boolean)) {
    cursor = join(cursor, part);
    const stat = lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      if (!allowLinks) throw new Error(`Named Alpha writable path contains a symbolic link: ${cursor}`);
      // realpath throws for dangling files AND dangling directories. Never read their targets.
      const physical = realpathSync(cursor);
      if (!roots.some((root) => contains(root, physical))) {
        throw new Error(`Named Alpha input link escapes its admitted roots: ${cursor}`);
      }
    }
  }
  return path;
}

/** Check descendants too: scanners can follow a regular-looking directory's linked Markdown/children. */
export function assertContainedInputTree(path: string, roots: readonly string[]): void {
  const visited = new Set<string>();
  const inspect = (entry: string): void => {
    assertContainedPath(entry, roots, true);
    if (!lstatSync(entry, { throwIfNoEntry: false })) return;
    const physical = realpathSync(entry);
    if (visited.has(physical)) return;
    visited.add(physical);
    const stat = lstatSync(physical);
    if (stat.isDirectory()) {
      for (const name of readdirSync(physical)) inspect(join(physical, name));
    } else if (!stat.isFile()) {
      throw new Error(`Named Alpha input is not a regular file or directory: ${entry}`);
    }
  };
  inspect(path);
}

/** SQLite can open sidecars as well as its base file; share this check with delayed store creation. */
export function assertContainedDatabasePath(path: string, roots: readonly string[]): string {
  for (const suffix of ['', '-wal', '-shm', '-journal']) assertContainedPath(`${path}${suffix}`, roots);
  return path;
}
