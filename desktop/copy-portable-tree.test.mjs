import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { copyPortableTree } from './scripts/copy-portable-tree.mjs';
import { removePortableTree } from './scripts/remove-portable-tree.mjs';

const helperPath = fileURLToPath(new URL('./scripts/copy-portable-tree.mjs', import.meta.url));
const removeHelperPath = fileURLToPath(new URL('./scripts/remove-portable-tree.mjs', import.meta.url));
const buildDesktopPath = fileURLToPath(new URL('./scripts/build-desktop.ps1', import.meta.url));
const buildReleasePath = fileURLToPath(new URL('./scripts/build-release.ps1', import.meta.url));
const windows = process.platform === 'win32';

function temporaryRoot(t, prefix = 'clowder-portable-copy-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function snapshotTree(root) {
  const directories = [];
  const files = {};
  function walk(directory, prefix) {
    for (const entry of fs
      .readdirSync(directory, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const fullPath = path.join(directory, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const stat = fs.lstatSync(fullPath);
      assert.equal(stat.isSymbolicLink(), false, `unexpected link in copied tree: ${relative}`);
      if (stat.isDirectory()) {
        directories.push(relative);
        walk(fullPath, relative);
      } else {
        assert.equal(stat.isFile(), true, `unexpected non-file in copied tree: ${relative}`);
        files[relative] = fs.readFileSync(fullPath, 'utf8');
      }
    }
  }
  walk(root, '');
  return { directories: directories.sort(), files };
}

function createDirectoryLink(target, linkPath) {
  fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

function removeDirectoryLink(linkPath) {
  if (process.platform === 'win32') fs.rmdirSync(linkPath);
  else fs.unlinkSync(linkPath);
}

function normalizedRealPath(target) {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function extractCopyToStagingFunction() {
  const source = fs.readFileSync(buildDesktopPath, 'utf8');
  const start = source.indexOf('function Copy-ToStaging {');
  const endMarker = '    # Mirror the Inno Setup [Files] layout';
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0, 'Copy-ToStaging function not found in build-desktop.ps1');
  assert.ok(end > start, 'Copy-ToStaging function end marker not found in build-desktop.ps1');
  return source.slice(start, end);
}

function runPowerShellCopy(t, { source, staging, relativeDestination }) {
  const fixtureRoot = temporaryRoot(t, 'clowder-ps-copy-fixture-');
  const functionPath = path.join(fixtureRoot, 'copy-function.ps1');
  const runnerPath = path.join(fixtureRoot, 'run-copy.ps1');
  fs.writeFileSync(functionPath, `${extractCopyToStagingFunction()}\n`, 'utf8');
  fs.writeFileSync(
    runnerPath,
    [
      'param([string]$HelperPath, [string]$StagingPath, [string]$SourcePath, [string]$RelativeDestination)',
      "$ErrorActionPreference = 'Stop'",
      '$portableCopyTool = $HelperPath',
      '$staging = $StagingPath',
      '. (Join-Path $PSScriptRoot "copy-function.ps1")',
      'Copy-ToStaging $SourcePath $RelativeDestination',
    ].join('\n'),
    'utf8',
  );
  return spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      runnerPath,
      '-HelperPath',
      helperPath,
      '-StagingPath',
      staging,
      '-SourcePath',
      source,
      '-RelativeDestination',
      relativeDestination,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 },
  );
}

function runPowerShellRemove(t, { root, target, kind }) {
  const fixtureRoot = temporaryRoot(t, 'clowder-ps-remove-fixture-');
  const runnerPath = path.join(fixtureRoot, 'run-remove.ps1');
  fs.writeFileSync(
    runnerPath,
    [
      'param([string]$HelperPath, [string]$RootPath, [string]$TargetPath, [string]$Kind)',
      "$ErrorActionPreference = 'Stop'",
      '& node $HelperPath --root $RootPath --target $TargetPath --kind $Kind',
      'if ($LASTEXITCODE -ne 0) { throw "Could not clean generated directory: $TargetPath" }',
    ].join('\n'),
    'utf8',
  );
  return spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      runnerPath,
      '-HelperPath',
      removeHelperPath,
      '-RootPath',
      root,
      '-TargetPath',
      target,
      '-Kind',
      kind,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 },
  );
}

