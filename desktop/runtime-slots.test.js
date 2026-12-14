'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');

const { createRuntimeSlots } = require('./runtime-slots');
const { createFastRuntimeArchive, hashInventory, walkTree } = require('./scripts/fast-runtime-archive.cjs');

const npmCli = path.join(
  path.dirname(process.execPath),
  process.platform === 'win32' ? 'node_modules/npm/bin/npm-cli.js' : '../lib/node_modules/npm/bin/npm-cli.js',
);
const tar = createRequire(npmCli)('tar');

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-slots-test-'));
}

function writeRuntimeSource(root, version, { desktop = true } = {}) {
  const source = path.join(root, `source-${version}-${crypto.randomBytes(4).toString('hex')}`);
  const write = (relative, contents) => {
    const file = path.join(source, ...relative.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  };
  write('packages/api/dist/index.js', `console.log(${JSON.stringify(version)});\n`);
  if (desktop) write('packages/api/dist/index.desktop.js', `console.log('desktop ${version}');\n`);
  write('packages/web/.next/BUILD_ID', `${version}-build`);
  write('packages/web/static/chunk.js', `export const version = ${JSON.stringify(version)};\n`);
  write('packages/mcp-server/dist/index.js', `console.log('mcp ${version}');\n`);
  write('node_modules/dependency/index.js', 'module.exports = 1;\n');
  return source;
}

async function makeArchive(root, version, options) {
  const source = writeRuntimeSource(root, version, options);
  const archive = path.join(root, `fast-runtime-${version}-${crypto.randomBytes(4).toString('hex')}.tar.gz`);
  await createFastRuntimeArchive({ runtimeDir: source, file: archive, tar, includeNodeModules: true });
  const bytes = fs.readFileSync(archive);
  return { archive, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}

function targetFor(version, artifact, overrides = {}) {
  return {
    targetVersion: version,
    kind: 'fast-runtime',
    url: 'https://updates.invalid/fast-runtime.tar.gz',
    sha256: artifact.sha256,
    size: artifact.size,
    assetName: `fast-runtime-${version}.tar.gz`,
    shellVersion: '1.0.0',
    minShellVersion: '1.0.0',
    maxShellVersion: '1.5.0',
    entry: 'packages/api/dist/index.js',
    ...overrides,
  };
}

function setup(shellVersion = '1.0.0') {
  const root = tempRoot();
  const installRoot = path.join(root, 'install');
  const userDataRoot = path.join(root, 'user-data');
  fs.mkdirSync(path.join(installRoot, 'packages', 'api', 'dist'), { recursive: true });
  fs.writeFileSync(path.join(installRoot, 'packages', 'api', 'dist', 'index.js'), 'installed baseline');
  fs.mkdirSync(userDataRoot, { recursive: true });
  const factory = (shell = shellVersion) => createRuntimeSlots({ userDataRoot, installRoot, shellVersion: shell });
  return {
    root,
    installRoot,
    userDataRoot,
    slots: factory(),
    factory,
    stateFile: path.join(userDataRoot, 'runtime-slots', 'active-runtime.json'),
  };
}

async function listenHealth(ok) {
  const server = http.createServer((request, response) => {
    const healthy = ok && request.url === '/health';
    response.writeHead(healthy ? 200 : 503, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: healthy }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/health`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function probe(url) {
  return new Promise((resolve) => {
    const request = http.get(url, { timeout: 1_000 }, (response) => {
      let body = '';
      response.on('data', (chunk) => {
        body += chunk;
      });
      response.on('end', () => {
        try {
          resolve(response.statusCode === 200 && JSON.parse(body).ok === true);
        } catch {
          resolve(false);
        }
      });
    });
    request.on('error', () => resolve(false));
    request.on('timeout', () => {
      request.destroy();
      resolve(false);
    });
  });
}

async function stageAndActivate(context, version, artifact, overrides) {
  const receipt = await context.slots.stage(artifact.archive, targetFor(version, artifact, overrides));
  await context.slots.verify(receipt);
  await context.slots.activate(receipt);
  return receipt;
}

async function cleanup(root) {
  fs.rmSync(root, { recursive: true, force: true });
}

test('initial state is the installed baseline, not a physical slot', () => {
  const context = setup();
  try {
    const state = context.slots.read();
    assert.equal(state.activeSlot, 'a');
    assert.equal(state.previousSlot, null);
    assert.equal(state.version, null);
    assert.equal(state.pendingTrial, false);
    assert.deepEqual(state.failedVersions, []);
    assert.equal(state.activeKind, 'install');
    assert.equal(context.slots.resolveRoot(), context.installRoot);
    assert.equal(fs.existsSync(context.stateFile), true);
  } finally {
    cleanup(context.root);
  }
});

test('stage, verify, activate and confirm a real archive behind a live /health probe', async () => {
  const context = setup();
  const health = await listenHealth(true);
  try {
    const artifact = await makeArchive(context.root, '1.1.0');
    const receipt = await context.slots.stage(artifact.archive, targetFor('1.1.0', artifact));
    assert.equal(receipt.slot, 'b');
    assert.equal(receipt.version, '1.1.0');
    assert.ok(
      fs.existsSync(
        path.join(context.userDataRoot, 'runtime-slots', 'slot-b', 'packages', 'api', 'dist', 'index.desktop.js'),
      ),
    );

    // Staging into the inactive slot must not make resolveRoot load it yet.
    assert.equal(context.slots.read().activeSlot, 'a');
    assert.equal(context.slots.resolveRoot(), context.installRoot);

    await assert.rejects(context.slots.verify({ ...receipt }), (error) => error.code === 'RECEIPT_MISMATCH');
    const verified = await context.slots.verify(receipt);
    assert.equal(verified.ok, true);
    assert.equal(verified.treeSha256, receipt.treeSha256);

    const activated = await context.slots.activate(receipt);
    assert.equal(activated.activeSlot, 'b');
    assert.equal(activated.previousSlot, 'a');
    assert.equal(activated.pendingTrial, true);
    assert.equal(context.slots.resolveRoot(), path.join(context.userDataRoot, 'runtime-slots', 'slot-b'));

    const forged = await context.slots.verify({ ...receipt, version: '9.9.9' }).then(
      () => null,
      (error) => error,
    );
    assert.equal(forged?.code, 'RECEIPT_MISMATCH');
    const forgedActivate = await context.slots.activate({ ...receipt, treeSha256: '0'.repeat(64) }).then(
      () => null,
      (error) => error,
    );
    assert.equal(forgedActivate?.code, 'RECEIPT_MISMATCH');

    const started = context.slots.beginTrial();
    assert.equal(started.trial, true);
    assert.equal(started.firstStart, true);
    assert.equal(context.slots.beginTrial().alreadyStarted, true);

    const confirmed = await context.slots.confirmTrial({
      probeHealth: () => probe(health.url),
      // Matches runtime-trial.js, which passes Promise.all([start(), ready]).
      rendererReady: Promise.all([Promise.resolve({ ok: true }), Promise.resolve()]),
      timeoutMs: 5_000,
      pollIntervalMs: 50,
    });
    assert.equal(confirmed.confirmed, true);
    assert.equal(confirmed.health, true);
    assert.equal(confirmed.renderer, true);
    assert.equal(context.slots.read().pendingTrial, false);
    assert.equal(context.slots.resolveRoot(), path.join(context.userDataRoot, 'runtime-slots', 'slot-b'));
  } finally {
    await health.close();
    cleanup(context.root);
  }
});

test('unhealthy /health rolls back, keeps the bad slot and blocks that version', async () => {
  const context = setup();
  const health = await listenHealth(false);
  try {
    const bad = await makeArchive(context.root, '1.2.0');
    await stageAndActivate(context, '1.2.0', bad);
    context.slots.beginTrial();
    const result = await context.slots.confirmTrial({
      probeHealth: () => probe(health.url),
      rendererReady: Promise.resolve(true),
      timeoutMs: 300,
      pollIntervalMs: 25,
    });
    assert.equal(result.confirmed, false);
    assert.equal(result.reason, 'trial_health_failed');
    assert.equal(result.activeSlot, 'a');
    assert.equal(result.version, null);
    const state = context.slots.read();
    assert.deepEqual(state.failedVersions, ['1.2.0']);
    assert.equal(state.pendingTrial, false);
    assert.equal(context.slots.resolveRoot(), context.installRoot);
    // The failed slot is left on disk because its process may still be running.
    assert.equal(fs.existsSync(path.join(context.userDataRoot, 'runtime-slots', 'slot-b')), true);

    await assert.rejects(
      context.slots.stage(bad.archive, targetFor('1.2.0', bad)),
      (error) => error.code === 'FAILED_VERSION',
    );

    // The next good stage replaces the failed inactive slot.
    const next = await makeArchive(context.root, '1.2.1');
    const receipt = await context.slots.stage(next.archive, targetFor('1.2.1', next));
    assert.equal(receipt.slot, 'b');
    assert.equal(await context.slots.verify(receipt).then(() => true), true);
  } finally {
    await health.close();
    cleanup(context.root);
  }
});

test('renderer readiness is mandatory even when /health is good', async () => {
  const context = setup();
  const health = await listenHealth(true);
  try {
    const artifact = await makeArchive(context.root, '1.3.0');
    await stageAndActivate(context, '1.3.0', artifact);
    context.slots.beginTrial();
    const result = await context.slots.confirmTrial({
      probeHealth: () => probe(health.url),
      rendererReady: false,
      timeoutMs: 300,
      pollIntervalMs: 25,
    });
    assert.equal(result.confirmed, false);
    assert.equal(result.reason, 'trial_renderer_failed');
    assert.equal(result.activeSlot, 'a');
    assert.deepEqual(context.slots.read().failedVersions, ['1.3.0']);
  } finally {
    await health.close();
    cleanup(context.root);
  }
});

test('a second process start rolls back an unconfirmed trial as a crash', async () => {
  const context = setup();
  try {
    const artifact = await makeArchive(context.root, '1.4.0');
    await stageAndActivate(context, '1.4.0', artifact);
    assert.equal(context.slots.beginTrial().trial, true);

    const restarted = context.factory();
    const result = restarted.beginTrial();
    assert.equal(result.trial, false);
    assert.equal(result.rolledBack, true);
    assert.equal(result.reason, 'trial_crashed');
    assert.equal(restarted.read().activeSlot, 'a');
    assert.equal(restarted.read().version, null);
    assert.deepEqual(restarted.read().failedVersions, ['1.4.0']);
    assert.equal(fs.existsSync(path.join(context.userDataRoot, 'runtime-slots', 'slot-b')), true);
    assert.equal(restarted.resolveRoot(), context.installRoot);
  } finally {
    cleanup(context.root);
  }
});

test('failed whole-tree verification invalidates activation, including changes outside key entries', async () => {
  const context = setup();
  try {
    const artifact = await makeArchive(context.root, '1.5.0');
    const receipt = await context.slots.stage(artifact.archive, targetFor('1.5.0', artifact));
    const slotRoot = path.join(context.userDataRoot, 'runtime-slots', 'slot-b');

    fs.appendFileSync(path.join(slotRoot, 'packages', 'api', 'dist', 'index.js'), '// tampered\n');
    await assert.rejects(context.slots.verify(receipt), (error) => error.code === 'RUNTIME_SLOT_TAMPERED');
    await assert.rejects(context.slots.activate(receipt), (error) => error.code === 'RUNTIME_SLOT_TAMPERED');
    assert.equal(context.slots.read().pendingTrial, false);

    const clean = await makeArchive(context.root, '1.5.1');
    const nextReceipt = await context.slots.stage(clean.archive, targetFor('1.5.1', clean));
    const nextSlot = path.join(context.userDataRoot, 'runtime-slots', 'slot-b');
    fs.appendFileSync(path.join(nextSlot, 'packages', 'web', 'static', 'chunk.js'), '// non-key tamper\n');
    await assert.rejects(context.slots.verify(nextReceipt), (error) => error.code === 'RUNTIME_SLOT_TAMPERED');
    await assert.rejects(context.slots.activate(nextReceipt), (error) => error.code === 'RUNTIME_SLOT_TAMPERED');
    assert.equal(context.slots.read().activeSlot, 'a');
    assert.equal(context.slots.read().pendingTrial, false);
  } finally {
    cleanup(context.root);
  }
});

test('same-size changes to the desktop entry after activation cannot boot the candidate', async () => {
  const context = setup();
  try {
    const artifact = await makeArchive(context.root, '1.5.2');
    await stageAndActivate(context, '1.5.2', artifact);
    const entry = path.join(context.slots.resolveRoot(), 'packages/api/dist/index.desktop.js');
    fs.writeFileSync(entry, Buffer.alloc(fs.statSync(entry).size));
    const restarted = context.factory();
    restarted.beginTrial();
    assert.equal(restarted.resolveRoot(), context.installRoot);
    assert.deepEqual(restarted.read().failedVersions, ['1.5.2']);
  } finally {
    cleanup(context.root);
  }
});

test('two consecutive rounds B then A never load the pre-staged slot before activation', async () => {
  const context = setup();
  const health = await listenHealth(true);
  try {
    const first = await makeArchive(context.root, '1.6.0');
    await stageAndActivate(context, '1.6.0', first);
    context.slots.beginTrial();
    assert.equal(
      (
        await context.slots.confirmTrial({
          probeHealth: () => probe(health.url),
          rendererReady: true,
          timeoutMs: 2_000,
          pollIntervalMs: 25,
        })
      ).confirmed,
      true,
    );

    const second = await makeArchive(context.root, '1.7.0');
    const receipt = await context.slots.stage(second.archive, targetFor('1.7.0', second));
    assert.equal(receipt.slot, 'a');
    // B is still active while A contains the next runtime: resolveRoot must
    // return B, not the staged A.
    assert.equal(context.slots.read().version, '1.6.0');
    assert.equal(context.slots.resolveRoot(), path.join(context.userDataRoot, 'runtime-slots', 'slot-b'));
    await context.slots.verify(receipt);
    const activated = await context.slots.activate(receipt);
    assert.equal(activated.activeSlot, 'a');
    assert.equal(activated.previousSlot, 'b');
    assert.equal(context.slots.resolveRoot(), path.join(context.userDataRoot, 'runtime-slots', 'slot-a'));
    context.slots.beginTrial();
    assert.equal(
      (
        await context.slots.confirmTrial({
          probeHealth: () => probe(health.url),
          rendererReady: Promise.resolve(true),
          timeoutMs: 2_000,
          pollIntervalMs: 25,
        })
      ).confirmed,
      true,
    );

    const rolledBack = context.slots.rollback('manual rollback');
    assert.equal(rolledBack.rolledBack, true);
    assert.equal(rolledBack.activeSlot, 'b');
    assert.equal(rolledBack.version, '1.6.0');
    assert.ok(context.slots.read().failedVersions.includes('1.7.0'));
    // The bad slot is retained, not deleted.
    assert.equal(fs.existsSync(path.join(context.userDataRoot, 'runtime-slots', 'slot-a')), true);
  } finally {
    await health.close();
    cleanup(context.root);
  }
});

test('restaging the inactive slot invalidates the old receipt', async () => {
  const context = setup();
  try {
    const first = await makeArchive(context.root, '1.8.0');
    const oldReceipt = await context.slots.stage(first.archive, targetFor('1.8.0', first));
    const second = await makeArchive(context.root, '1.8.1');
    const newReceipt = await context.slots.stage(second.archive, targetFor('1.8.1', second));
    assert.equal(newReceipt.slot, 'b');
    await assert.rejects(context.slots.verify(oldReceipt), (error) => error.code === 'RECEIPT_MISMATCH');
    assert.equal((await context.slots.verify(newReceipt)).version, '1.8.1');
    assert.equal(context.slots.resolveRoot(), context.installRoot);
  } finally {
    cleanup(context.root);
  }
});

test('a shell upgrade invalidates old slots and rebinds to the new baseline', async () => {
  const context = setup('1.0.0');
  const health = await listenHealth(true);
  try {
    const first = await makeArchive(context.root, '1.9.0');
    await stageAndActivate(context, '1.9.0', first);
    context.slots.beginTrial();
    assert.equal(
      (
        await context.slots.confirmTrial({
          probeHealth: () => probe(health.url),
          rendererReady: true,
          timeoutMs: 2_000,
          pollIntervalMs: 25,
        })
      ).confirmed,
      true,
    );
    assert.equal(context.slots.read().version, '1.9.0');

    const upgraded = context.factory('1.1.0');
    const state = upgraded.read();
    assert.equal(state.activeSlot, 'a');
    assert.equal(state.previousSlot, null);
    assert.equal(state.version, null);
    assert.equal(state.pendingTrial, false);
    assert.equal(upgraded.resolveRoot(), context.installRoot);
    assert.equal(fs.existsSync(path.join(context.userDataRoot, 'runtime-slots', 'slot-b')), true);

    const second = await makeArchive(context.root, '2.0.0');
    const receipt = await upgraded.stage(
      second.archive,
      targetFor('2.0.0', second, {
        shellVersion: '1.1.0',
        minShellVersion: '1.1.0',
        maxShellVersion: '1.9.0',
      }),
    );
    assert.equal(receipt.slot, 'b');
    await upgraded.verify(receipt);
    await upgraded.activate(receipt);
    upgraded.beginTrial();
    assert.equal(
      (
        await upgraded.confirmTrial({
          probeHealth: () => probe(health.url),
          rendererReady: true,
          timeoutMs: 2_000,
          pollIntervalMs: 25,
        })
      ).confirmed,
      true,
    );
    assert.equal(upgraded.read().version, '2.0.0');
  } finally {
    await health.close();
    cleanup(context.root);
  }
});

test('corrupt or path-injecting pointers fall back to the baseline without loading staged slots', async () => {
  const context = setup();
  try {
    const artifact = await makeArchive(context.root, '2.1.0');
    await context.slots.stage(artifact.archive, targetFor('2.1.0', artifact));
    assert.equal(context.slots.resolveRoot(), context.installRoot);

    fs.writeFileSync(context.stateFile, '{not json');
    const corrupt = context.factory();
    assert.equal(corrupt.resolveRoot(), context.installRoot);
    assert.equal(corrupt.read().activeSlot, 'a');
    assert.equal(corrupt.read().version, null);
    assert.equal(fs.existsSync(path.join(context.userDataRoot, 'runtime-slots', 'slot-b')), true);

    fs.writeFileSync(
      context.stateFile,
      JSON.stringify({
        schemaVersion: 1,
        shellVersion: '1.0.0',
        activeSlot: '../../outside',
        previousSlot: '../outside',
        version: '2.1.0',
        pendingTrial: true,
        failedVersions: ['bad-version'],
      }),
    );
    const injected = context.factory();
    assert.equal(injected.resolveRoot(), context.installRoot);
    const state = injected.read();
    assert.equal(state.activeSlot, 'a');
    assert.equal(state.previousSlot, null);
    assert.equal(state.version, null);
    assert.equal(state.pendingTrial, false);

    fs.writeFileSync(
      context.stateFile,
      JSON.stringify({
        schemaVersion: 1,
        shellVersion: '1.0.0',
        activeSlot: 'b',
        previousSlot: null,
        version: '9.9.9',
        pendingTrial: true,
        failedVersions: [],
      }),
    );
    const mismatch = context.factory();
    assert.equal(mismatch.resolveRoot(), context.installRoot);
    assert.equal(mismatch.read().activeSlot, 'a');
    assert.deepEqual(mismatch.read().failedVersions, ['9.9.9']);

    await assert.rejects(
      mismatch.stage(artifact.archive, targetFor('2.1.1', artifact, { entry: '../escape.js' })),
      (error) => error.code === 'UNSAFE_ARCHIVE_PATH' || error.code === 'INVALID_ENTRY',
    );
  } finally {
    cleanup(context.root);
  }
});

test('walkTree hashes empty and read-buffer-boundary files against the full digest', () => {
  const root = tempRoot();
  const MiB = 1024 * 1024;
  const payload = crypto.randomBytes(3 * MiB + 7);
  const expectedFiles = [
    { path: 'empty.js', contents: Buffer.alloc(0) },
    { path: 'boundary/block-minus-one.bin', contents: payload.subarray(0, MiB - 1) },
    { path: 'boundary/block.bin', contents: payload.subarray(0, MiB) },
    { path: 'boundary/block-plus-one.bin', contents: payload.subarray(0, MiB + 1) },
    { path: 'boundary/multi-block.bin', contents: payload },
    { path: 'latin-name-\u00e9.js', contents: Buffer.from('unicode path') },
  ];
  try {
    for (const file of expectedFiles) {
      const absolute = path.join(root, ...file.path.split('/'));
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, file.contents);
    }
    const tree = walkTree(root);
    const expected = expectedFiles
      .map((file) => ({
        path: file.path,
        size: file.contents.length,
        sha256: crypto.createHash('sha256').update(file.contents).digest('hex'),
      }))
      .sort((a, b) => a.path.localeCompare(b.path));
    assert.deepEqual(tree.files, expected);
    assert.equal(tree.files.find((file) => file.path === 'empty.js').size, 0);
    assert.equal(
      tree.files.find((file) => file.path === 'empty.js').sha256,
      crypto.createHash('sha256').update('').digest('hex'),
    );
    assert.equal(tree.bytes, expected.reduce((total, file) => total + file.size, 0));
    assert.deepEqual(tree.dirs, ['boundary']);
    const canonical = JSON.stringify({
      files: expected.map(({ path: file, size, sha256 }) => ({ path: file, size, sha256 })),
      dirs: ['boundary'],
    });
    assert.equal(hashInventory(tree), crypto.createHash('sha256').update(canonical).digest('hex'));
  } finally {
    cleanup(root);
  }
});

test('walkTree full digest catches same-size edits and rejects links', () => {
  const root = tempRoot();
  try {
    const file = path.join(root, 'chunk.js');
    fs.writeFileSync(file, 'export const value = 1;\n');
    fs.mkdirSync(path.join(root, 'nested'));
    const before = walkTree(root);
    const beforeDigest = hashInventory(before);

    // Same length, one byte different: only the content hash can notice.
    fs.writeFileSync(file, 'export const value = 2;\n');
    const after = walkTree(root);
    assert.equal(after.files[0].size, before.files[0].size);
    assert.notEqual(after.files[0].sha256, before.files[0].sha256);
    assert.notEqual(hashInventory(after), beforeDigest);

    let linked = true;
    try {
      fs.symlinkSync(path.join(root, 'nested'), path.join(root, 'nested-link'), 'junction');
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EINVAL'].includes(error.code)) throw error;
      linked = false;
    }
    if (linked) {
      assert.throws(() => walkTree(root), (error) => error.code === 'UNSAFE_RUNTIME_TREE' && /link/.test(error.message));
    }
  } finally {
    cleanup(root);
  }
});

test('rejects size and checksum mismatches before touching a slot', async () => {
  const context = setup();
  try {
    const artifact = await makeArchive(context.root, '2.2.0');
    await assert.rejects(
      context.slots.stage(artifact.archive, targetFor('2.2.0', artifact, { size: artifact.size + 1 })),
      (error) => error.code === 'ARCHIVE_SIZE_MISMATCH',
    );
    await assert.rejects(
      context.slots.stage(artifact.archive, targetFor('2.2.0', artifact, { sha256: 'a'.repeat(64) })),
      (error) => error.code === 'ARCHIVE_CHECKSUM_MISMATCH',
    );
    assert.equal(fs.existsSync(path.join(context.userDataRoot, 'runtime-slots', 'slot-b')), false);
    assert.equal(context.slots.resolveRoot(), context.installRoot);
  } finally {
    cleanup(context.root);
  }
});
