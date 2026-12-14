'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { afterEach, beforeEach, test } = require('node:test');
const {
  createRestartResume,
  MAX_SNAPSHOT_BYTES,
  RESTART_RESUME_FILE,
  RESTART_RESUME_TTL_MS,
} = require('./restart-resume');

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
let directory;
let clock;
let store;

const snapshot = (overrides = {}) => ({
  version: 1,
  savedAt: NOW,
  threadId: 'thread-1',
  route: { pathname: '/thread/thread-1', search: '?message=m-7', hash: '#appearance' },
  reading: { messageId: 'm-7', block: 'card-2' },
  draft: {
    text: '未发送的草稿',
    contexts: [{ type: 'thread', threadId: 'thread-1', title: '相关会话' }],
    reply: { id: 'm-6', content: '被引用的消息', senderCatId: 'cat-1' },
  },
  workbench: { open: true, active: 'files', tabs: ['files', 'git', 'ops'] },
  queue: { pending: 2, running: 1 },
  ...overrides,
});

function filePath() {
  return path.join(directory, RESTART_RESUME_FILE);
}

function writeRaw(value) {
  fs.writeFileSync(filePath(), typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-resume-'));
  clock = NOW;
  store = createRestartResume({ userDataRoot: directory, now: () => clock });
});
afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

test('saves atomically, consumes exactly once and removes the one-shot file', () => {
  assert.equal(store.save(snapshot()), true);
  assert.equal(fs.existsSync(filePath()), true);
  assert.deepEqual(fs.readdirSync(directory), [RESTART_RESUME_FILE]);
  assert.equal(JSON.parse(fs.readFileSync(filePath(), 'utf8')).savedAt, NOW);

  assert.deepEqual(store.consume(), snapshot());
  assert.equal(fs.existsSync(filePath()), false);
  assert.deepEqual(fs.readdirSync(directory), []);
  assert.equal(store.consume(), null);
});

test('restamps savedAt at write time instead of trusting the page clock', () => {
  const future = snapshot({ savedAt: NOW + 60 * 60 * 1000 });
  assert.equal(store.save(future), true);
  clock = NOW + 1_000;
  assert.equal(store.consume().savedAt, NOW);
});

test('clear removes an unconsumed snapshot and is idempotent', () => {
  assert.equal(store.save(snapshot()), true);
  store.clear();
  assert.equal(fs.existsSync(filePath()), false);
  store.clear();
  assert.equal(store.consume(), null);
});

test('expires after fifteen minutes, deletes the file and still only delivers once', () => {
  assert.equal(store.save(snapshot()), true);
  clock = NOW + RESTART_RESUME_TTL_MS;
  assert.equal(store.consume().threadId, 'thread-1');

  clock = NOW + 1_000;
  assert.equal(store.save(snapshot()), true);
  clock = NOW + RESTART_RESUME_TTL_MS + 2_000;
  assert.equal(store.consume(), null);
  assert.equal(fs.existsSync(filePath()), false);
});

test('rejects timestamps far in the future', () => {
  writeRaw(snapshot({ savedAt: NOW + 60 * 60 * 1000 }));
  assert.equal(store.consume(), null);
  assert.equal(fs.existsSync(filePath()), false);
});

test('accepts a small clock skew from the writer', () => {
  writeRaw(snapshot({ savedAt: NOW + 5_000 }));
  assert.equal(store.consume().threadId, 'thread-1');
});

test('fails closed for corrupt JSON and removes the file', () => {
  writeRaw('{ not json');
  assert.equal(store.consume(), null);
  assert.equal(fs.existsSync(filePath()), false);
});

test('fails closed for unknown or malformed fields and writes nothing', () => {
  const invalid = [
    snapshot({ extra: true }),
    snapshot({ threadId: '' }),
    snapshot({ threadId: 'x'.repeat(257) }),
    snapshot({ route: { pathname: 'relative', search: '', hash: '' } }),
    snapshot({ reading: { messageId: 'm-7', extra: 'nope' } }),
    snapshot({ draft: { text: 'x'.repeat(20_001) } }),
    snapshot({ draft: { contexts: Array.from({ length: 21 }, () => ({})) } }),
    snapshot({ workbench: { open: true, active: 'missing', tabs: ['files'] } }),
    snapshot({ workbench: { open: true, active: null, tabs: Array.from({ length: 21 }, (_, i) => `tab-${i}`) } }),
    snapshot({ queue: { pending: -1, running: 0 } }),
    snapshot({ queue: { pending: 1.5, running: 0 } }),
  ];
  for (const value of invalid) assert.equal(store.save(value), false, JSON.stringify(value).slice(0, 90));
  assert.equal(fs.existsSync(filePath()), false);
});