test('copyPortableTree preserves layout, empty directories, literal names and existing target content', (t) => {
  const root = temporaryRoot(t);
  const staging = path.join(root, 'staging root with spaces');
  fs.mkdirSync(staging, { recursive: true });

  const source = path.join(root, 'source [literal] tree');
  writeFile(path.join(source, 'scripts', 'install.ps1'), 'install');
  writeFile(path.join(source, 'scripts', 'nested', 'run.cmd'), 'run');
  writeFile(path.join(source, 'literal [dir]', 'file [1].txt'), 'literal');
  fs.mkdirSync(path.join(source, 'empty', 'child-empty'), { recursive: true });

  const destination = path.join(staging, 'scripts');
  const result = copyPortableTree({ source, destination, root: staging });
  assert.equal(result.source, path.resolve(source));
  assert.equal(result.destination, path.resolve(destination));
  assert.equal(
    fs.existsSync(path.join(destination, path.basename(source))),
    false,
    'source directory itself must not be nested inside the destination',
  );
  assert.deepEqual(snapshotTree(destination), snapshotTree(source));
  assert.equal(fs.existsSync(path.join(destination, 'scripts', 'install.ps1')), true);
  assert.equal(fs.readFileSync(path.join(destination, 'scripts', 'nested', 'run.cmd'), 'utf8'), 'run');
  assert.equal(fs.readFileSync(path.join(destination, 'literal [dir]', 'file [1].txt'), 'utf8'), 'literal');
  assert.equal(fs.statSync(path.join(destination, 'empty', 'child-empty')).isDirectory(), true);

  const mergeSource = path.join(root, 'merge source');
  writeFile(path.join(mergeSource, 'replace.txt'), 'new');
  writeFile(path.join(mergeSource, 'added', 'nested.txt'), 'added');
  fs.mkdirSync(path.join(mergeSource, 'empty-added'), { recursive: true });
  const mergeDestination = path.join(staging, 'merge target');
  writeFile(path.join(mergeDestination, 'keep.txt'), 'keep');
  writeFile(path.join(mergeDestination, 'replace.txt'), 'old');
  copyPortableTree({ source: mergeSource, destination: mergeDestination, root: staging });
  assert.equal(fs.readFileSync(path.join(mergeDestination, 'keep.txt'), 'utf8'), 'keep');
  assert.equal(fs.readFileSync(path.join(mergeDestination, 'replace.txt'), 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(mergeDestination, 'added', 'nested.txt'), 'utf8'), 'added');
  assert.equal(fs.existsSync(path.join(mergeDestination, 'merge source')), false);
  assert.equal(fs.statSync(path.join(mergeDestination, 'empty-added')).isDirectory(), true);

  const sourceFile = path.join(root, 'file source [x].mjs');
  writeFile(sourceFile, 'file payload');
  const fileDestination = path.join(staging, '.claude', 'hooks', 'file source [x].mjs');
  copyPortableTree({ source: sourceFile, destination: fileDestination, root: staging });
  assert.equal(fs.readFileSync(fileDestination, 'utf8'), 'file payload');
  fs.writeFileSync(sourceFile, 'updated payload', 'utf8');
  copyPortableTree({ source: sourceFile, destination: fileDestination, root: staging });
  assert.equal(fs.readFileSync(fileDestination, 'utf8'), 'updated payload');

  const emptySource = path.join(root, 'empty source');
  fs.mkdirSync(emptySource);
  const emptyDestination = path.join(staging, 'empty copy');
  copyPortableTree({ source: emptySource, destination: emptyDestination, root: staging });
  assert.equal(fs.statSync(emptyDestination).isDirectory(), true);
  assert.deepEqual(fs.readdirSync(emptyDestination), []);
});

