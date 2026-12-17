#!/usr/bin/env node
import { cpSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = 'usage: copy-portable-tree.mjs --source <path> --destination <path> --root <path>';

function fail(message) {
  throw new Error(message);
}

function normalizeForCompare(target) {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(left, right) {
  return normalizeForCompare(left) === normalizeForCompare(right);
}

function isSameOrInside(child, parent) {
  const childPath = normalizeForCompare(child);
  const parentPath = normalizeForCompare(parent);
  if (childPath === parentPath) return true;
  const prefix = parentPath.endsWith(path.sep) ? parentPath : parentPath + path.sep;
  return childPath.startsWith(prefix);
}

function inspectLiteralPath(target, label) {
  const absolute = path.resolve(target);
  const parsed = path.parse(absolute);
  if (absolute === parsed.root) fail(`${label} cannot be a filesystem root: ${absolute}`);
  let stat;
  try {
    stat = lstatSync(absolute);
  } catch (error) {
    if (error && error.code === 'ENOENT') fail(`${label} does not exist: ${absolute}`);
    throw new Error(`cannot inspect ${label}: ${absolute} (${error?.message ?? String(error)})`, { cause: error });
  }
  const parent = path.dirname(absolute);
  let parentReal;
  try {
    parentReal = realpathSync.native(parent);
  } catch (error) {
    throw new Error(`cannot resolve parent of ${label} with realpath: ${parent} (${error?.message ?? String(error)})`, {
      cause: error,
    });
  }
  let real;
  try {
    real = realpathSync.native(absolute);
  } catch (error) {
    throw new Error(`cannot resolve ${label} with realpath: ${absolute} (${error?.message ?? String(error)})`, {
      cause: error,
    });
  }
  const expected = path.join(parentReal, path.basename(absolute));
  if (stat.isSymbolicLink() || !samePath(real, expected)) {
    fail(`refusing symbolic link or junction for ${label}: ${absolute}`);
  }
  return { absolute, real, stat };
}

function inspectDestination(rootAbsolute, rootReal, destinationAbsolute) {
  const relativeLexical = path.relative(rootAbsolute, destinationAbsolute);
  if (
    relativeLexical === '' ||
    relativeLexical === '..' ||
    relativeLexical.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeLexical)
  ) {
    fail(`destination escapes the staging root: ${destinationAbsolute}`);
  }
  const segments = relativeLexical.split(path.sep).filter(Boolean);
  let lexical = rootAbsolute;
  let real = rootReal;
  let existing = true;
  let destinationStat = null;
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    lexical = path.join(lexical, segment);
    if (!existing) {
      real = path.join(real, segment);
      continue;
    }
    let stat;
    try {
      stat = lstatSync(lexical);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        existing = false;
        real = path.join(real, segment);
        continue;
      }
      throw new Error(`cannot inspect destination path: ${lexical} (${error?.message ?? String(error)})`, {
        cause: error,
      });
    }
    let childReal;
    try {
      childReal = realpathSync.native(lexical);
    } catch (error) {
      throw new Error(
        `cannot resolve destination path with realpath: ${lexical} (${error?.message ?? String(error)})`,
        {
          cause: error,
        },
      );
    }
    const expected = path.join(real, segment);
    if (stat.isSymbolicLink() || !samePath(childReal, expected)) {
      fail(`refusing symbolic link or junction in destination path: ${lexical}`);
    }
    if (index < segments.length - 1 && !stat.isDirectory()) {
      fail(`destination parent is not a directory: ${lexical}`);
    }
    real = childReal;
    if (index === segments.length - 1) destinationStat = stat;
  }
  const relativeReal = path.relative(rootReal, real);
  if (
    relativeReal === '' ||
    relativeReal === '..' ||
    relativeReal.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeReal)
  ) {
    fail(`destination escapes the staging root: ${destinationAbsolute}`);
  }
  return { destinationReal: real, destinationStat };
}

