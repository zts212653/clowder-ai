import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import Database from 'better-sqlite3';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { retainAgyAcpProfileCarrier } from '../../dist/domains/cats/services/agents/providers/acp/agy/agy-acp-profile-carrier.js';
import { isWin32NativeTurnRetired } from '../../dist/domains/cats/services/agents/providers/agy-native/profile-turn/win32-process-identity.js';

const born = '2026-01-01T01:02:03.0000000Z';
const carrierJobs = [1, 2, 3, 4].map((id) => ({
  jobName: `Local\\ClowderProviderJob-00000000-0000-4000-8000-00000000000${id}`,
  sessionId: 1,
}));

test('Windows AGY ACP records each Job on the profile before launch and keeps it until confirmed exit', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-acp-profile-'));
  const leasePath = join(home, '.cat-cafe-native-turn.sqlite');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const readOwner = () => {
    const db = new Database(leasePath, { readonly: true });
    try {
      const row = db.prepare('SELECT owner FROM native_profile_turn WHERE slot = 1').get();
      return row ? JSON.parse(row.owner) : undefined;
    } finally {
      db.close();
    }
  };

  const attempts = [];
  let firstJobPresent = true;
  const firstProbe = Promise.withResolvers();
  const clients = carrierJobs.map((job, index) => {
    const child = Object.assign(new EventEmitter(), {
      pid: 43000 + index,
      exitCode: null,
      signalCode: null,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    child.stdin.once('data', (line) => {
      const { id } = JSON.parse(line.toString());
      setImmediate(() => child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: {} })}\n`));
    });
    return new AcpClient({
      command: 'synthetic-agy',
      args: [],
      cwd: home,
      spawnFn: () => assert.fail('the provider must launch inside its Job'),
      acquireCarrierLease: () => retainAgyAcpProfileCarrier(home, true),
      prepareProviderHost: async () => {
        const { identity } = readOwner();
        return {
          job: {
            ...job,
            controller: { pid: identity.pid, createdAt: identity.startedAt },
            path: join(home, `job-${index}.json`),
          },
          launch() {
            attempts.push(readOwner().windowsCarrierJobs);
            return child;
          },
          async close() {
            if (index === 0 && firstJobPresent) {
              firstProbe.resolve();
              return { verdict: 'present' };
            }
            return { verdict: 'absent' };
          },
        };
      },
    });
  });

  try {
    await clients[0].initialize();
    await clients[1].initialize();
    assert.deepEqual(attempts, [[carrierJobs[0]], carrierJobs.slice(0, 2)]);
    const stopping = clients[0].close();
    await firstProbe.promise;
    assert.equal(clients[0].hasExited, false);
    assert.deepEqual(readOwner().windowsCarrierJobs, carrierJobs.slice(0, 2));
    firstJobPresent = false;
    await stopping;
    assert.equal(clients[0].hasExited, true);
    assert.deepEqual(readOwner().windowsCarrierJobs, carrierJobs.slice(1, 2));
    await clients[2].initialize();
    assert.deepEqual(attempts[2], carrierJobs.slice(1, 3));
    const writer = new Database(leasePath);
    try {
      writer.exec('BEGIN IMMEDIATE');
      await clients[1].close();
      assert.deepEqual(readOwner().windowsCarrierJobs, carrierJobs.slice(1, 3));
      assert.equal(clients[1].hasExited, true);
    } finally {
      writer.close();
    }
    await clients[3].initialize();
    assert.deepEqual(attempts[3], carrierJobs.slice(2));
    await clients[2].close();
    await clients[3].close();
    assert.equal(readOwner(), undefined);
  } finally {
    firstJobPresent = false;
    await Promise.allSettled(clients.map((client) => client.close()));
  }
});

test('same-boot AGY takeover requires confirmed absence of every Job on the profile lease', async (t) => {
  const jobs = carrierJobs.slice(0, 2);
  const owner = { identity: { pid: 41000, ppid: 1, pgid: 0, startedAt: born }, dataRoot: tmpdir() };
  const queried = [];
  let present = jobs[1];
  t.mock.method(childProcess, 'execFile', (_command, args, _options, done) => {
    const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    if (script.includes('Win32_Process -ErrorAction Stop')) {
      done(null, JSON.stringify([{ pid: 0, ppid: 0, startedAt: null, commandLine: null }]));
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
    assert.equal(await isWin32NativeTurnRetired(owner, home), false);
    assert.equal(await isWin32NativeTurnRetired({ ...owner, windowsCarrierJobs: jobs }, home), false);
    assert.deepEqual(
      queried,
      jobs.map(({ jobName }) => jobName),
    );
    present = undefined;
    assert.equal(await isWin32NativeTurnRetired({ ...owner, windowsCarrierJobs: jobs }, home), true);
    assert.equal(await isWin32NativeTurnRetired({ ...owner, windowsCarrierJobs: [] }, home), true);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
