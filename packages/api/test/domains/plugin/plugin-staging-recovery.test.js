import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { pluginStartFailureReport } from '../../../dist/domains/plugin/diagnostics/plugin-start-failure.js';
import { ExternalPluginLifecycleService } from '../../../dist/domains/plugin/external-plugin-lifecycle.js';
import {
  stageVerifiedPackageArchive,
  stageVerifiedPackageContent,
} from '../../../dist/domains/plugin/external-runtime/package-staging.js';
import { ExternalPluginRuntimeError } from '../../../dist/domains/plugin/external-runtime/types.js';
import { HostInventoryControlPlane } from '../../../dist/domains/plugin/host-inventory/control-plane.js';
import { MemoryPluginInventoryStore } from '../../../dist/domains/plugin/host-inventory/stores.js';

const exec = promisify(execFile);
const manifest = {
  pluginId: 'dev.test.restart-fixture',
  name: 'Restart Fixture',
  contractVersion: '0.1.0',
  version: '1.0.0',
  features: [{ id: 'source', name: 'Source', resources: [], capabilities: ['messaging.send'] }],
  runtime: { transport: 'builtin' },
};

async function archiveFixture(context, { directory = 'package', manifestValue = manifest, fileSize = 0 } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'staging-recovery-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const artifactRoot = join(root, 'archive');
  await mkdir(join(artifactRoot, directory), { recursive: true });
  await writeFile(join(artifactRoot, directory, 'manifest.json'), JSON.stringify(manifestValue));
  if (fileSize) await writeFile(join(artifactRoot, directory, 'payload.txt'), Buffer.alloc(fileSize, 'x'));
  await exec('tar', ['-czf', 'package.tgz', directory], { cwd: artifactRoot });
  const bytes = await readFile(join(artifactRoot, 'package.tgz'));
  return {
    artifactRoot,
    packagesRoot: join(root, 'stages'),
    packageDigest: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    tarBin: 'tar',
  };
}

async function enabledOnDisk(packageDigest, start) {
  const store = new MemoryPluginInventoryStore();
  const inventory = new HostInventoryControlPlane(store, { createInstanceId: () => 'pi_restart_fixture' });
  const installed = await inventory.installPackage({
    manifest,
    packagePluginId: manifest.pluginId,
    computedPackageDigest: packageDigest,
    expectedPackageDigest: packageDigest,
  });
  const lifecycle = new ExternalPluginLifecycleService({
    store,
    supervisor: { start, async stop() {} },
    onStartFailure() {},
  });
  const instanceId = installed.pluginInstanceId;
  await lifecycle.prepare(instanceId, 1);
  await store.transaction(async (transaction) => {
    const current = await transaction.instances.get(instanceId);
    assert.ok(current);
    await transaction.instances.put({ ...current, activationState: 'enabled', runtimeState: 'healthy' });
  });
  return { store, lifecycle };
}

for (const name of ['TimeoutError', 'AbortError']) {
  test(`restart retains the enabled intent when staging is interrupted by ${name}`, async (context) => {
    const input = await archiveFixture(context);
    let attempts = 0;
    let completed = false;
    let firstFailure;
    const { store, lifecycle } = await enabledOnDisk(input.packageDigest, async () => {
      attempts++;
      const controller = new AbortController();
      const staged = await stageVerifiedPackageArchive({
        ...input,
        signal: controller.signal,
        onLocatePhase(phase) {
          if (attempts === 1 && phase === 'preflight') controller.abort(new DOMException('Fixture deadline', name));
        },
      }).catch((error) => {
        firstFailure = error;
        throw error;
      });
      await staged.release();
      completed = true;
    });

    assert.equal((await lifecycle.recoverAfterRestart()).resumeRequested, 1);
    await lifecycle.drainRestartRecovery();
    const failed = (await store.snapshot()).instances[0];
    assert.equal(failed.activationState, 'enabled');
    assert.equal(failed.runtimeState, 'stopped');
    assert.equal(firstFailure?.code, 'PACKAGE_STAGING_INTERRUPTED');
    assert.equal(failed.lastRuntimeError?.code, 'UNEXPECTED_RUNTIME_FAILURE');
    assert.equal((await lifecycle.recoverAfterRestart()).resumeRequested, 1);
    await lifecycle.drainRestartRecovery();
    assert.equal(attempts, 2);
    assert.equal(completed, true);
  });
}

