import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recordedAlphaCheckoutRoots } from './lib/preview-recorded-alpha-configuration.mjs';
import { isQuiescentHistoricalPredecessor } from './lib/preview-standard-alpha-predecessor.mjs';

const alphaRoot = '/uncreated-f306-fixture/cat-cafe-alpha';
const sharedCwd = `${alphaRoot}/.cat-cafe/redis`;
const other = {
  startedAt: '2026-08-25T00:00:00Z',
  pid: 900000881,
  cwd: alphaRoot,
  port: 3011,
  command: ['pnpm', 'alpha:start'],
  origin: 'detached',
};
const current = { startedAt: '2026-11-08T00:00:00Z', cwd: '/uncreated-f306-fixture/cat-cafe' };
const shared = {
  startedAt: 'Tue Aug 25 00:00:00 2026',
  startedAtEpochMs: Date.parse('2026-08-25T00:00:00Z'),
  startedAtFormat: 'ps-lstart-utc-c-v1',
  command: 'redis-server 127.0.0.1:6397',
  ucomm: 'redis-server',
  argvAvailable: true,
  cwd: sharedCwd,
};
function scenario(patch = {}) {
  return {
    isRunning: () => false,
    groupRunning: () => false,
    readCwds: () => [{ pid: 900000882, cwd: sharedCwd }],
    readSharedRedisListeners: () => [900000882],
    captureSharedRedisIdentity: () => ({ ...shared }),
    ...patch,
  };
}
const check = (record, deps) =>
  isQuiescentHistoricalPredecessor({ stateDir: '/not-used' }, current, 'cccccccccccccccc', record, deps);

test('legacy Alpha options retain an Alpha cwd while observing its derived resource tree', () => {
  const command = ['pnpm', 'alpha:start', '--env-file', '.env.local'];
  assert.deepEqual(recordedAlphaCheckoutRoots(command, alphaRoot), [alphaRoot]);
  assert.equal(check({ ...other, command }, scenario({ readCwds: () => [] })), true);
});

test('main launch with a legacy env file permits its caller and fully proved shared Redis', () => {
  const mainRoot = '/uncreated-f306-fixture/cat-cafe';
  const command = ['pnpm', 'alpha:start', '--env-file', '/not-opened/env-source.sh'];
  assert.deepEqual(recordedAlphaCheckoutRoots(command, mainRoot, mainRoot), [alphaRoot]);
  assert.equal(
    check(
      { ...other, cwd: mainRoot, command },
      scenario({
        readCwds: () => [
          { pid: 900000884, cwd: mainRoot },
          { pid: 900000882, cwd: sharedCwd },
        ],
      }),
    ),
    true,
  );
});

test('legacy Alpha options retain refusal for live checkout builds', () => {
  assert.equal(
    check(
      { ...other, command: ['pnpm', 'alpha:start', '--env-file', '.env.local'] },
      scenario({ readCwds: () => [{ pid: 900000883, cwd: `${alphaRoot}/build` }] }),
    ),
    false,
  );
});

test('standard historical predecessor may retain a fully proved shared 6397 Redis', () => {
  assert.equal(check(other, scenario()), true);
});

for (const [label, patch] of [
  ['foreign listener', { readSharedRedisListeners: () => [900000883] }],
  ['multiple listeners', { readSharedRedisListeners: () => [900000882, 900000883] }],
  [
    'unreadable listeners',
    {
      readSharedRedisListeners: () => {
        throw new Error('unknown');
      },
    },
  ],
  [
    'unreadable process',
    {
      captureSharedRedisIdentity: () => {
        throw new Error('unknown');
      },
    },
  ],
  ['foreign kernel name', { captureSharedRedisIdentity: () => ({ ...shared, ucomm: 'node' }) }],
  ['unavailable argv', { captureSharedRedisIdentity: () => ({ ...shared, argvAvailable: false }) }],
  ['foreign cwd', { captureSharedRedisIdentity: () => ({ ...shared, cwd: '/other' }) }],
  [
    'different Redis port',
    { captureSharedRedisIdentity: () => ({ ...shared, command: 'redis-server 127.0.0.1:6398' }) },
  ],
  ['unproved birth', { captureSharedRedisIdentity: () => ({ ...shared, startedAtEpochMs: NaN }) }],
]) {
  test(`shared Redis exception rejects ${label}`, () => {
    assert.equal(check(other, scenario(patch)), false);
  });
}

test('shared Redis birth and listener are reobserved before excluding the process', () => {
  let read = 0;
  assert.equal(
    check(
      other,
      scenario({
        captureSharedRedisIdentity: () => ({
          ...shared,
          ...(read++ === 0
            ? {}
            : { startedAt: 'Wed Aug 26 00:00:00 2026', startedAtEpochMs: Date.parse('2026-08-26T00:00:00Z') }),
        }),
      }),
    ),
    false,
  );
  let listenerRead = 0;
  assert.equal(
    check(other, scenario({ readSharedRedisListeners: () => (listenerRead++ === 0 ? [900000882] : [900000883]) })),
    false,
  );
});

test('shared Redis exception does not cover named Alpha Redis or a sibling live build', () => {
  const namedRoot = `${alphaRoot}-older`;
  const command = ['pnpm', 'alpha:start', '--', '--instance', 'older', '--ports', '14311,14312,14313,14314,14315'];
  assert.equal(
    check(
      { ...other, command },
      scenario({ readCwds: () => [{ pid: 900000882, cwd: `${namedRoot}/.cat-cafe/redis` }] }),
    ),
    false,
  );
  assert.equal(
    check(
      other,
      scenario({
        readCwds: () => [
          { pid: 900000882, cwd: sharedCwd },
          { pid: 900000883, cwd: `${alphaRoot}/build` },
        ],
      }),
    ),
    false,
  );
});