test('copyPortableTree rejects escaping destinations, missing sources, conflicts and overlap without partial writes', (t) => {
  const root = temporaryRoot(t);
  const staging = path.join(root, 'staging');
  fs.mkdirSync(staging, { recursive: true });
  const source = path.join(root, 'source');
  writeFile(path.join(source, 'file.txt'), 'payload');
  fs.mkdirSync(path.join(source, 'sub'), { recursive: true });

  assert.throws(
    () =>
      copyPortableTree({
        source: path.join(root, 'missing'),
        destination: path.join(staging, 'missing'),
        root: staging,
      }),
    /source does not exist/,
  );
  assert.equal(fs.existsSync(path.join(staging, 'missing')), false);

  const escaped = path.join(root, 'escaped');
  assert.throws(
    () => copyPortableTree({ source, destination: path.join(staging, '..', 'escaped'), root: staging }),
    /destination escapes the staging root/,
  );
  assert.equal(fs.existsSync(escaped), false);

  const conflictingDirectory = path.join(staging, 'conflict');
  writeFile(path.join(conflictingDirectory, 'file.txt', 'existing-child'), 'existing');
  assert.throws(
    () => copyPortableTree({ source, destination: conflictingDirectory, root: staging }),
    /cannot replace non-directory destination with directory|cannot replace non-file destination with file/,
  );
  assert.equal(fs.readFileSync(path.join(conflictingDirectory, 'file.txt', 'existing-child'), 'utf8'), 'existing');
  assert.equal(
    fs.existsSync(path.join(conflictingDirectory, 'sub')),
    false,
    'preflight conflict must not partially copy',
  );

  const conflictingFile = path.join(staging, 'file-as-directory');
  writeFile(conflictingFile, 'existing file');
  assert.throws(
    () => copyPortableTree({ source: path.join(source, 'sub'), destination: conflictingFile, root: staging }),
    /cannot replace non-directory destination with directory/,
  );
  assert.equal(fs.readFileSync(conflictingFile, 'utf8'), 'existing file');

  const overlapSource = path.join(staging, 'overlap source');
  writeFile(path.join(overlapSource, 'file.txt'), 'overlap');
  assert.throws(
    () => copyPortableTree({ source: overlapSource, destination: path.join(overlapSource, 'child'), root: staging }),
    /source and destination overlap/,
  );
  assert.equal(fs.existsSync(path.join(overlapSource, 'child')), false);
  assert.throws(
    () => copyPortableTree({ source, destination: staging, root: staging }),
    /destination escapes the staging root/,
  );
});

