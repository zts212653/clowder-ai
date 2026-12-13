import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from './scripts/create-client-update.mjs';
import archiveTools from './scripts/fast-runtime-archive.cjs';

const { createFastRuntimeArchive, extractRuntimeArchive, resolveTar, MAX_EXTRACTED_BYTES } = archiveTools;
const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, 'scripts', 'create-client-update.mjs');
const tar = resolveTar();
const key = 'win32-x64';

function tempRoot(t, label = 'client-update-cli-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), label));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

function writeTree(root, files) {
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(root, ...relative.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return root;
}

function runtimeTree(root, version) {
  return writeTree(path.join(root, 'runtime'), {
    'packages/api/dist/index.js': `module.exports = ${JSON.stringify(version)};\n`,
    'packages/web/.next/BUILD_ID': `${version}-build\n`,
    'packages/web/static/chunk.js': 'export const chunk = 1;\n',
    'packages/mcp-server/dist/index.js': 'module.exports = {};\n',
    'node_modules/example/index.js': 'module.exports = 1;\n',
  });
}

function deployTree(root, { apiCommit = 'a'.repeat(40), webCommit = apiCommit } = {}) {
  const lockHash = 'c'.repeat(64);
  return writeTree(path.join(root, 'deploy'), {
    'frozen-install.json': JSON.stringify({ lockHash, workspace: 'must-not-ship' }),
    'api/.runtime-lock.json': JSON.stringify({ lockHash }),
    'api/package.json': '{}\n',
    'api/dist/index.js': 'module.exports = "1.10.0";\n',
    'api/dist/index.desktop.js': 'module.exports = "desktop";\n',
    'api/dist/.build-commit': `${apiCommit}\n`,
    'web/.runtime-lock.json': JSON.stringify({ lockHash }),
    'web/.next/BUILD_ID': 'build-1.10.0\n',
    'web/.next/.build-commit': `${webCommit}\n`,
    'mcp-server/.runtime-lock.json': JSON.stringify({ lockHash }),
    'mcp-server/dist/index.js': 'module.exports = {};\n',
    'dependencies/.runtime-lock.json': JSON.stringify({ lockHash }),
    'dependencies/example/index.js': 'module.exports = 1;\n',
  });
}

function installerFile(root, name = 'ClowderAI-Setup-1.10.0.exe', size = 50_000) {
  const file = path.join(root, name);
  fs.writeFileSync(file, Buffer.alloc(size, 0x5a));
  return file;
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function runCli(args, env = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
    env: { ...process.env, ...env },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function expectCliFailure(args, pattern, env) {
  const result = runCli(args, env);
  assert.equal(result.status, 1, `expected failure, got stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stderr, pattern);
  return result;
}

function baseArgs(runtime, installer, out) {
  return [
    '--installer',
    installer,
    '--out-dir',
    out,
    '--version',
    '1.10.0',
    '--channel',
    'stable',
    '--base-url',
    'https://updates.example.com/clowder/v1.10.0/',
    '--platform',
    'win32',
    '--arch',
    'x64',
    ...(runtime ? ['--runtime-dir', runtime, '--min-shell', '1.9.0', '--max-shell', '1.11.0'] : []),
  ];
}

test('dual-track CLI publishes a verified manifest and a real fast-runtime archive', async (t) => {
  const root = tempRoot(t);
  const runtime = runtimeTree(root, '1.10.0');
  const installer = installerFile(root);
  const out = path.join(root, 'out');
  const releaseNotes = path.join(root, 'notes.md');
  fs.writeFileSync(releaseNotes, '- fast runtime\n- session resume\n');
  const result = runCli([
    ...baseArgs(runtime, installer, out),
    '--release-notes-file',
    releaseNotes,
    '--published-at',
    '2026-02-01T08:30:00.000Z',
    '--copy-installer',
  ]);
  assert.equal(result.status, 0, result.stderr);
  const published = JSON.parse(result.stdout);
  assert.equal(published.manifestPath, path.join(out, 'update-manifest.json'));
  assert.equal(published.platformKey, key);

  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'update-manifest.json'), 'utf8'));
  assert.deepEqual(Object.keys(manifest).sort(), [
    'channel',
    'fastRuntime',
    'fullInstaller',
    'publishedAt',
    'releaseNotes',
    'version',
  ]);
  assert.equal(manifest.version, '1.10.0');
  assert.equal(manifest.publishedAt, '2026-02-01T08:30:00.000Z');
  assert.equal(manifest.releaseNotes, '- fast runtime\n- session resume\n');
  assert.equal(manifest.channel, 'stable');
  assert.deepEqual(Object.keys(manifest.fastRuntime), [key]);
  assert.deepEqual(Object.keys(manifest.fullInstaller), [key]);

  const fast = manifest.fastRuntime[key];
  assert.equal(fast.minShellVersion, '1.9.0');
  assert.equal(fast.maxShellVersion, '1.11.0');
  assert.equal(fast.entry, 'packages/api/dist/index.js');
  assert.equal(fast.assetName, 'clowder-fast-runtime-1.10.0-win32-x64.tar.gz');
  assert.equal(fast.url, `https://updates.example.com/clowder/v1.10.0/${fast.assetName}`);
  assert.match(fast.sha256, /^[0-9a-f]{64}$/);
  const archivePath = path.join(out, fast.assetName);
  assert.equal(fast.sha256, sha256(archivePath));
  assert.equal(fast.size, fs.statSync(archivePath).size);

  const full = manifest.fullInstaller[key];
  assert.equal(full.assetName, 'ClowderAI-Setup-1.10.0.exe');
  assert.equal(full.url, `https://updates.example.com/clowder/v1.10.0/${full.assetName}`);
  assert.equal(full.sha256, sha256(installer));
  assert.equal(full.size, fs.statSync(installer).size);
  assert.deepEqual(fs.readFileSync(path.join(out, full.assetName)), fs.readFileSync(installer));

  const destination = path.join(root, 'extracted');
  const extracted = await extractRuntimeArchive({ archive: archivePath, destination, tar });
  assert.equal(
    extracted.tree.files.some((file) => file.path === 'packages/api/dist/index.js'),
    true,
  );
  assert.equal(
    extracted.tree.files.some((file) => file.path === 'packages/web/.next/BUILD_ID'),
    true,
  );
  assert.equal(
    extracted.tree.files.some((file) => file.path === 'packages/mcp-server/dist/index.js'),
    true,
  );
  assert.equal(
    extracted.tree.files.some((file) => file.path === 'node_modules/example/index.js'),
    true,
  );
});

test('bundled/deploy runtime-dir maps packages and node_modules into the fast-runtime archive', async (t) => {
  const root = tempRoot(t);
  const deploy = deployTree(root);
  const installer = installerFile(root);
  const out = path.join(root, 'out');
  const result = runCli([...baseArgs(deploy, installer, out), '--copy-installer']);
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'update-manifest.json'), 'utf8'));
  const fast = manifest.fastRuntime[key];
  assert.equal(fast.entry, 'packages/api/dist/index.js');
  assert.equal(fast.size, fs.statSync(path.join(out, fast.assetName)).size);
  assert.equal(fast.sha256, sha256(path.join(out, fast.assetName)));

  const extracted = await extractRuntimeArchive({
    archive: path.join(out, fast.assetName),
    destination: path.join(root, 'extracted'),
    tar,
  });
  const files = new Set(extracted.tree.files.map((file) => file.path));
  for (const file of [
    'packages/api/.runtime-lock.json',
    'packages/api/dist/index.js',
    'packages/api/dist/index.desktop.js',
    'packages/api/dist/.build-commit',
    'packages/web/.next/BUILD_ID',
    'packages/web/.next/.build-commit',
    'packages/web/.runtime-lock.json',
    'packages/mcp-server/dist/index.js',
    'packages/mcp-server/.runtime-lock.json',
    'node_modules/.runtime-lock.json',
    'node_modules/example/index.js',
  ]) {
    assert.equal(files.has(file), true, `missing ${file}`);
  }
  assert.equal(files.has('frozen-install.json'), false);
  for (const file of files) {
    const first = file.split('/')[0];
    assert.equal(['api', 'web', 'mcp-server', 'dependencies'].includes(first), false, `deploy wrapper leaked: ${file}`);
    assert.equal(file.startsWith('.fast-runtime-staging-'), false, `staging leaked: ${file}`);
  }
  assert.deepEqual(
    fs.readdirSync(out).sort(),
    [fast.assetName, 'ClowderAI-Setup-1.10.0.exe', 'update-manifest.json'].sort(),
  );
});

test('bundled/deploy runtime-dir rejects unverified or unstageable trees without publishing', async (t) => {
  const root = tempRoot(t);
  const installer = installerFile(root);
  const cases = [];
  cases.push([deployTree(path.join(root, 'mismatch'), { webCommit: 'b'.repeat(40) }), /build-commit/]);

  const noDesktop = deployTree(path.join(root, 'no-desktop'));
  fs.rmSync(path.join(noDesktop, 'api/dist/index.desktop.js'));
  cases.push([noDesktop, /index\.desktop\.js/]);

  const noLock = deployTree(path.join(root, 'no-lock'));
  fs.rmSync(path.join(noLock, 'dependencies/.runtime-lock.json'));
  cases.push([noLock, /runtime-lock\.json/]);

  const wrongLock = deployTree(path.join(root, 'wrong-lock'));
  fs.writeFileSync(path.join(wrongLock, 'web/.runtime-lock.json'), '{"lockHash":"other"}');
  cases.push([wrongLock, /lockHash/]);

  const extra = deployTree(path.join(root, 'extra'));
  fs.writeFileSync(path.join(extra, 'notes.txt'), 'x');
  cases.push([extra, /exactly/]);

  cases.push([path.join(root, 'missing'), /does not exist/]);

  for (const [index, [deploy, pattern]] of cases.entries()) {
    const out = path.join(root, `out-${index}`);
    const failure = expectCliFailure([...baseArgs(deploy, installer, out)], pattern);
    assert.equal(failure.stdout, '');
    if (fs.existsSync(out)) assert.deepEqual(fs.readdirSync(out), [], `out-${index} must stay empty`);
  }

  const linked = deployTree(path.join(root, 'linked'));
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  let linkedCreated = true;
  try {
    fs.symlinkSync(outside, path.join(linked, 'api', 'linked-dir'), 'junction');
  } catch {
    linkedCreated = false;
  }
  if (linkedCreated) {
    const out = path.join(root, 'out-link');
    const failure = expectCliFailure([...baseArgs(linked, installer, out)], /link|symbolic|unsupported/i);
    assert.equal(failure.stdout, '');
    if (fs.existsSync(out)) assert.deepEqual(fs.readdirSync(out), []);
  }
});

test('extraction binds the exact compressed bytes read by the worker to the expected digest', async (t) => {
  const root = tempRoot(t);
  const file = path.join(root, 'runtime.tar.gz');
  await createFastRuntimeArchive({ runtimeDir: runtimeTree(root, '1.10.0'), file, tar });
  const destination = path.join(root, 'staging');
  await assert.rejects(extractRuntimeArchive({ archive: file, destination, tar, expectedSha256: '0'.repeat(64) }), {
    code: 'ARCHIVE_CHECKSUM_MISMATCH',
  });
});

test('single-track CLI publishes only fullInstaller', async (t) => {
  const root = tempRoot(t);
  const installer = installerFile(root);
  const out = path.join(root, 'out');
  const result = runCli([
    '--installer',
    installer,
    '--out-dir',
    out,
    '--version',
    '1.10.1',
    '--channel',
    'beta',
    '--base-url',
    'https://mirror.example.com/releases/',
    '--release-notes',
    'installer only',
    '--copy-installer',
  ]);
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'update-manifest.json'), 'utf8'));
  assert.deepEqual(Object.keys(manifest).sort(), [
    'channel',
    'fullInstaller',
    'publishedAt',
    'releaseNotes',
    'version',
  ]);
  assert.equal(Object.hasOwn(manifest, 'fastRuntime'), false);
  assert.equal(manifest.channel, 'beta');
  assert.equal(manifest.releaseNotes, 'installer only');
  assert.deepEqual(fs.readdirSync(out).sort(), ['ClowderAI-Setup-1.10.0.exe', 'update-manifest.json']);
  assert.equal(
    manifest.fullInstaller['win32-x64'].url,
    'https://mirror.example.com/releases/ClowderAI-Setup-1.10.0.exe',
  );

  const explicit = await run([
    '--installer',
    installer,
    '--out-dir',
    path.join(root, 'explicit'),
    '--version',
    '1.10.2',
    '--channel',
    'stable',
    '--installer-url',
    'https://downloads.example.com/ClowderAI-Setup.exe',
  ]);
  assert.equal(explicit.manifest.fullInstaller['win32-x64'].url, 'https://downloads.example.com/ClowderAI-Setup.exe');
  assert.equal(fs.existsSync(path.join(root, 'explicit', 'ClowderAI-Setup-1.10.0.exe')), false);
});

