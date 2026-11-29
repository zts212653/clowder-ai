import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stop } from './lib/preview-alpha-settlement-test-fixture.mjs';
import { expiredLeaseFixture } from './lib/preview-expired-lease-test-fixture.mjs';
import { bindCommand, bytes, legacyCommand, predecessor } from './lib/preview-predecessor-test-fixture.mjs';
import { unclaimed } from './lib/preview-unclaimed-test-fixture.mjs';

const cases = [
  ['unclaimed', unclaimed],
  ['expired lease', expiredLeaseFixture],
];

for (const [mode, fixture] of cases) {
  test(`named ${mode} retires its own registration past quiescent historical records without changing them`, async (t) => {
    const f = fixture(t);
    const first = predecessor(f);
    const other = predecessor(f, {
      id: 'dddddddddddddddd',
      port: 12345,
      command: [
        'pnpm',
        'alpha:start',
        '--',
        '--instance',
        f.lease.coordinates.instance,
        '--ports',
        Object.values(f.lease.coordinates.ports).join(','),
      ],
    });
    assert.equal(existsSync(first.record.cwd), false);
    const foreign = [...first.files, ...other.files];
    const before = bytes(foreign);
    const completion = readFileSync(f.record.completionPath);
    const data = readFileSync(f.dumpFile);
    const originalRecord = readFileSync(f.config.recordPath);
    const result = await stop(f);
    assert.equal(existsSync(f.config.recordPath), false);
    assert.deepEqual(bytes(foreign), before);
    assert.deepEqual(readFileSync(f.record.completionPath), completion);
    assert.deepEqual(readFileSync(f.dumpFile), data);
    assert.deepEqual(readFileSync(join(result.settlement.journalPath, 'record.json')), originalRecord);
    assert.equal(result.settlement.persistenceStatus, 'not_reverified');
    assert.equal(result.settlement.cleanupExitCode, null);
    if (mode === 'unclaimed') {
      assert.equal(result.settlement.status, 'registration_retired');
      assert.equal(result.settlement.commandGroupStatus, 'unverified');
      assert.equal(result.settlement.cleanupStatus, 'unknown');
      for (const action of ['status', 'stop']) {
        const cli = spawnSync(
          process.execPath,
          [
            fileURLToPath(new URL('./preview-process.mjs', import.meta.url)),
            action,
            '--cwd',
            f.mainRoot,
            '--port',
            String(f.config.port),
            '--json',
          ],
          {
            env: { ...process.env, HOME: f.directory, CAT_CAFE_PREVIEW_PROCESS_DIR: f.config.stateDir },
            encoding: 'utf8',
            timeout: 5000,
          },
        );
        assert.equal(cli.status, 3, cli.stderr);
        assert.equal(JSON.parse(cli.stdout).status, 'registration_retired');
      }
    } else {
      assert.equal(result.settlement.leaseStatus, 'retired');
      assert.equal(existsSync(f.leaseFile), false);
      assert.equal(result.settlement.businessExitCode, null);
    }
    assert.equal(f.calls.length, 0, 'metadata settlement must not send a Redis command');
  });

  for (const [label, change] of [
    [
      'equal generation time',
      (f, p) => {
        p.record.startedAt = f.record.startedAt;
      },
    ],
    [
      'newer generation time',
      (f, p) => {
        p.record.startedAt = new Date(Date.parse(f.record.startedAt) + 1000).toISOString();
      },
    ],
    [
      'invalid generation time',
      (_f, p) => {
        p.record.startedAt = 'not-a-time';
      },
    ],
    [
      'live supervisor',
      (f, p) => {
        f.recovery.isRunning = (pid) => pid === p.record.pid;
      },
    ],
    [
      'unknown supervisor',
      (f, p) => {
        f.recovery.isRunning = (pid) => (pid === p.record.pid ? undefined : false);
      },
    ],
    [
      'live supervisor group',
      (f, p) => {
        f.recovery.groupRunning = (pgid) => pgid === p.record.pid;
      },
    ],
    [
      'unknown supervisor group',
      (f, p) => {
        f.recovery.groupRunning = (pgid) => (pgid === p.record.pid ? undefined : false);
      },
    ],
    [
      'live owner sidecar',
      (f) => {
        f.recovery.isRunning = (pid) => pid === 900000891;
      },
    ],
    [
      'unknown command sidecar group',
      (f) => {
        f.recovery.groupRunning = (pgid) => (pgid === 900000893 ? undefined : false);
      },
    ],
    [
      'unrecognized origin',
      (_f, p) => {
        p.record.origin = 'unknown-launcher';
      },
    ],
  ]) {
    test(`named ${mode} refuses historical candidate with ${label}`, async (t) => {
      const f = fixture(t);
      const p = predecessor(f);
      change(f, p);
      f.write(p.path, p.record);
      const retained = [f.config.recordPath, f.record.completionPath, f.dumpFile, ...p.files];
      const before = bytes(retained);
      await assert.rejects(stop(f), /another registered Alpha/);
      assert.deepEqual(bytes(retained), before);
      assert.equal(existsSync(`${f.record.completionPath}.settlement/result.json`), false);
      if (mode === 'expired lease') assert.ok(existsSync(f.leaseFile));
    });
  }

  test(`named ${mode} rechecks a predecessor that changes to a successor after journal publication`, async (t) => {
    const f = fixture(t);
    const p = predecessor(f);
    const completion = readFileSync(f.record.completionPath);
    f.recovery.afterSettlementJournal = () => {
      f.write(p.path, { ...p.record, startedAt: f.record.startedAt });
    };
    await assert.rejects(stop(f), /another registered Alpha/);
    assert.ok(existsSync(f.config.recordPath));
    assert.deepEqual(readFileSync(f.record.completionPath), completion);
    const journal = `${f.record.completionPath}.settlement/result.json`;
    const published = readFileSync(journal);
    if (mode === 'expired lease') assert.ok(existsSync(f.leaseFile));
    f.write(p.path, p.record);
    delete f.recovery.afterSettlementJournal;
    await stop(f);
    assert.equal(existsSync(f.config.recordPath), false);
    assert.deepEqual(readFileSync(journal), published);
    assert.deepEqual(readFileSync(f.record.completionPath), completion);
  });

  test(`named ${mode} preserves a changed target source while historical predecessors remain untouched`, async (t) => {
    const f = fixture(t);
    const p = predecessor(f);
    const before = bytes(p.files);
    f.recovery.afterSettlementJournal = () => f.write(f.config.recordPath, { ...f.record, readyAt: 'changed' });
    await assert.rejects(stop(f), /source bytes changed/);
    assert.ok(existsSync(f.config.recordPath));
    assert.deepEqual(bytes(p.files), before);
    if (mode === 'expired lease') assert.ok(existsSync(f.leaseFile));
  });

  for (const identity of ['missing', 'unknown']) {
    for (const tree of ['cwd', 'named', 'direct', 'standard']) {
      test(`named ${mode} refuses an unobserved historical child in ${tree} with ${identity} identity`, async (t) => {
        const f = fixture(t);
        const p = predecessor(f);
        let root = p.record.cwd;
        if (tree !== 'cwd') {
          p.record.cwd = tree === 'direct' ? join(f.directory, 'removed-main') : f.mainRoot;
          const options = [
            '--instance',
            'historical-other',
            '--ports',
            Object.values(f.lease.coordinates.ports).join(','),
          ];
          p.record.command =
            tree === 'standard'
              ? ['pnpm', 'alpha:start']
              : tree === 'direct'
                ? [
                    'env',
                    'CAT_CAFE_WEB_PORT=12345',
                    join(p.record.cwd, 'scripts/alpha-worktree.sh'),
                    'start',
                    ...options,
                  ]
                : ['pnpm', 'alpha:start', '--', ...options];
          root = join(dirname(f.mainRoot), `cat-cafe-alpha${tree === 'standard' ? '' : '-historical-other'}`);
        }
        f.write(p.path, p.record);
        if (identity === 'missing') legacyCommand(f, p);
        else bindCommand(f, p, 'unknown');
        f.recovery.readCwds = () => [{ pid: 900000895, cwd: join(root, 'unlistening-build') }];
        const retained = [f.config.recordPath, f.record.completionPath, ...p.files.filter(existsSync)];
        const before = bytes(retained);
        await assert.rejects(stop(f), /another registered Alpha/);
        assert.deepEqual(bytes(retained), before);
      });
    }
  }

  for (const unreadable of ['throws', 'malformed']) {
    test(`named ${mode} refuses unobserved historical child when checkout observation ${unreadable}`, async (t) => {
      const f = fixture(t);
      const p = predecessor(f);
      legacyCommand(f, p);
      f.recovery.readCwds = () => {
        if (unreadable === 'throws') throw new Error('cwd observation unavailable');
        return [{ pid: 900000895, cwd: null }];
      };
      await assert.rejects(stop(f));
      assert.ok(existsSync(f.config.recordPath));
    });
  }

  test(`named ${mode} retains a proved-dead historical command group without attributing unrelated checkout work`, async (t) => {
    const f = fixture(t);
    const p = predecessor(f);
    f.recovery.readCwds = () => [{ pid: 900000895, cwd: p.record.cwd }];
    await stop(f);
    assert.equal(existsSync(f.config.recordPath), false);
    assert.ok(existsSync(p.path));
  });

  if (process.platform === 'darwin') {
    const extraPlistFields = {
      interval: { StartInterval: 60 },
      calendar: { StartCalendarInterval: { Minute: 0 } },
      watchpaths: { WatchPaths: ['/tmp/preview-trigger'] },
      queuedirs: { QueueDirectories: ['/tmp/preview-queue'] },
      socket: { Sockets: {} },
      mach: { MachServices: { 'com.catcafe.preview.trigger': true } },
      events: { LaunchEvents: {} },
      'unknown-key': { UnknownLaunchTrigger: true },
    };
    for (const state of ['unloaded', 'idle', 'running', 'unknown', 'keepalive', ...Object.keys(extraPlistFields)]) {
      test(`named ${mode} observes historical launchd ${state} through the caller's dependencies`, async (t) => {
        const f = fixture(t);
        const p = predecessor(f, { origin: 'launchd' });
        const label = `com.catcafe.preview.${p.record.id}`;
        const plistPath = join(f.config.stateDir, `${p.record.id}.plist`);
        Object.assign(p.record, { launchdLabel: label, plistPath });
        f.write(p.path, p.record);
        const plist = { Label: label, KeepAlive: state === 'keepalive', ...extraPlistFields[state] };
        f.write(plistPath, plist);
        p.files.push(plistPath);
        const before = bytes(p.files);
        let observed = 0;
        f.recovery.readJob = (program) => {
          observed++;
          if (state === 'unloaded')
            throw Object.assign(new Error('unloaded'), { status: 113, stderr: 'Could not find service' });
          if (state === 'unknown') throw new Error('launchd observation unavailable');
          return program === 'plutil'
            ? JSON.stringify(plist)
            : state === 'running'
              ? '\tstate = running\n\tpid = 123\n'
              : '\tstate = not running\n';
        };
        if (['unloaded', 'idle'].includes(state)) await stop(f);
        else {
          await assert.rejects(stop(f), /another registered Alpha/);
          assert.ok(existsSync(f.config.recordPath));
        }
        assert.ok(observed > 0);
        assert.deepEqual(bytes(p.files), before);
      });
    }
  }
}