test('copyPortableTree refuses links and cycles and creates independent copies instead of external hardlinks', (t) => {
  const root = temporaryRoot(t);
  const staging = path.join(root, 'staging');
  fs.mkdirSync(staging, { recursive: true });
  const outside = path.join(root, 'outside');
  writeFile(path.join(outside, 'secret.txt'), 'outside');

  const source = path.join(root, 'source with link');
  writeFile(path.join(source, 'file.txt'), 'payload');
  let linkCreated = true;
  try {
    createDirectoryLink(outside, path.join(source, 'link'));
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'UNKNOWN'].includes(error?.code)) {
      linkCreated = false;
    } else {
      throw error;
    }
  }
  if (!linkCreated) {
    t.skip('directory links cannot be created on this platform');
  } else {
    const destination = path.join(staging, 'linked');
    const sourceLink = path.join(source, 'link');
    assert.notEqual(
      normalizedRealPath(fs.realpathSync.native(sourceLink)),
      normalizedRealPath(path.join(fs.realpathSync.native(source), 'link')),
      'a real junction/directory link must differ from its parent-path resolution',
    );
    assert.throws(
      () => copyPortableTree({ source, destination, root: staging }),
      /refusing symbolic link or junction in source tree/,
    );
    assert.equal(fs.existsSync(destination), false, 'linked source must fail before creating destination');

    let selfLinkCreated = true;
    const cycleSource = path.join(root, 'cycle source');
    fs.mkdirSync(cycleSource, { recursive: true });
    try {
      createDirectoryLink(cycleSource, path.join(cycleSource, 'self'));
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOTSUP', 'UNKNOWN'].includes(error?.code)) {
        selfLinkCreated = false;
      } else {
        throw error;
      }
    }
    if (selfLinkCreated) {
      assert.throws(
        () => copyPortableTree({ source: cycleSource, destination: path.join(staging, 'cycle'), root: staging }),
        /refusing symbolic link or junction in source tree|cannot resolve source entry with realpath/,
      );
      assert.equal(fs.existsSync(path.join(staging, 'cycle')), false);
    }

    const linkedDestination = path.join(staging, 'destination link');
    createDirectoryLink(outside, linkedDestination);
    assert.throws(
      () =>
        copyPortableTree({
          source: path.join(source, 'file.txt'),
          destination: path.join(linkedDestination, 'file.txt'),
          root: staging,
        }),
      /refusing symbolic link or junction in destination path/,
    );
    assert.equal(fs.existsSync(path.join(outside, 'file.txt')), false);
    removeDirectoryLink(linkedDestination);
  }

  const hardlinkSource = path.join(root, 'hardlink source');
  const sourceFile = path.join(hardlinkSource, 'shared.bin');
  writeFile(sourceFile, 'shared content');
  const externalLink = path.join(root, 'external-hardlink.bin');
  fs.linkSync(sourceFile, externalLink);
  const hardlinkDestination = path.join(staging, 'hardlink copy');
  copyPortableTree({ source: hardlinkSource, destination: hardlinkDestination, root: staging });
  const copiedFile = path.join(hardlinkDestination, 'shared.bin');
  assert.equal(fs.readFileSync(copiedFile, 'utf8'), 'shared content');
  assert.equal(fs.statSync(copiedFile).nlink, 1, 'copied file must not be hardlinked to an external path');
  fs.writeFileSync(copiedFile, 'changed copy', 'utf8');
  assert.equal(fs.readFileSync(sourceFile, 'utf8'), 'shared content');
  assert.equal(fs.readFileSync(externalLink, 'utf8'), 'shared content');
});

test('copyPortableTree rejects native junction source roots and destination parents without touching externals', (t) => {
  const root = temporaryRoot(t);
  const staging = path.join(root, 'staging');
  const outsideSource = path.join(root, 'outside source');
  const outsideDestination = path.join(root, 'outside destination');
  writeFile(path.join(outsideSource, 'source.txt'), 'outside source');
  writeFile(path.join(outsideDestination, 'external.txt'), 'outside destination');
  fs.mkdirSync(staging, { recursive: true });

  const sourceLink = path.join(root, 'source root link');
  const destinationParentLink = path.join(staging, 'packages link');
  try {
    createDirectoryLink(outsideSource, sourceLink);
    createDirectoryLink(outsideDestination, destinationParentLink);
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'UNKNOWN'].includes(error?.code)) {
      t.skip('directory links cannot be created on this platform');
      return;
    }
    throw error;
  }

  assert.notEqual(
    normalizedRealPath(fs.realpathSync.native(sourceLink)),
    normalizedRealPath(path.join(fs.realpathSync.native(root), 'source root link')),
  );
  assert.throws(
    () => copyPortableTree({ source: sourceLink, destination: path.join(staging, 'copied-source'), root: staging }),
    /refusing symbolic link or junction for source/,
  );
  assert.equal(fs.existsSync(path.join(staging, 'copied-source')), false);
  assert.equal(fs.readFileSync(path.join(outsideSource, 'source.txt'), 'utf8'), 'outside source');

  const source = path.join(root, 'normal source');
  writeFile(path.join(source, 'file.txt'), 'payload');
  assert.throws(
    () =>
      copyPortableTree({
        source,
        destination: path.join(destinationParentLink, 'mcp-server'),
        root: staging,
      }),
    /refusing symbolic link or junction in destination path/,
  );
  assert.equal(fs.existsSync(path.join(outsideDestination, 'mcp-server')), false);
  assert.equal(fs.readFileSync(path.join(outsideDestination, 'external.txt'), 'utf8'), 'outside destination');
  removeDirectoryLink(sourceLink);
  removeDirectoryLink(destinationParentLink);

  const emptySource = path.join(root, 'really empty source');
  fs.mkdirSync(emptySource);
  copyPortableTree({ source: emptySource, destination: path.join(staging, 'empty-real-copy'), root: staging });
  assert.equal(fs.statSync(path.join(staging, 'empty-real-copy')).isDirectory(), true);
  assert.deepEqual(fs.readdirSync(path.join(staging, 'empty-real-copy')), []);

  const realUpperTree = path.join(root, 'real upper tree');
  writeFile(path.join(realUpperTree, 'source', 'file.txt'), 'through upper junction');
  fs.mkdirSync(path.join(realUpperTree, 'dist'), { recursive: true });
  const upperTreeLink = path.join(root, 'upper tree junction');
  try {
    createDirectoryLink(realUpperTree, upperTreeLink);
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'UNKNOWN'].includes(error?.code)) return;
    throw error;
  }
  copyPortableTree({
    source: path.join(upperTreeLink, 'source'),
    destination: path.join(upperTreeLink, 'dist', 'copied-through-upper-link'),
    root: path.join(upperTreeLink, 'dist'),
  });
  assert.equal(
    fs.readFileSync(path.join(realUpperTree, 'dist', 'copied-through-upper-link', 'file.txt'), 'utf8'),
    'through upper junction',
  );
});

