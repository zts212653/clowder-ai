/**
 * Legacy process-start records written by a non-C locale (known Chinese BSD layout) must still
 * match the canonical C-locale read, so an upgraded build does not discard a live owner. PID
 * reuse, malformed identities and a changed normalized timestamp must still never match.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { attachLegacyProcessStarts } from '../dist/utils/cli-process-legacy-start.js';
import { sameUnixProcess } from '../dist/utils/cli-process-ownership.js';

const identity = (startedAt) => ({ pid: 42, ppid: 1, pgid: 42, startedAt });

test('macOS snapshots stay stable and legacy localized starts still match under a localized ps', async (t) => {
  if (process.platform !== 'darwin') return t.skip('BSD ps locale regression');
  const localized = spawnSync('/bin/ps', ['-p', String(process.pid), '-o', 'lstart='], {
    env: { ...process.env, LC_ALL: 'zh_CN.UTF-8', LANG: 'zh_CN.UTF-8' },
    encoding: 'utf8',
  });
  const canonicalRead = spawnSync('/bin/ps', ['-p', String(process.pid), '-o', 'lstart='], {
    env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
    encoding: 'utf8',
  });
  assert.equal(localized.status, 0);
  assert.equal(canonicalRead.status, 0);
  const localizedStartedAt = localized.stdout.trim().replace(/\s+/g, ' ');
  const canonical = canonicalRead.stdout.trim().replace(/\s+/g, ' ');
  if (localizedStartedAt === canonical) return t.skip('the zh_CN.UTF-8 BSD ps locale is not installed here');

  const { readUnixProcessSnapshot, readUnixProcessSnapshotSync } = await import(
    '../dist/utils/cli-process-ownership.js'
  );
  const previous = process.env.LC_ALL;
  process.env.LC_ALL = 'zh_CN.UTF-8';
  try {
    for (const reader of [readUnixProcessSnapshotSync, readUnixProcessSnapshot]) {
      const snapshot = await reader({ pids: [process.pid], includeEnvironment: false });
      assert.notEqual(snapshot, null, 'a localized ps must not make cleanup evidence unavailable');
      const current = snapshot.get(process.pid);
      assert.equal(current?.startedAt, canonical);
      assert.equal(
        sameUnixProcess({ ...current, startedAt: `${localizedStartedAt} ${process.execPath}` }, current),
        true,
        'a living legacy worker must not be treated as replaced',
      );
    }
  } finally {
    if (previous === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = previous;
  }
});

test('legacy Chinese lstart records retain identity after sampling switches to C locale', () => {
  for (const [localized, canonical] of [
    ['二 11月/10 16:05:03 2026', 'Tue Nov 10 16:05:03 2026'],
    ['二 11月/10 16:06:32 2026 /opt/homebrew/Cellar/node@24/24.18.0/bin/node', 'Tue Nov 10 16:06:32 2026'],
    ['日 1月/4 00:00:01 2026 node', 'Sun Jan 4 00:00:01 2026'],
  ]) {
    assert.equal(sameUnixProcess(identity(localized), identity(canonical)), true);
    assert.equal(sameUnixProcess(identity(canonical), identity(localized)), true);
  }
});

test('legacy locale normalization preserves PID-reuse and malformed-identity fences', () => {
  const original = identity('二 11月/10 16:05:03 2026 /node');
  for (const changed of [
    'Tue Nov 10 16:05:04 2026',
    'Tue Nov 11 16:05:03 2026',
    'Tue Oct 10 16:05:03 2026',
    'Tue Nov 10 16:05:03 2025',
    'Wed Nov 10 16:05:03 2026',
    'Tue Nov 10 16:05:03 2026 /node',
    '二 11月/10 16:05:03 2026 /node extra',
    'unreadable',
  ])
    assert.equal(sameUnixProcess(original, identity(changed)), false, changed);
  assert.equal(sameUnixProcess(original, undefined), false);
});

test('an observed legacy start takes precedence over the normalized timestamp', () => {
  const actual = identity('Tue Nov 10 16:05:03 2026');
  attachLegacyProcessStarts([actual], new Map([[actual.pid, '二 11月/10 16:05:03 2026 /different']]));
  assert.equal(sameUnixProcess(identity('二 11月/10 16:05:03 2026 /node'), actual), false);
});