test('strips desktop identity parameters before persisting and serving the route', () => {
  assert.equal(
    store.save(
      snapshot({
        route: {
          pathname: '/thread/thread-1',
          search: '?__clowder_desktop_version=0.12.0&__clowder_desktop_launch=n1&message=m-7',
          hash: '#appearance',
        },
      }),
    ),
    true,
  );
  assert.deepEqual(store.consume().route, {
    pathname: '/thread/thread-1',
    search: '?message=m-7',
    hash: '#appearance',
  });
});

test('fails closed for external, protocol-relative and non-route addresses', () => {
  const invalidRoutes = [
    { pathname: '//evil.example/thread', search: '', hash: '' },
    { pathname: 'https://evil.example/thread', search: '', hash: '' },
    { pathname: '/\\evil.example', search: '', hash: '' },
    { pathname: '/thread/thread-1', search: 'not-a-query', hash: '' },
    { pathname: '/thread/thread-1', search: '', hash: 'javascript:alert(1)' },
  ];
  for (const route of invalidRoutes) {
    assert.equal(store.save(snapshot({ route })), false, JSON.stringify(route));
  }
  assert.equal(fs.existsSync(filePath()), false);

  writeRaw(snapshot({ route: { pathname: '//evil.example/thread', search: '', hash: '' } }));
  assert.equal(store.consume(), null);
  assert.equal(fs.existsSync(filePath()), false);
});

test('fails closed for a stored snapshot with an unsupported version', () => {
  writeRaw(snapshot({ version: 2 }));
  assert.equal(store.consume(), null);
  assert.equal(fs.existsSync(filePath()), false);
});

test('rejects a snapshot whose serialized form exceeds the file ceiling', () => {
  const contexts = Array.from({ length: 20 }, (_, index) => ({
    type: 'file',
    path: `file-${index}.txt`,
    padding: 'x'.repeat(30_000),
  }));
  assert.equal(store.save(snapshot({ draft: { contexts } })), false);
  assert.equal(fs.existsSync(filePath()), false);
  assert.ok(MAX_SNAPSHOT_BYTES < 1_000_000);
});

test('a later save replaces the earlier snapshot without leaving temp files', () => {
  assert.equal(store.save(snapshot({ threadId: 'old-thread' })), true);
  assert.equal(store.save(snapshot({ threadId: 'new-thread' })), true);
  assert.deepEqual(fs.readdirSync(directory), [RESTART_RESUME_FILE]);
  assert.equal(store.consume().threadId, 'new-thread');
});

test('an unusable data root is reported as a failed save instead of throwing', () => {
  const blocker = path.join(directory, 'blocker');
  fs.writeFileSync(blocker, 'not a directory');
  const blocked = createRestartResume({ userDataRoot: path.join(blocker, 'child'), now: () => NOW });
  assert.equal(blocked.save(snapshot()), false);
  assert.equal(blocked.consume(), null);
});

test('requires a user data root and a clock function', () => {
  assert.throws(() => createRestartResume({}), /userDataRoot/);
  assert.throws(() => createRestartResume({ userDataRoot: directory, now: 3 }), /now must be a function/);
});

test('persists the optional ownerUserId and delivers it exactly once', () => {
  const withOwner = snapshot({ ownerUserId: 'user-42' });
  assert.equal(store.save(withOwner), true);
  assert.equal(JSON.parse(fs.readFileSync(filePath(), 'utf8')).ownerUserId, 'user-42');

  assert.deepEqual(store.consume(), withOwner);
  assert.equal(store.consume(), null);
  assert.equal(fs.existsSync(filePath()), false);
});

test('keeps snapshots written before ownerUserId existed compatible', () => {
  writeRaw(snapshot());
  const resumed = store.consume();
  assert.deepEqual(resumed, snapshot());
  assert.equal(Object.hasOwn(resumed, 'ownerUserId'), false);
});

test('rejects blank, non-string and oversized ownerUserId values', () => {
  const invalidOwners = ['', 42, null, {}, 'x'.repeat(257)];
  for (const ownerUserId of invalidOwners) {
    assert.equal(store.save(snapshot({ ownerUserId })), false, JSON.stringify(ownerUserId));
    assert.equal(fs.existsSync(filePath()), false, JSON.stringify(ownerUserId));

    writeRaw(snapshot({ ownerUserId }));
    assert.equal(store.consume(), null, JSON.stringify(ownerUserId));
    assert.equal(fs.existsSync(filePath()), false, JSON.stringify(ownerUserId));
  }
});

test('preserves a valid ownerUserId verbatim at the length ceiling', () => {
  const ownerUserId = ` ${'x'.repeat(254)} `;
  assert.equal(ownerUserId.length, 256);
  assert.equal(store.save(snapshot({ ownerUserId })), true);
  assert.equal(store.consume().ownerUserId, ownerUserId);
});