test(
  'Windows PowerShell 5.1 Copy-ToStaging copies over MAX_PATH paths with spaces and propagates failures',
  { skip: !windows },
  (t) => {
    const base = temporaryRoot(t);
    const longSegments = [
      'with spaces segment 0123456789',
      'another nested build folder 0123456789',
      'third long staging root 0123456789',
      'fourth long destination segment 0123456789',
    ];
    let longRoot = base;
    for (const segment of longSegments) longRoot = path.join(longRoot, segment);
    fs.mkdirSync(longRoot, { recursive: true });

    const source = path.join(longRoot, 'source tree with spaces');
    const relativeDeepFile = path.join(
      'scripts',
      'nested',
      'runtime',
      'client',
      'streamableHttpWithSseFallbackClient.d.ts.map',
    );
    writeFile(path.join(source, relativeDeepFile), 'deep source payload');
    writeFile(path.join(source, 'scripts', 'install.ps1'), 'install script');
    writeFile(path.join(source, 'literal [name]', 'file [1].txt'), 'literal payload');
    writeFile(path.join(source, 'assets', 'brand.txt'), 'asset payload');
    writeFile(path.join(source, 'guides', 'getting-started.md'), 'guide payload');
    fs.mkdirSync(path.join(source, 'guides', 'empty-guide-dir'), { recursive: true });
    fs.mkdirSync(path.join(source, 'empty', 'child-empty'), { recursive: true });
    const sourceFile = path.join(source, 'hooks', 'f24-compaction.mjs');
    writeFile(sourceFile, 'hook payload');

    const staging = path.join(longRoot, 'staging tree with spaces');
    fs.mkdirSync(staging, { recursive: true });
    const relativeDestination = path.join('packages', 'mcp-server');
    const expectedDestination = path.join(staging, relativeDestination);
    const sourceDeepPath = path.join(source, relativeDeepFile);
    const destinationDeepPath = path.join(expectedDestination, relativeDeepFile);
    assert.ok(sourceDeepPath.length > 260, `source path must exceed MAX_PATH: ${sourceDeepPath.length}`);
    assert.ok(destinationDeepPath.length > 260, `destination path must exceed MAX_PATH: ${destinationDeepPath.length}`);
    assert.ok(sourceDeepPath.includes(' '), 'long source path must include spaces');
    assert.ok(destinationDeepPath.includes(' '), 'long destination path must include spaces');

    const copied = runPowerShellCopy(t, { source, staging, relativeDestination });
    assert.equal(copied.error, undefined, copied.error?.message);
    assert.equal(copied.status, 0, copied.stdout + copied.stderr);
    assert.equal(
      fs.readFileSync(destinationDeepPath, 'utf8'),
      'deep source payload',
      'long nested file content must be preserved',
    );
    assert.equal(fs.existsSync(path.join(expectedDestination, 'scripts', 'scripts')), false);
    assert.equal(fs.readFileSync(path.join(expectedDestination, 'scripts', 'install.ps1'), 'utf8'), 'install script');
    assert.equal(
      fs.readFileSync(path.join(expectedDestination, 'literal [name]', 'file [1].txt'), 'utf8'),
      'literal payload',
    );
    assert.equal(fs.readFileSync(path.join(expectedDestination, 'assets', 'brand.txt'), 'utf8'), 'asset payload');
    assert.equal(
      fs.readFileSync(path.join(expectedDestination, 'guides', 'getting-started.md'), 'utf8'),
      'guide payload',
    );
    assert.equal(fs.statSync(path.join(expectedDestination, 'guides', 'empty-guide-dir')).isDirectory(), true);
    assert.equal(fs.statSync(path.join(expectedDestination, 'empty', 'child-empty')).isDirectory(), true);

    const fileRelativeDestination = path.join('.claude', 'hooks', 'deep', 'file.mjs');
    const fileSource = path.join(source, 'hooks', 'f24-compaction.mjs');
    const fileCopy = runPowerShellCopy(t, {
      source: fileSource,
      staging,
      relativeDestination: fileRelativeDestination,
    });
    assert.equal(fileCopy.error, undefined, fileCopy.error?.message);
    assert.equal(fileCopy.status, 0, fileCopy.stdout + fileCopy.stderr);
    assert.equal(fs.readFileSync(path.join(staging, fileRelativeDestination), 'utf8'), 'hook payload');

    const missing = runPowerShellCopy(t, {
      source: path.join(longRoot, 'missing source with spaces'),
      staging,
      relativeDestination: path.join('packages', 'missing'),
    });
    assert.notEqual(missing.status, 0, missing.stdout + missing.stderr);
    assert.match(`${missing.stdout}\n${missing.stderr}`, /source does not exist|Portable zip staging copy failed/);
    assert.equal(fs.existsSync(path.join(staging, 'packages', 'missing')), false);

    const escaped = runPowerShellCopy(t, {
      source,
      staging,
      relativeDestination: path.join('..', 'escaped-with-spaces'),
    });
    assert.notEqual(escaped.status, 0, escaped.stdout + escaped.stderr);
    assert.match(
      `${escaped.stdout}\n${escaped.stderr}`,
      /destination escapes the staging root|Portable zip staging copy failed/,
    );
    assert.equal(fs.existsSync(path.join(longRoot, 'escaped-with-spaces')), false);

    const oldDistRoot = path.join(longRoot, 'old dist root with spaces');
    const oldStaging = path.join(oldDistRoot, 'ClowderAI-1.2.3');
    writeFile(path.join(oldStaging, relativeDeepFile), 'old staging payload');
    assert.ok(path.join(oldStaging, relativeDeepFile).length > 260);
    const removedOld = runPowerShellRemove(t, { root: oldDistRoot, target: oldStaging, kind: 'staging' });
    assert.equal(removedOld.error, undefined, removedOld.error?.message);
    assert.equal(removedOld.status, 0, removedOld.stdout + removedOld.stderr);
    assert.equal(fs.existsSync(oldStaging), false);

    const linkedDistRoot = path.join(longRoot, 'linked dist root with spaces');
    fs.mkdirSync(linkedDistRoot, { recursive: true });
    const linkedStaging = path.join(linkedDistRoot, 'ClowderAI-1.2.3');
    writeFile(path.join(longRoot, 'external staging target', 'keep.txt'), 'must survive');
    createDirectoryLink(path.join(longRoot, 'external staging target'), linkedStaging);
    const rejectedLink = runPowerShellRemove(t, { root: linkedDistRoot, target: linkedStaging, kind: 'staging' });
    assert.notEqual(rejectedLink.status, 0, rejectedLink.stdout + rejectedLink.stderr);
    assert.match(
      `${rejectedLink.stdout}\n${rejectedLink.stderr}`,
      /symbolic link or junction|Could not clean generated directory/,
    );
    assert.equal(fs.readFileSync(path.join(longRoot, 'external staging target', 'keep.txt'), 'utf8'), 'must survive');
  },
);