test(
  'a busy stage is retried without publishing partial bytes and a failed enable can resume',
  {
    skip: process.platform !== 'win32',
  },
  async (context) => {
    const input = await archiveFixture(context);
    const rename = fs.rename;
    let attempts = 0;
    let failures = ['EPERM', 'EACCES', 'EBUSY'];
    const spy = context.mock.method(fs, 'rename', async (source, target) => {
      if (source.endsWith('partial')) {
        attempts++;
        assert.equal(target, join(source, '..', 'ready'));
        const code = failures.shift();
        if (code) throw Object.assign(new Error('locked'), { code, syscall: 'rename', path: source, dest: target });
      }
      return rename(source, target);
    });
    syncBuiltinESMExports();
    context.after(() => {
      spy.mock.restore();
      syncBuiltinESMExports();
    });
    const staged = await stageVerifiedPackageArchive(input);
    assert.equal(attempts, 4);
    await staged.verifyIntegrity();
    await staged.release();
    failures = Array(4).fill('EPERM');
    let failure;
    const { store, lifecycle } = await enabledOnDisk(input.packageDigest, async () => {
      const next = await stageVerifiedPackageArchive(input).catch((err) => {
        failure = err;
        throw err;
      });
      await next.release();
    });
    const current = (await store.snapshot()).instances[0];
    const disabled = await lifecycle.disable(current.pluginInstanceId, current.lifecycleRevision);
    await assert.rejects(lifecycle.enable(current.pluginInstanceId, disabled.lifecycleRevision), {
      code: 'START_FAILED',
    });
    assert.equal(attempts, 8);
    assert.equal(failure.code, 'PACKAGE_STAGE_BUSY');
    assert.equal(failure.cause.code, 'EPERM');
    const report = pluginStartFailureReport({ ...current, phase: 'enable', occurredAt: 1, error: failure });
    assert.equal(report.stagingPhase, 'tree');
    assert.equal(report.category.code, 'PACKAGE_STAGE_BUSY');
    assert.deepEqual(report.stageRename, { from: 'partial', to: 'ready', retries: 3, code: 'EPERM' });
    assert.deepEqual(await readdir(input.packagesRoot), []);
    const failed = (await store.snapshot()).instances[0];
    assert.equal(failed.activationState, 'enabled');
    assert.equal(failed.runtimeState, 'stopped');
    assert.equal((await lifecycle.recoverAfterRestart()).resumeRequested, 1);
    await lifecycle.drainRestartRecovery();
    assert.equal(attempts, 9);
    failures = ['ENOENT'];
    await assert.rejects(stageVerifiedPackageArchive(input), { code: 'PACKAGE_AUTHORITY_MISMATCH' });
    assert.equal(attempts, 10);
    assert.deepEqual(await readdir(input.packagesRoot), []);
  },
);

test('restart retains the enabled intent when staging is temporarily locked', async () => {
  const digest = `sha512-${Buffer.alloc(64).toString('base64')}`;
  let attempts = 0;
  const { store, lifecycle } = await enabledOnDisk(digest, async () => {
    if (++attempts === 1) throw new ExternalPluginRuntimeError('PACKAGE_STAGE_BUSY', 'locked');
  });
  await lifecycle.recoverAfterRestart();
  await lifecycle.drainRestartRecovery();
  assert.equal((await store.snapshot()).instances[0].activationState, 'enabled');
  assert.equal((await lifecycle.recoverAfterRestart()).resumeRequested, 1);
  await lifecycle.drainRestartRecovery();
  assert.equal(attempts, 2);
});

test('restart retains the enabled intent when the runtime handshake times out', async () => {
  let attempts = 0;
  const packageDigest = `sha512-${Buffer.alloc(64).toString('base64')}`;
  const { store, lifecycle } = await enabledOnDisk(packageDigest, async () => {
    if (++attempts === 1) throw new ExternalPluginRuntimeError('HANDSHAKE_TIMEOUT', 'Fixture deadline');
  });

  assert.equal((await lifecycle.recoverAfterRestart()).resumeRequested, 1);
  await lifecycle.drainRestartRecovery();
  const failed = (await store.snapshot()).instances[0];
  assert.equal(failed.activationState, 'enabled');
  assert.equal(failed.runtimeState, 'stopped');
  assert.equal((await lifecycle.recoverAfterRestart()).resumeRequested, 1);
  await lifecycle.drainRestartRecovery();
  assert.equal(attempts, 2);
});

