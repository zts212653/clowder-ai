import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { AcpClient } from '../../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { prepareWindowsProviderHost } from '../../../dist/utils/windows-provider-host.js';
import { acquireProfileTurn, isWindowsRetired } from '../../helpers/native-profile-lease-fixture.js';

function readOwner(home) {
  const db = new Database(join(home, '.cat-cafe-native-turn.sqlite'), { readonly: true });
  try {
    const row = db.prepare('SELECT owner FROM native_profile_turn WHERE slot = 1').get();
    return row ? JSON.parse(row.owner) : undefined;
  } finally {
    db.close();
  }
}

const born = '2026-01-01T01:02:03.0000000Z';
const carrierJobs = [1, 2, 3, 4].map((id) => ({
  jobName: `Local\\ClowderProviderJob-00000000-0000-4000-8000-00000000000${id}`,
  sessionId: 1,
}));

test('same-boot takeover requires confirmed absence of every Job on the profile lease', async (t) => {
  const jobs = carrierJobs.slice(0, 2);
  const owner = { identity: { pid: 41000, ppid: 1, pgid: 0, startedAt: born }, dataRoot: tmpdir() };
  const queried = [];
  let present = jobs[1];
  t.mock.method(childProcess, 'execFile', (_command, args, _options, done) => {
    const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    if (script.includes('Win32_Process -ErrorAction Stop')) {
      done(
        null,
        JSON.stringify({
          rows: [{ pid: 0, ppid: 0, startedAt: null, commandLine: null }],
          bootedAt: '2026-01-01T00:00:00.0000000Z',
        }),
      );
      return;
    }
    const job = jobs.find(({ jobName }) => script.includes(jobName));
    queried.push(job?.jobName);
    assert.ok(job);
    const evidence = job === present ? { state: 'present', activeProcesses: 1 } : { state: 'absent', nativeError: 2 };
    done(null, JSON.stringify({ ...job, ...evidence }));
  });
  syncBuiltinESMExports();
  try {
    const home = join(tmpdir(), 'agy-acp-takeover');
    assert.equal(await isWindowsRetired(owner, home), false);
    assert.equal(await isWindowsRetired({ ...owner, windowsCarrierJobs: jobs }, home), false);
    assert.deepEqual(
      queried,
      jobs.map(({ jobName }) => jobName),
    );
    present = undefined;
    assert.equal(await isWindowsRetired({ ...owner, windowsCarrierJobs: jobs }, home), true);
    assert.equal(await isWindowsRetired({ ...owner, windowsCarrierJobs: [] }, home), true);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test(
  'a real Windows carrier releases its profile only after its Job closes',
  { skip: process.platform !== 'win32', timeout: 45_000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'agy-acp-kernel-job-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const script = join(home, 'carrier.cjs');
    writeFileSync(
      script,
      `require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const { id } = JSON.parse(line);
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: {} }) + String.fromCharCode(10));
      });`,
    );
    let job;
    const client = new AcpClient({
      command: process.execPath,
      args: [script],
      cwd: home,
      preparedSpawn: { command: process.execPath, args: [script] },
      prepareProviderHost: async () => {
        const host = await prepareWindowsProviderHost({ dataDir: home });
        const release = await acquireProfileTurn(home, 'fixture', { trackWindowsCarrierJobs: true });
        job = host.job;
        release.bindWindowsCarrierJob(job);
        return {
          ...host,
          async close() {
            const verdict = await host.close();
            if (verdict.verdict === 'absent') await release();
            return verdict;
          },
        };
      },
    });
    try {
      await client.initialize();
      assert.deepEqual(readOwner(home).windowsCarrierJobs, [{ jobName: job.jobName, sessionId: job.sessionId }]);
      assert.equal(client.hasExited, false);
    } finally {
      await client.close().catch(async (error) => {
        if (!client.ownsShutdownTimeout(error)) throw error;
        await error.lateExit;
      });
    }
    assert.equal(client.hasExited, true);
    assert.equal(readOwner(home), undefined);
  },
);