test('removePortableTree removes verified generated staging and worktree children with deep paths', (t) => {
  const base = temporaryRoot(t, 'clowder-portable-remove-');
  const distRoot = path.join(base, 'dist root with spaces');
  const staging = path.join(distRoot, 'ClowderAI-1.2.3');
  const deepRelative = path.join(
    'packages',
    'mcp-server',
    'with spaces segment 0123456789',
    'another nested folder 0123456789',
    'third long relative segment 0123456789',
    'fourth long relative segment 0123456789',
    'client',
    'deep.d.ts.map',
  );
  const stagingDeepFile = path.join(staging, deepRelative);
  writeFile(stagingDeepFile, 'staging payload');
  assert.ok(stagingDeepFile.length > 260, `staging removal fixture must exceed MAX_PATH: ${stagingDeepFile.length}`);
  assert.deepEqual(removePortableTree({ root: distRoot, target: staging, kind: 'staging' }), {
    root: path.resolve(distRoot),
    target: path.resolve(staging),
    kind: 'staging',
    removed: true,
  });
  assert.equal(fs.existsSync(staging), false);

  const worktreeRoot = path.join(base, 'worktree root with spaces');
  const worktree = path.join(worktreeRoot, 'clowder-release-20261216165751-e1046fd0');
  const worktreeDeepFile = path.join(worktree, deepRelative);
  writeFile(worktreeDeepFile, 'worktree payload');
  assert.ok(worktreeDeepFile.length > 260, `worktree removal fixture must exceed MAX_PATH: ${worktreeDeepFile.length}`);
  removePortableTree({ root: worktreeRoot, target: worktree, kind: 'worktree' });
  assert.equal(fs.existsSync(worktree), false);
});

