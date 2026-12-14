import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { reapStaleClaudeBgJobOwners } from '../dist/utils/claude-bg-job-owner-reaper.js';
import {
  activateClaudeBgJobOwner,
  buildClaudeBgJobStopEnv,
  createClaudeBgJobOwnerManifest,
  parseClaudeBgJobOwnerManifest,
} from '../dist/utils/claude-bg-job-ownership.js';
import { isProcessAlive } from './helpers/process-liveness.js';

const fixturePath = fileURLToPath(new URL('./fixtures/fake-claude-bg-cli.js', import.meta.url));
const ownershipUrl = new URL('../dist/utils/claude-bg-job-ownership.js', import.meta.url).href;

async function waitUntil(predicate, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return Boolean(await predicate());
}

function forceCleanup(pid) {
  if (!isProcessAlive(pid)) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

async function launchFixtureJob(registryDirectory, shortId, daemonShaped = false) {
  const child = spawn(fixturePath, ['--bg'], {
    env: {
      ...process.env,
      CLAUDE_CONFIG_DIR: registryDirectory,
      FAKE_CLAUDE_BG_ID: shortId,
      FAKE_CLAUDE_BG_DAEMON_SHAPED: daemonShaped ? '1' : '0',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const [exitCode] = await once(child, 'close');
  assert.equal(exitCode, 0, stderr);
  const record = JSON.parse(await readFile(join(registryDirectory, `${shortId}.json`), 'utf8'));
  return record.workerPid;
}

const silentLog = { info() {}, warn() {} };
const REAPER_TEST_STOP_TIMEOUT_MS = 2_000;

test(
  'startup recovery skips the live API owner and stops only the historical job after that owner exits',
  { skip: process.platform === 'win32' && 'Unix ownership tokens are not available on Windows' },
  async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'cat-cafe-claude-bg-owner-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'cat-cafe-claude-bg-registry-'));
    const helperReadyPath = join(dataDir, 'helper-ready.json');
    const ownedShortId = 'a11ce001';
    const unrelatedShortId = 'b22bb002';
    const helperScript = [
      'const { writeFileSync } = await import("node:fs");',
      `const { createClaudeBgJobOwnerManifest, activateClaudeBgJobOwner } = await import(${JSON.stringify(ownershipUrl)});`,
      'const [dataDir, claudeConfigDir, shortId, readyPath] = process.argv.slice(1);',
      'const owner = createClaudeBgJobOwnerManifest(dataDir, { claudeConfigDir });',
      'activateClaudeBgJobOwner(owner, shortId);',
      'writeFileSync(readyPath, owner.path);',
      'setInterval(() => {}, 60_000);',
    ].join('\n');

    let helper;
    let ownedWorkerPid;
    let unrelatedWorkerPid;
    let daemonPid;
    try {
      ownedWorkerPid = await launchFixtureJob(registryDirectory, ownedShortId, true);
      daemonPid = JSON.parse(await readFile(join(registryDirectory, 'daemon.json'), 'utf8')).daemonPid;
      unrelatedWorkerPid = await launchFixtureJob(registryDirectory, unrelatedShortId);
      helper = spawn(
        process.execPath,
        ['--input-type=module', '-e', helperScript, dataDir, registryDirectory, ownedShortId, helperReadyPath],
        { env: process.env, stdio: ['ignore', 'ignore', 'pipe'] },
      );
      let helperStderr = '';
      helper.stderr.on('data', (chunk) => {
        helperStderr += chunk.toString();
      });
      assert.equal(await waitUntil(() => existsSync(helperReadyPath)), true, helperStderr);
      assert.equal(isProcessAlive(ownedWorkerPid), true);
      assert.equal(isProcessAlive(unrelatedWorkerPid), true);
      assert.equal(isProcessAlive(daemonPid), true);

      const ownerDirectory = join(dataDir, 'claude-bg-job-owners');
      const [manifestName] = await readdir(ownerDirectory);
      const manifestPath = join(ownerDirectory, manifestName);
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      assert.equal(manifest.state, 'active');
      assert.equal(manifest.shortId, ownedShortId);
      assert.deepEqual(manifest.stopContext, { claudeConfigDir: registryDirectory });
      assert.equal(statSync(ownerDirectory).mode & 0o777, 0o700);
      assert.equal(statSync(manifestPath).mode & 0o777, 0o600);

      const liveRecovery = await reapStaleClaudeBgJobOwners({
        dataDir,
        claudeCommand: fixturePath,
        killGraceMs: REAPER_TEST_STOP_TIMEOUT_MS,
        log: silentLog,
      });
      assert.equal(liveRecovery.skippedActiveOwners, 1);
      assert.equal(liveRecovery.stopAttempts, 0, 'startup recovery must not stop a job whose API owner is live');
      assert.equal(isProcessAlive(ownedWorkerPid), true);

      const helperExit = once(helper, 'exit');
      helper.kill('SIGKILL');
      await helperExit;
      assert.equal(isProcessAlive(ownedWorkerPid), true, 'the historical worker should outlive its API owner');

      const recovery = await reapStaleClaudeBgJobOwners({
        dataDir,
        claudeCommand: fixturePath,
        killGraceMs: REAPER_TEST_STOP_TIMEOUT_MS,
        log: silentLog,
      });

      assert.equal(recovery.reapedOwners, 1);
      assert.equal(recovery.stopAttempts, 1);
      assert.deepEqual(
        JSON.parse(await readFile(join(registryDirectory, `stop-attempt-${ownedShortId}.json`), 'utf8')),
        { shortId: ownedShortId },
      );
      assert.equal(await waitUntil(() => !isProcessAlive(ownedWorkerPid)), true);
      assert.equal(isProcessAlive(unrelatedWorkerPid), true, 'recovery must not stop an unrelated Claude bg job');
      assert.equal(isProcessAlive(daemonPid), true, 'native stop must not terminate the shared daemon');
      assert.equal(existsSync(join(registryDirectory, `${unrelatedShortId}.json`)), true);
      assert.deepEqual(await readdir(ownerDirectory), []);
    } finally {
      helper?.kill('SIGKILL');
      forceCleanup(ownedWorkerPid);
      forceCleanup(unrelatedWorkerPid);
      forceCleanup(daemonPid);
      await rm(dataDir, { recursive: true, force: true });
      await rm(registryDirectory, { recursive: true, force: true });
    }
  },
);

test(
  'startup recovery retains an active historical manifest and leaves both processes alive when exact stop fails',
  { skip: process.platform === 'win32' && 'Unix ownership tokens are not available on Windows' },
  async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'cat-cafe-claude-bg-uncertain-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'cat-cafe-claude-bg-failed-stop-registry-'));
    const shortId = 'fade0001';
    let workerPid;
    let daemonPid;
    try {
      workerPid = await launchFixtureJob(registryDirectory, shortId, true);
      daemonPid = JSON.parse(await readFile(join(registryDirectory, 'daemon.json'), 'utf8')).daemonPid;
      await writeFile(join(registryDirectory, 'stop-fail'), '1');

      const owner = createClaudeBgJobOwnerManifest(dataDir, { claudeConfigDir: registryDirectory });
      activateClaudeBgJobOwner(owner, shortId);
      const staleManifest = {
        ...owner.manifest,
        apiOwner: { ...owner.manifest.apiOwner, pid: 99_999_999 },
      };
      await writeFile(owner.path, `${JSON.stringify(staleManifest)}\n`, 'utf8');

      const recovery = await reapStaleClaudeBgJobOwners({
        dataDir,
        claudeCommand: fixturePath,
        killGraceMs: REAPER_TEST_STOP_TIMEOUT_MS,
        log: silentLog,
      });

      assert.equal(recovery.stopAttempts, 1);
      assert.equal(recovery.stopFailures, 1);
      assert.equal(recovery.retainedOwners, 1);
      assert.deepEqual(JSON.parse(await readFile(join(registryDirectory, `stop-attempt-${shortId}.json`), 'utf8')), {
        shortId,
      });
      assert.deepEqual(JSON.parse(await readFile(owner.path, 'utf8')), staleManifest);
      assert.equal(isProcessAlive(workerPid), true);
      assert.equal(isProcessAlive(daemonPid), true);
    } finally {
      forceCleanup(workerPid);
      forceCleanup(daemonPid);
      await rm(dataDir, { recursive: true, force: true });
      await rm(registryDirectory, { recursive: true, force: true });
    }
  },
);

test(
  'startup recovery retains a stale pending record without signalling a token-shaped process',
  { skip: process.platform === 'win32' && 'Unix ownership tokens are not available on Windows' },
  async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'cat-cafe-claude-bg-pending-'));
    const helperReadyPath = join(dataDir, 'pending-ready.json');
    const helperScript = [
      'const { spawn } = await import("node:child_process");',
      'const { writeFileSync } = await import("node:fs");',
      `const { createClaudeBgJobOwnerManifest } = await import(${JSON.stringify(ownershipUrl)});`,
      `const owner = createClaudeBgJobOwnerManifest(${JSON.stringify(dataDir)});`,
      'const worker = spawn(process.execPath, ["-e", "process.on(\\"SIGTERM\\",()=>process.exit(0));setInterval(()=>{},60000)"], {',
      '  detached: true, stdio: "ignore",',
      '  env: { ...process.env, CAT_CAFE_PROCESS_OWNER_ID: owner.manifest.ownerId },',
      '});',
      'worker.unref();',
      `writeFileSync(${JSON.stringify(helperReadyPath)}, JSON.stringify({ workerPid: worker.pid }));`,
      'setInterval(() => {}, 60_000);',
    ].join('\n');

    let helper;
    let workerPid;
    try {
      helper = spawn(process.execPath, ['--input-type=module', '-e', helperScript], {
        env: process.env,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let helperStderr = '';
      helper.stderr.on('data', (chunk) => {
        helperStderr += chunk.toString();
      });
      assert.equal(await waitUntil(() => existsSync(helperReadyPath)), true, helperStderr);
      workerPid = JSON.parse(await readFile(helperReadyPath, 'utf8')).workerPid;
      assert.equal(isProcessAlive(workerPid), true);

      helper.kill('SIGKILL');
      await new Promise((resolve) => helper.once('exit', resolve));
      const recovery = await reapStaleClaudeBgJobOwners({
        dataDir,
        claudeCommand: fixturePath,
        killGraceMs: REAPER_TEST_STOP_TIMEOUT_MS,
        log: silentLog,
      });

      assert.equal(recovery.stopAttempts, 0, 'pending records have no semantic job id to stop');
      assert.equal(recovery.reapedOwners, 0);
      assert.equal(recovery.retainedOwners, 1);
      assert.equal(
        isProcessAlive(workerPid),
        true,
        'Claude recovery must not treat a process env token as job identity',
      );
      assert.equal((await readdir(join(dataDir, 'claude-bg-job-owners'))).length, 1);
    } finally {
      helper?.kill('SIGKILL');
      forceCleanup(workerPid);
      await rm(dataDir, { recursive: true, force: true });
    }
  },
);

test('historical manifest stop context accepts only the non-secret Claude config namespace', () => {
  const safe = {
    v: 2,
    ownerId: '00000000-0000-4000-8000-000000000001',
    createdAt: 1,
    apiOwner: { pid: 100, ppid: 1, pgid: 100, startedAt: 'historical-fixture' },
    state: 'pending',
    stopContext: { claudeConfigDir: join(tmpdir(), 'historical-claude-profile') },
  };
  assert.deepEqual(parseClaudeBgJobOwnerManifest(safe)?.stopContext, safe.stopContext);
  assert.equal(
    parseClaudeBgJobOwnerManifest({
      ...safe,
      stopContext: { ...safe.stopContext, ANTHROPIC_API_KEY: 'fixture-secret' },
    }),
    null,
  );
  assert.deepEqual(
    buildClaudeBgJobStopEnv(
      { CLAUDE_CONFIG_DIR: 'unrelated-profile', CAT_CAFE_PROCESS_OWNER_ID: 'unrelated-owner' },
      safe.stopContext,
    ),
    { CLAUDE_CONFIG_DIR: safe.stopContext.claudeConfigDir },
  );
});