test('CLI never overwrites already published artifacts', (t) => {
  const root = tempRoot(t);
  const runtime = runtimeTree(root, '1.10.0');
  const installer = installerFile(root);
  const out = path.join(root, 'out');
  const args = baseArgs(runtime, installer, out);
  assert.equal(runCli(args).status, 0);
  const manifestPath = path.join(out, 'update-manifest.json');
  const before = fs.readFileSync(manifestPath);
  const archive = JSON.parse(before).fastRuntime[key];
  const archivePath = path.join(out, archive.assetName);
  const archiveBefore = fs.readFileSync(archivePath);

  const second = expectCliFailure(args, /Refusing to overwrite existing output/);
  assert.match(second.stderr, /update-manifest\.json/);
  assert.deepEqual(fs.readFileSync(manifestPath), before);
  assert.deepEqual(fs.readFileSync(archivePath), archiveBefore);

  const singleOut = path.join(root, 'single');
  const single = [
    '--installer',
    installer,
    '--out-dir',
    singleOut,
    '--version',
    '1.10.1',
    '--channel',
    'stable',
    '--base-url',
    'https://updates.example.com/',
  ];
  assert.equal(runCli(single).status, 0);
  expectCliFailure(single, /Refusing to overwrite existing output/);
  assert.deepEqual(fs.readdirSync(singleOut), ['update-manifest.json']);
});