test('verified package staging keeps digest, layout and manifest rejection authoritative', async (context) => {
  const wrongLayout = await archiveFixture(context, { directory: 'unexpected-layout' });
  await assert.rejects(stageVerifiedPackageArchive(wrongLayout), { code: 'PACKAGE_AUTHORITY_MISMATCH' });
  await assert.rejects(
    stageVerifiedPackageArchive({ ...wrongLayout, packageDigest: `sha512-${Buffer.alloc(64).toString('base64')}` }),
    { code: 'PACKAGE_AUTHORITY_MISMATCH', message: /digest/ },
  );
  const invalidManifest = await archiveFixture(context, { manifestValue: { ...manifest, name: null } });
  const { store, lifecycle } = await enabledOnDisk(invalidManifest.packageDigest, () =>
    stageVerifiedPackageArchive(invalidManifest),
  );
  assert.equal((await lifecycle.recoverAfterRestart()).resumeRequested, 1);
  await lifecycle.drainRestartRecovery();
  const failed = (await store.snapshot()).instances[0];
  assert.equal(failed.activationState, 'error');
  assert.equal(failed.runtimeState, 'stopped');
  assert.equal((await lifecycle.recoverAfterRestart()).resumeRequested, 0);
});

test('tree verification overlaps bounded sibling reads and drains them before returning an error', async (context) => {
  const staged = await stageVerifiedPackageArchive(await archiveFixture(context));
  const paths = Array.from({ length: 18 }, (_, i) => join(staged.rootDir, `extra-${i}.txt`));
  await Promise.all(paths.map((path) => writeFile(path, 'added after staging')));
  const original = fs.lstat;
  let active = 0;
  let peak = 0;
  let fail = false;
  const failure = new Error('unreadable sibling');
  const spy = context.mock.method(fs, 'lstat', async (path, ...args) => {
    if (!paths.includes(path)) return original(path, ...args);
    if (fail && path === paths[0]) throw failure;
    active++;
    peak = Math.max(peak, active);
    try {
      return await original(path, ...args);
    } finally {
      active--;
    }
  });
  syncBuiltinESMExports();
  context.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
  });
  await assert.rejects(staged.verifyIntegrity(), /bytes changed/);
  assert.ok(peak > 1 && peak <= 8, `bounded file inspections: ${peak}`);
  fail = true;
  await assert.rejects(staged.verifyIntegrity(), failure);
  assert.equal(active, 0);
  await staged.release();
});

test('cancelling a started Worker waits for its exit before removing the private archive', async (context) => {
  const input = await archiveFixture(context);
  const controller = new AbortController();
  let workerExited = false;
  const cancelWorker = (worker) => {
    worker.once('exit', () => {
      workerExited = true;
    });
    worker.once('online', () => controller.abort());
  };
  process.once('worker', cancelWorker);
  context.after(() => process.off('worker', cancelWorker));

  await assert.rejects(stageVerifiedPackageArchive({ ...input, signal: controller.signal }), {
    code: 'PACKAGE_STAGING_INTERRUPTED',
  });
  assert.equal(workerExited, true);
  assert.deepEqual(await readdir(input.packagesRoot), []);
});

test('concurrent large-archive preflight runs in at most two Workers while the API loop advances', async (context) => {
  const input = await archiveFixture(context, { fileSize: 8 * 1024 * 1024 });
  let starts = 0;
  const active = new Set();
  let peak = 0;
  const observeWorker = (worker) => {
    starts++;
    active.add(worker);
    peak = Math.max(peak, active.size);
    worker.once('exit', () => active.delete(worker));
  };
  process.on('worker', observeWorker);
  context.after(() => process.off('worker', observeWorker));

  let preflights = 0;
  let heartbeat = 0;
  const tick = setInterval(() => {
    if (preflights) heartbeat++;
  }, 2);
  context.after(() => clearInterval(tick));

  const finished = await Promise.allSettled(
    Array.from({ length: 3 }, () =>
      stageVerifiedPackageContent({
        ...input,
        onLocatePhase(phase) {
          if (phase === 'preflight') preflights++;
          else if (phase === 'list') preflights--;
        },
      }).then((staged) => staged.release()),
    ),
  );
  for (const result of finished) {
    if (result.status === 'rejected') throw result.reason;
  }
  assert.equal(starts, 3);
  assert.ok(peak <= 2, 'at most two preflight Workers may run at once');
  assert.ok(heartbeat > 0, 'the API event loop should advance during archive preflight');
});
