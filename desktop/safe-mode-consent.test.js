const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  SAFE_MODE_FILE,
  consumeSafeModeConsent,
  consumeSafeModeRequest,
  requestSafeModeOnce,
  safeModeConsentPath,
  safeModeRequestedFromArgv,
} = require('./safe-mode-consent');

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-mode-consent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('a safe-mode request is consumed exactly once and the marker is deleted', (t) => {
  const root = tempRoot(t);
  assert.equal(safeModeConsentPath(root), path.join(root, SAFE_MODE_FILE));
  assert.equal(consumeSafeModeConsent(root), false, 'no request means no safe mode');

  requestSafeModeOnce(root);
  assert.equal(fs.existsSync(safeModeConsentPath(root)), true);
  assert.equal(consumeSafeModeConsent(root), true);
  assert.equal(fs.existsSync(safeModeConsentPath(root)), false, 'consuming the request removes the marker');
  assert.equal(consumeSafeModeConsent(root), false, 'the next launch must not inherit safe mode');

  requestSafeModeOnce(root);
  assert.equal(consumeSafeModeConsent(root), true, 'a later explicit request still works');
  assert.equal(consumeSafeModeConsent(root), false);
});

test('bad or unrelated marker contents never authorize safe mode and are cleared', (t) => {
  const root = tempRoot(t);
  for (const contents of [
    '{not json',
    '',
    'null',
    '[]',
    JSON.stringify({ scope: 'other', mode: 'safe' }),
    JSON.stringify({ scope: 'single-launch', mode: 'standard' }),
  ]) {
    fs.writeFileSync(safeModeConsentPath(root), contents);
    assert.equal(consumeSafeModeConsent(root), false, `payload ${JSON.stringify(contents)} must be rejected`);
    assert.equal(fs.existsSync(safeModeConsentPath(root)), false, 'an invalid marker is not left behind');
  }
});

test('a marker that cannot be deleted is neutralized and never authorizes a launch', (t) => {
  const root = tempRoot(t);
  requestSafeModeOnce(root);
  const realRmSync = fs.rmSync;
  fs.rmSync = (target, options) => {
    if (path.basename(String(target)) === SAFE_MODE_FILE) {
      const error = new Error('EACCES: permission denied, unlink safe-mode consent');
      error.code = 'EACCES';
      throw error;
    }
    return realRmSync(target, options);
  };
  try {
    for (const attempt of ['first', 'second']) {
      assert.equal(consumeSafeModeConsent(root), false, `${attempt} launch must stay fail-closed`);
      assert.equal(fs.readFileSync(safeModeConsentPath(root), 'utf8'), '', 'the leftover consent is neutralized');
    }
  } finally {
    fs.rmSync = realRmSync;
  }
  assert.equal(consumeSafeModeConsent(root), false, 'a neutralized leftover is never a consent');
  assert.equal(fs.existsSync(safeModeConsentPath(root)), false, 'the next launch clears the leftover');
});

test('--safe-mode requests safe mode without a marker and discards a leftover marker', (t) => {
  const root = tempRoot(t);
  assert.equal(safeModeRequestedFromArgv(['electron', '.', '--safe-mode']), true);
  assert.equal(safeModeRequestedFromArgv(['--safe-mode=true']), true);
  assert.equal(safeModeRequestedFromArgv(['--safe-mode=0']), false);
  assert.equal(safeModeRequestedFromArgv(['--safe-mode=false']), false);
  assert.equal(safeModeRequestedFromArgv(['--safe-mode-extra']), false);
  assert.equal(safeModeRequestedFromArgv(['electron', '.']), false);
  assert.equal(safeModeRequestedFromArgv([]), false);
  assert.equal(safeModeRequestedFromArgv(null), false);

  assert.equal(consumeSafeModeRequest(root, ['electron', '.', '--safe-mode']), true);
  assert.equal(fs.existsSync(safeModeConsentPath(root)), false, 'the argument path does not require a file');
  assert.equal(consumeSafeModeRequest(root, ['electron', '.']), false, 'the argument is not persisted');

  requestSafeModeOnce(root);
  assert.equal(consumeSafeModeRequest(root, ['electron', '.', '--safe-mode']), true);
  assert.equal(
    fs.existsSync(safeModeConsentPath(root)),
    false,
    'a leftover one-launch marker must not survive an explicit argument launch',
  );
  assert.equal(consumeSafeModeRequest(root, ['electron', '.']), false);
});

test('requesting safe mode writes only its marker and never changes user data files', (t) => {
  const root = tempRoot(t);
  const fixtures = [
    ['data/redis/appendonly.aof', 'redis-history\n'],
    ['data/redis/appendonlydir/appendonly.aof.1.base.rdb', 'base-snapshot\n'],
    ['data/evidence.sqlite', 'sqlite-fixture\n'],
    ['desktop-log-retention.json', '30\n'],
    ['project/cat-config.json', '{"cats":[]}\n'],
  ];
  for (const [relative, contents] of fixtures) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  const snapshot = () =>
    fixtures.map(([relative]) => {
      const stat = fs.statSync(path.join(root, relative));
      return {
        relative,
        contents: fs.readFileSync(path.join(root, relative), 'utf8'),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      };
    });
  const before = snapshot();
  const filesBefore = fs
    .readdirSync(root, { recursive: true })
    .map(String)
    .filter((entry) => fs.statSync(path.join(root, entry)).isFile())
    .sort();

  requestSafeModeOnce(root);
  const filesAfterRequest = fs
    .readdirSync(root, { recursive: true })
    .map(String)
    .filter((entry) => fs.statSync(path.join(root, entry)).isFile())
    .sort();
  assert.deepEqual(
    filesAfterRequest.filter((entry) => entry !== SAFE_MODE_FILE),
    filesBefore,
    'the request adds only the marker file',
  );
  assert.deepEqual(snapshot(), before, 'user data contents and metadata are untouched by the request');

  assert.equal(consumeSafeModeConsent(root), true);
  assert.deepEqual(snapshot(), before, 'consuming the marker also leaves user data untouched');
  const filesAfterConsume = fs
    .readdirSync(root, { recursive: true })
    .map(String)
    .filter((entry) => fs.statSync(path.join(root, entry)).isFile())
    .sort();
  assert.deepEqual(filesAfterConsume, filesBefore, 'consuming removes only the marker file');
});
