// Which addresses the Hub's web server listens on. Its default keeps LAN access; a machine that should only
// be used locally can ask for loopback.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

function frontendCommand(bind, { prod = false } = {}) {
  const env = { ...process.env, CAT_CAFE_WEB_BIND_HOST: bind };
  delete env.CAT_CAFE_ALPHA_COORDINATES;
  delete env.CAT_CAFE_F317_LOCAL_NOTE_LAB;
  return spawnSync(
    'bash',
    [
      '-c',
      `source scripts/start-dev.sh --source-only ${prod ? '--prod-web' : ''} >/dev/null; trap - EXIT INT TERM; frontend_launch_command`,
    ],
    { cwd: root, encoding: 'utf8', env },
  );
}

test('the web listens on every interface unless loopback is asked for', () => {
  assert.match(frontendCommand('', { prod: true }).stdout, /next start -p \d+ -H 0\.0\.0\.0$/);
  assert.match(frontendCommand('127.0.0.1', { prod: true }).stdout, /next start -p \d+ -H 127\.0\.0\.1$/);
  assert.doesNotMatch(frontendCommand('').stdout, / -H /);
  assert.match(frontendCommand('127.0.0.1').stdout, /next dev -p \d+ -H 127\.0\.0\.1$/);
});

test('an unsupported address stops the launcher instead of listening somewhere unexpected', () => {
  for (const bind of ['localhost', '192.168.1.10', '127.0.0.1 ']) {
    const result = frontendCommand(bind, { prod: true });
    assert.notEqual(result.status, 0, bind);
    assert.match(result.stderr, /CAT_CAFE_WEB_BIND_HOST/, bind);
  }
});