test('CLI accepts https and loopback/private http, rejects file: and public http', async (t) => {
  const root = tempRoot(t);
  const installer = installerFile(root);
  const accepted = [
    'https://updates.example.com/releases/',
    'http://127.0.0.1:8099/releases/',
    'http://localhost:8099/releases/',
    'http://192.168.1.20/releases/',
    'http://10.4.5.6/releases/',
    'http://[::1]:8099/releases/',
  ];
  for (const [index, baseUrl] of accepted.entries()) {
    const out = path.join(root, `accepted-${index}`);
    const result = await run([
      '--installer',
      installer,
      '--out-dir',
      out,
      '--version',
      '1.10.0',
      '--channel',
      'stable',
      '--base-url',
      baseUrl,
    ]);
    assert.equal(result.manifest.fullInstaller[key].url, new URL('ClowderAI-Setup-1.10.0.exe', baseUrl).toString());
  }
  const rejected = [
    'file:///C:/updates/',
    'http://updates.example.com/releases/',
    'ftp://updates.example.com/releases/',
    'http://203.0.113.10/releases/',
    'http://169.254.1.20/releases/',
    'http://updates.localhost/releases/',
    'http://[fd12::1]/releases/',
    'https://user:secret@updates.example.com/releases/',
  ];
  for (const [index, baseUrl] of rejected.entries()) {
    await assert.rejects(
      run([
        '--installer',
        installer,
        '--out-dir',
        path.join(root, `rejected-${index}`),
        '--version',
        '1.10.0',
        '--channel',
        'stable',
        '--base-url',
        baseUrl,
      ]),
      /must use https|must not embed credentials|Invalid base-url/,
    );
  }
  const cliFailure = expectCliFailure(
    [
      '--installer',
      installer,
      '--out-dir',
      path.join(root, 'cli-file'),
      '--version',
      '1.10.0',
      '--channel',
      'stable',
      '--base-url',
      'file:///C:/updates/',
    ],
    /must use https/,
  );
  assert.doesNotMatch(cliFailure.stderr, /at .*create-client-update/);
});