test('removePortableTree rejects escapes, unexpected names, wrong kinds and junction roots or targets', (t) => {
  const base = temporaryRoot(t, 'clowder-portable-remove-reject-');
  const root = path.join(base, 'verified root');
  const external = path.join(base, 'external real tree');
  fs.mkdirSync(root, { recursive: true });
  writeFile(path.join(external, 'keep.txt'), 'external payload');

  const outsideTarget = path.join(base, 'ClowderAI-1.2.3');
  writeFile(path.join(outsideTarget, 'keep.txt'), 'outside payload');
  assert.throws(
    () => removePortableTree({ root, target: outsideTarget, kind: 'staging' }),
    /target must be a direct child of the verified root/,
  );
  assert.equal(fs.readFileSync(path.join(outsideTarget, 'keep.txt'), 'utf8'), 'outside payload');

  const nestedTarget = path.join(root, 'nested', 'ClowderAI-1.2.3');
  writeFile(path.join(nestedTarget, 'keep.txt'), 'nested payload');
  assert.throws(
    () => removePortableTree({ root, target: nestedTarget, kind: 'staging' }),
    /target must be a direct child of the verified root/,
  );
  assert.equal(fs.readFileSync(path.join(nestedTarget, 'keep.txt'), 'utf8'), 'nested payload');

  for (const unexpected of ['not-generated', 'ClowderAI-not-version', 'clowder-release-20261216165751-xyz']) {
    const target = path.join(root, unexpected);
    fs.mkdirSync(target, { recursive: true });
    assert.throws(
      () => removePortableTree({ root, target, kind: 'staging' }),
      /target name is not a valid generated staging directory name/,
    );
  }

  const stagingNamed = path.join(root, 'ClowderAI-1.2.3');
  fs.mkdirSync(stagingNamed, { recursive: true });
  assert.throws(
    () => removePortableTree({ root, target: stagingNamed, kind: 'worktree' }),
    /target name is not a valid generated worktree directory name/,
  );

  const worktreeRoot = path.join(base, 'worktree root');
  const worktreeNamed = path.join(worktreeRoot, 'clowder-release-20261216165751-e1046fd0');
  fs.mkdirSync(worktreeNamed, { recursive: true });
  assert.throws(
    () => removePortableTree({ root: worktreeRoot, target: worktreeNamed, kind: 'staging' }),
    /target name is not a valid generated staging directory name/,
  );

  assert.throws(
    () => removePortableTree({ root, target: path.join(root, 'ClowderAI-9.9.9'), kind: 'staging' }),
    /target does not exist/,
  );
  assert.throws(
    () =>
      removePortableTree({
        root: path.join(base, 'missing root'),
        target: path.join(base, 'missing root', 'ClowderAI-1.2.3'),
        kind: 'staging',
      }),
    /root does not exist|root is inaccessible/,
  );
  assert.throws(
    () => removePortableTree({ root, target: stagingNamed, kind: 'other' }),
    /unsupported generated tree kind/,
  );

  const junctionRoot = path.join(base, 'junction root');
  const junctionTarget = path.join(junctionRoot, 'ClowderAI-1.2.3');
  fs.mkdirSync(junctionRoot, { recursive: true });
  createDirectoryLink(external, junctionTarget);
  assert.throws(
    () => removePortableTree({ root: junctionRoot, target: junctionTarget, kind: 'staging' }),
    /symbolic link or junction/,
  );
  assert.equal(fs.readFileSync(path.join(external, 'keep.txt'), 'utf8'), 'external payload');

  const realRoot = path.join(base, 'real root');
  const realTarget = path.join(realRoot, 'ClowderAI-1.2.3');
  writeFile(path.join(realTarget, 'sentinel.txt'), 'real target payload');
  const rootLink = path.join(base, 'root junction');
  createDirectoryLink(realRoot, rootLink);
  assert.throws(
    () => removePortableTree({ root: rootLink, target: path.join(rootLink, 'ClowderAI-1.2.3'), kind: 'staging' }),
    /symbolic link or junction/,
  );
  assert.equal(fs.readFileSync(path.join(realTarget, 'sentinel.txt'), 'utf8'), 'real target payload');

  const internalRoot = path.join(base, 'internal junction root');
  const internalTarget = path.join(internalRoot, 'ClowderAI-1.2.3');
  writeFile(path.join(internalTarget, 'payload.txt'), 'internal payload');
  createDirectoryLink(external, path.join(internalTarget, 'external-link'));
  removePortableTree({ root: internalRoot, target: internalTarget, kind: 'staging' });
  assert.equal(fs.existsSync(internalTarget), false);
  assert.equal(fs.readFileSync(path.join(external, 'keep.txt'), 'utf8'), 'external payload');
});