export function copyPortableTree({ source, destination, root }) {
  if (typeof source !== 'string' || source.trim() === '') fail('source must be a non-empty literal path');
  if (typeof destination !== 'string' || destination.trim() === '') {
    fail('destination must be a non-empty literal path');
  }
  if (typeof root !== 'string' || root.trim() === '') fail('root must be a non-empty literal path');

  const rootInfo = inspectLiteralPath(root, 'staging root');
  if (!rootInfo.stat.isDirectory()) fail(`staging root must be a real directory: ${rootInfo.absolute}`);
  const sourceInfo = inspectLiteralPath(source, 'source');
  if (!sourceInfo.stat.isDirectory() && !sourceInfo.stat.isFile()) {
    fail(`source must be a regular file or directory: ${sourceInfo.absolute}`);
  }
  const destinationAbsolute = path.resolve(destination);
  const destinationInfo = inspectDestination(rootInfo.absolute, rootInfo.real, destinationAbsolute);
  if (
    isSameOrInside(destinationInfo.destinationReal, sourceInfo.real) ||
    isSameOrInside(sourceInfo.real, destinationInfo.destinationReal)
  ) {
    fail(`source and destination overlap: ${sourceInfo.absolute} -> ${destinationAbsolute}`);
  }

  const destinationStat = destinationInfo.destinationStat;
  if (destinationStat !== null) {
    if (sourceInfo.stat.isDirectory() && !destinationStat.isDirectory()) {
      fail(`cannot replace non-directory destination with directory: ${destinationAbsolute}`);
    }
    if (sourceInfo.stat.isFile() && !destinationStat.isFile()) {
      fail(`cannot replace non-file destination with file: ${destinationAbsolute}`);
    }
  }

  let files = 0;
  let directories = 0;
  const activeSourceDirectories = new Set();

  function validateSourceDirectory(directoryLexical, directoryReal, destLexical, destReal) {
    const activeKey = normalizeForCompare(directoryReal);
    if (activeSourceDirectories.has(activeKey)) {
      fail(`directory cycle detected in source tree: ${directoryLexical}`);
    }
    activeSourceDirectories.add(activeKey);
    try {
      let entries;
      try {
        entries = readdirSync(directoryLexical, { withFileTypes: true }).sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        );
      } catch (error) {
        throw new Error(`cannot read source directory: ${directoryLexical} (${error?.message ?? String(error)})`, {
          cause: error,
        });
      }
      for (const entry of entries) {
        const childSource = path.join(directoryLexical, entry.name);
        const expectedSourceReal = path.join(directoryReal, entry.name);
        let sourceStat;
        try {
          sourceStat = lstatSync(childSource);
        } catch (error) {
          throw new Error(`cannot inspect source entry: ${childSource} (${error?.message ?? String(error)})`, {
            cause: error,
          });
        }
        let childSourceReal;
        try {
          childSourceReal = realpathSync.native(childSource);
        } catch (error) {
          throw new Error(
            `cannot resolve source entry with realpath: ${childSource} (${error?.message ?? String(error)})`,
            {
              cause: error,
            },
          );
        }
        if (sourceStat.isSymbolicLink() || !samePath(childSourceReal, expectedSourceReal)) {
          fail(`refusing symbolic link or junction in source tree: ${childSource}`);
        }

        const childDestination = path.join(destLexical, entry.name);
        const expectedDestinationReal = path.join(destReal, entry.name);
        let destinationEntryStat = null;
        let childDestinationReal = expectedDestinationReal;
        try {
          destinationEntryStat = lstatSync(childDestination);
        } catch (error) {
          if (!(error && error.code === 'ENOENT')) {
            throw new Error(
              `cannot inspect destination entry: ${childDestination} (${error?.message ?? String(error)})`,
              { cause: error },
            );
          }
        }
        if (destinationEntryStat !== null) {
          try {
            childDestinationReal = realpathSync.native(childDestination);
          } catch (error) {
            throw new Error(
              `cannot resolve destination entry with realpath: ${childDestination} (${error?.message ?? String(error)})`,
              { cause: error },
            );
          }
          if (destinationEntryStat.isSymbolicLink() || !samePath(childDestinationReal, expectedDestinationReal)) {
            fail(`refusing symbolic link or junction in destination path: ${childDestination}`);
          }
        }

        if (sourceStat.isDirectory()) {
          directories++;
          if (destinationEntryStat !== null && !destinationEntryStat.isDirectory()) {
            fail(`cannot replace non-directory destination with directory: ${childDestination}`);
          }
          validateSourceDirectory(childSource, childSourceReal, childDestination, childDestinationReal);
        } else if (sourceStat.isFile()) {
          files++;
          if (destinationEntryStat !== null && !destinationEntryStat.isFile()) {
            fail(`cannot replace non-file destination with file: ${childDestination}`);
          }
        } else {
          fail(`unsupported source entry type (not a regular file or directory): ${childSource}`);
        }
      }
    } finally {
      activeSourceDirectories.delete(activeKey);
    }
  }

  if (sourceInfo.stat.isDirectory()) {
    directories++;
    validateSourceDirectory(sourceInfo.absolute, sourceInfo.real, destinationAbsolute, destinationInfo.destinationReal);
  } else {
    files++;
  }

  try {
    mkdirSync(path.dirname(destinationAbsolute), { recursive: true });
    if (sourceInfo.stat.isDirectory()) {
      cpSync(sourceInfo.absolute, destinationAbsolute, {
        recursive: true,
        force: true,
        errorOnExist: false,
        preserveTimestamps: false,
        verbatimSymlinks: false,
      });
    } else {
      cpSync(sourceInfo.absolute, destinationAbsolute, {
        force: true,
        errorOnExist: false,
        preserveTimestamps: false,
      });
    }
  } catch (error) {
    throw new Error(
      `copied tree failed: ${sourceInfo.absolute} -> ${destinationAbsolute} (${error?.message ?? String(error)})`,
      { cause: error },
    );
  }

  return { source: sourceInfo.absolute, destination: destinationAbsolute, files, directories };
}

function parseCliArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') {
      console.log(USAGE);
      process.exit(0);
    }
    if (argument === '--source' || argument === '--destination' || argument === '--root') {
      const value = argv[++index];
      if (value === undefined) fail(`${argument} requires a value`);
      options[argument.slice(2)] = value;
      continue;
    }
    fail(`unknown argument: ${argument}\n${USAGE}`);
  }
  if (options.source === undefined || options.destination === undefined || options.root === undefined) {
    fail(USAGE);
  }
  return options;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    copyPortableTree(parseCliArgs(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