test('CLI rejects incomplete runtime trees and invalid arguments before publishing', async (t) => {
  const root = tempRoot(t);
  const installer = installerFile(root);
  const complete = runtimeTree(root, '1.10.0');
  const cases = [];
  for (const [option, value, reason] of [
    ['--entry', 'packages/mcp-server/dist/index.js', /entry/i],
    ['--runtime-name', 'runtime.zip', /tar\.gz/],
    ['--installer-name', 'installer.txt', /\.exe/],
    ['--runtime-url', 'https://other.example.com/runtime.tar.gz', /same origin/],
    ['--release-notes', '\\'.repeat(270_000), /512 KiB/],
  ]) {
    const out = path.join(root, option);
    await assert.rejects(run([...baseArgs(complete, installer, out), option, value]), reason);
    assert.equal(fs.existsSync(path.join(out, 'update-manifest.json')), false);
  }

  const missingBuildId = runtimeTree(path.join(root, 'a'), '1.10.0');
  fs.rmSync(path.join(missingBuildId, 'packages/web/.next/BUILD_ID'));
  cases.push([baseArgs(missingBuildId, installer, path.join(root, 'out-a')), /BUILD_ID/]);

  const missingMcp = runtimeTree(path.join(root, 'b'), '1.10.0');
  fs.rmSync(path.join(missingMcp, 'packages/mcp-server/dist/index.js'));
  cases.push([baseArgs(missingMcp, installer, path.join(root, 'out-b')), /mcp-server/]);

  const missingEntry = runtimeTree(path.join(root, 'c'), '1.10.0');
  fs.rmSync(path.join(missingEntry, 'packages/api/dist/index.js'));
  cases.push([baseArgs(missingEntry, installer, path.join(root, 'out-c')), /index\.js/]);

  for (const [args, pattern] of cases) {
    const result = expectCliFailure(args, pattern);
    assert.equal(result.stdout, '');
  }

  expectCliFailure(
    [
      '--installer',
      installer,
      '--out-dir',
      path.join(root, 'out-version'),
      '--version',
      'v1.10.0',
      '--channel',
      'stable',
      '--base-url',
      'https://updates.example.com/',
    ],
    /Invalid version/,
  );
  expectCliFailure(
    [
      '--installer',
      installer,
      '--out-dir',
      path.join(root, 'out-range'),
      '--version',
      '1.10.0',
      '--channel',
      'stable',
      '--base-url',
      'https://updates.example.com/',
      '--runtime-dir',
      complete,
      '--min-shell',
      '2.0.0',
      '--max-shell',
      '1.0.0',
    ],
    /--min-shell must not exceed --max-shell/,
  );
  expectCliFailure(
    [
      '--installer',
      installer,
      '--out-dir',
      path.join(root, 'out-unknown'),
      '--version',
      '1.10.0',
      '--channel',
      'stable',
      '--base-url',
      'https://updates.example.com/',
      '--bogus',
    ],
    /Unknown option|bogus/,
  );
  const outDirs = ['out-a', 'out-b', 'out-c', 'out-version', 'out-range', 'out-unknown'];
  for (const name of outDirs) {
    const out = path.join(root, name);
    if (fs.existsSync(out)) assert.deepEqual(fs.readdirSync(out), [], `${name} must stay empty`);
  }
});