test('build callers clean only verified generated staging and worktree directories', () => {
  const desktop = fs.readFileSync(buildDesktopPath, 'utf8');
  const release = fs.readFileSync(buildReleasePath, 'utf8');
  const removeCalls = [...desktop.matchAll(/&\s+node\s+\$portableRemoveTool[^\r\n]*/gu)].map((match) => match[0]);
  assert.equal(removeCalls.length, 2, 'initial and final staging cleanup must both use the bounded helper');
  for (const call of removeCalls) {
    assert.match(call, /--root \$distDir --target \$staging --kind staging/);
  }
  assert.doesNotMatch(desktop, /Remove-Item[^\r\n]*\$staging/i);
  assert.match(release, /Test-ClowderPathInside \$full \$script:WorktreeParent/);
  assert.match(release, /GetFileName\(\$full\) -notlike 'clowder-release-\*'/);
  assert.match(release, /'--root', \$script:WorktreeParent,[\s\S]*?'--target', \$full,[\s\S]*?'--kind', 'worktree'/);
  for (const folder of ['scripts', 'docs', 'assets', 'guides', 'cat-cafe-skills']) {
    assert.match(
      desktop,
      new RegExp(`Copy-ToStaging \\(Join-Path \\$ProjectRoot "${folder}"\\) "${folder}"`),
      `Step 8 must keep staging ${folder}`,
    );
  }
});
