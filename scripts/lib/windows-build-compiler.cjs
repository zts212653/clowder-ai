const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { createRequire } = require('node:module');
const { constants, tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const requireApi = createRequire(join(__dirname, '../../packages/api/package.json'));
const { require: requireSource } = requireApi('tsx/cjs/api');

const { adoptWindowsApiJob, parseWindowsJobOwnerRecord, queryWindowsJobStopEvidence } = requireSource(
  '../../packages/api/src/utils/windows-job-owner.ts',
  __filename,
);
const hidden = { windowsHide: true, detached: false };

function exitStatus(code, signal) {
  return code ?? (signal ? 128 + constants.signals[signal] : 1);
}

async function runSupervisor(dataDir) {
  process.once('disconnect', () => process.exit(0));
  const adoption = await adoptWindowsApiJob({ dataDir, controllerPid: process.ppid });
  if (!adoption.adopted) {
    process.send({ type: 'failure', reason: adoption.reason }, () => process.exit(1));
    return;
  }
  process.once('message', ({ root, command, args }) => {
    const compiler = spawn(command, args, { cwd: root, stdio: 'inherit', ...hidden });
    compiler.once('error', (error) => process.send({ type: 'failure', reason: error.message }));
    compiler.once('exit', (code, signal) => process.send({ type: 'exit', status: exitStatus(code, signal) }));
  });
  // Keep this process in the Job until the controller observes the pre-close member count.
  process.send({ type: 'ready', record: adoption.job.record });
}

function spawnWindowsCompiler(root, revision, command, args, invalidate) {
  const dataDir = mkdtempSync(join(tmpdir(), 'clowder-build-job-'));
  const supervisor = spawn(process.execPath, [__filename, dataDir], {
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, CAT_CAFE_WEB_BUILD_REVISION: revision ?? '' },
    ...hidden,
  });
  const finished = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let record;
  let interrupted;
  let discarded = false;
  let stopping;
  const fail = (reason) => finished.resolve({ error: new Error(reason) });
  const timeout = setTimeout(() => fail('Windows compiler Job did not become ready'), 15000);
  supervisor.once('error', (error) => {
    fail(error.message);
    if (!supervisor.pid) closed.resolve(true);
  });
  supervisor.once('exit', () => {
    clearTimeout(timeout);
    fail('Windows compiler supervisor exited before reporting completion');
    closed.resolve(true);
  });
  supervisor.on('message', (message) => {
    if (message.type === 'ready') {
      const ready = parseWindowsJobOwnerRecord(message.record);
      if (record || !ready || ready.apiPid !== supervisor.pid || ready.controller?.pid !== process.pid) {
        fail('Invalid Windows compiler Job owner receipt');
        return;
      }
      record = ready;
      clearTimeout(timeout);
      if (!interrupted)
        supervisor.send({ root, command, args }, (error) => {
          if (error) fail(error.message);
        });
    } else if (message.type === 'exit') {
      finished.resolve({ code: message.status });
    } else if (message.type === 'failure') {
      fail(message.reason);
    }
  });

  const stop = async () => {
    // Ending only this child handle makes the outside Job owner close the exact kernel Job.
    if (supervisor.exitCode === null && supervisor.signalCode === null) supervisor.kill();
    if (!(await Promise.race([closed.promise, delay(4000, false, { ref: false })]))) {
      throw new Error('Windows compiler supervisor did not stop');
    }
    if (record) {
      let evidence;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        evidence = await queryWindowsJobStopEvidence(record);
        if (evidence.verdict === 'absent') break;
        await delay(100);
      }
      if (evidence.verdict !== 'absent') throw new Error('Windows compiler Job stop unconfirmed: ' + evidence.reason);
    }
    rmSync(dataDir, { recursive: true, force: true });
  };
  const stopOnce = () => (stopping ??= stop());
  const forward = (signal) => {
    if (interrupted) return;
    interrupted = signal;
    invalidate();
    finished.resolve({ code: 1 });
    void stopOnce().catch(() => {});
  };
  const onInt = () => forward('SIGINT');
  const onTerm = () => forward('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);

  return {
    get untrusted() {
      return Boolean(interrupted) || discarded;
    },
    status(code) {
      return interrupted ? exitStatus(null, interrupted) : code;
    },
    async wait() {
      const result = await finished.promise;
      if (result.error && !interrupted) throw result.error;
      if (!interrupted) {
        const evidence = await queryWindowsJobStopEvidence(record);
        discarded = evidence.verdict !== 'present' || evidence.activeProcesses !== 1;
      }
      // A stamp may only be written after the pre-close count and post-close absence are known.
      await stopOnce();
      return result.code;
    },
    async close() {
      try {
        await stopOnce();
      } catch (error) {
        invalidate();
        throw error;
      } finally {
        process.removeListener('SIGINT', onInt);
        process.removeListener('SIGTERM', onTerm);
      }
    },
  };
}

if (require.main === module && process.send) {
  runSupervisor(process.argv[2]).catch((error) => {
    process.send({ type: 'failure', reason: error.message }, () => process.exit(1));
  });
}

module.exports = { spawnWindowsCompiler };