test('CLI only loads tar from trusted node/npm, never from the runtime directory', (t) => {
  const root = tempRoot(t);
  const runtime = runtimeTree(root, '1.10.0');
  const marker = path.join(root, 'poison-loaded');
  const poison = path.join(runtime, 'node', 'node_modules', 'npm', 'node_modules', 'tar');
  writeTree(path.dirname(poison), {
    'tar/index.js':
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'loaded');\n` +
      'module.exports = { c() {}, x() {}, t() {} };\n',
  });
  const installer = installerFile(root);
  const result = runCli(
    [
      ...baseArgs(runtime, installer, path.join(root, 'out')),
      '--runtime-name',
      'clowder-fast-runtime-1.10.0-win32-x64.tar.gz',
    ],
    { POISON_MARKER: marker },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(marker), false, 'runtime-shipped tar code must never be loaded');
  assert.ok(JSON.parse(result.stdout).manifest.fastRuntime);
});

function tarHeader(name, { size = 0, type = '0', linkname = '' } = {}) {
  const header = Buffer.alloc(512);
  const put = (value, offset, length) => header.write(value, offset, length, 'utf8');
  put(name, 0, 100);
  put('0000644\0', 100, 8);
  put('0000000\0', 108, 8);
  put('0000000\0', 116, 8);
  put(`${size.toString(8).padStart(11, '0')}\0`, 124, 12);
  put('00000000000\0', 136, 12);
  put('        ', 148, 8);
  put(type, 156, 1);
  put(linkname, 157, 100);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  put('root', 265, 32);
  put('root', 297, 32);
  let sum = 0;
  for (const byte of header) sum += byte;
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return header;
}

function buildTar(entries) {
  const chunks = [];
  for (const entry of entries) {
    const content = Buffer.from(entry.content ?? '');
    const size = entry.size ?? content.length;
    chunks.push(tarHeader(entry.name, { size, type: entry.type ?? '0', linkname: entry.linkname ?? '' }));
    if (content.length) {
      chunks.push(content);
      const padding = (512 - (content.length % 512)) % 512;
      if (padding) chunks.push(Buffer.alloc(padding));
    }
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

test('archive extraction rejects traversal, drive paths, links, duplicates and oversized entries', async (t) => {
  const root = tempRoot(t, 'client-update-malicious-');
  const cases = [
    ['traversal', [{ name: '../escape.txt', content: 'x' }], 'UNSAFE_ARCHIVE_PATH'],
    ['absolute', [{ name: '/etc/passwd', content: 'x' }], 'UNSAFE_ARCHIVE_PATH'],
    ['drive', [{ name: 'C:/Windows/evil.js', content: 'x' }], 'UNSAFE_ARCHIVE_PATH'],
    ['backslash-traversal', [{ name: '..\\..\\escape.txt', content: 'x' }], 'UNSAFE_ARCHIVE_PATH'],
    ['empty-segment', [{ name: 'packages//api/index.js', content: 'x' }], 'UNSAFE_ARCHIVE_PATH'],
    ['trailing-dot', [{ name: 'packages/api/dist/evil.', content: 'x' }], 'UNSAFE_ARCHIVE_PATH'],
    [
      'duplicate',
      [
        { name: 'packages/api/dist/index.js', content: 'a' },
        { name: 'packages/api/dist/index.js', content: 'b' },
      ],
      'UNSAFE_ARCHIVE_ENTRY',
    ],
    [
      'symlink',
      [
        { name: 'packages/api/dist/index.js', content: 'x' },
        { name: 'packages/api/dist/link.js', type: '2', linkname: '../../../escape.txt' },
      ],
      'UNSAFE_ARCHIVE_ENTRY',
    ],
    ['outside-runtime', [{ name: 'packages/rogue/index.js', content: 'x' }], 'UNSAFE_ARCHIVE_ENTRY'],
    [
      'oversized',
      [{ name: 'packages/api/big.bin', size: MAX_EXTRACTED_BYTES + 1 }],
      ['ARCHIVE_TOO_LARGE', 'TAR_BAD_ARCHIVE'],
    ],
  ];
  for (const [name, entries, expected] of cases) {
    const codes = Array.isArray(expected) ? expected : [expected];
    const archive = path.join(root, `${name}.tar`);
    fs.writeFileSync(archive, buildTar(entries));
    await assert.rejects(
      extractRuntimeArchive({ archive, destination: path.join(root, `out-${name}`), tar }),
      (error) => codes.includes(error.code),
      `${name} should be rejected with ${codes.join(' or ')}`,
    );
    assert.equal(fs.existsSync(path.join(root, 'escape.txt')), false);
  }
});

test('createFastRuntimeArchive refuses existing output and incomplete trees', async (t) => {
  const root = tempRoot(t);
  const runtime = runtimeTree(root, '1.10.0');
  const first = path.join(root, 'first.tar.gz');
  await createFastRuntimeArchive({ runtimeDir: runtime, file: first, tar, includeNodeModules: true });
  assert.ok(fs.statSync(first).size > 0);
  await assert.rejects(
    createFastRuntimeArchive({ runtimeDir: runtime, file: first, tar }),
    (error) => error.code === 'OUTPUT_EXISTS',
  );

  const incomplete = runtimeTree(path.join(root, 'incomplete'), '1.10.0');
  fs.rmSync(path.join(incomplete, 'packages/mcp-server'), { recursive: true });
  await assert.rejects(
    createFastRuntimeArchive({ runtimeDir: incomplete, file: path.join(root, 'incomplete.tar.gz'), tar }),
    (error) => error.code === 'INCOMPLETE_RUNTIME',
  );
  assert.equal(fs.existsSync(path.join(root, 'incomplete.tar.gz')), false);
});
