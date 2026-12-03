const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const who = execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' });
const sid = who.match(/,"(S-1-\d+(?:-\d+)+)"/)[1];
assert.equal(sid, input.sid, 'the real Windows token must match the actor');
const groups = execFileSync('whoami.exe', ['/groups', '/fo', 'csv', '/nh'], { encoding: 'utf8' });
assert.equal(groups.includes('S-1-5-32-544'), false, 'the fixture must use an ordinary account');
const runtime = require(path.join(input.repo, 'desktop/runtime-config.js'));
if (input.operation === 'prepare') {
  runtime.prepareDesktopStorage(
    { setPath: () => assert.fail('a broken binding must not initialize Electron data') },
    { showErrorBox: (title, message) => console.log(JSON.stringify({ sid, title, message, profileInitialized: false })) },
    {},
    input.executable,
  );
  assert.fail('invalid data root must exit before services');
} else if (input.operation === 'cannot-read') {
  assert.throws(() => fs.readFileSync(path.join(input.dataRoot, 'synthetic-old-conversation.txt')), error => ['EACCES', 'EPERM'].includes(error.code));
  assert.throws(() => fs.readdirSync(input.dataRoot), error => ['EACCES', 'EPERM'].includes(error.code));
  assert.throws(() => fs.writeFileSync(path.join(input.dataRoot, 'b-must-not-write.txt'), 'fixture denied', { flag: 'wx' }), error => ['EACCES', 'EPERM'].includes(error.code));
  console.log(JSON.stringify({ sid, profileReadDenied: true, profileListDenied: true, profileWriteDenied: true }));
} else if (input.operation === 'validate') {
  const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  execFileSync(powershell, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(input.repo, 'desktop/scripts/configure-desktop-instance.ps1'),
    '-AppDir', path.dirname(path.dirname(input.executable)), '-DataRoot', input.dataRoot,
    '-ValidateExternalOwner', '-ExpectedExternalRootKey', Buffer.from(input.dataRoot).toString('base64'),
    '-ExpectedExternalOwner', 'S-1-5-32-544', '-ExpectedExternalBindingSid', input.bindingSid,
  ], { timeout: 45_000, stdio: 'pipe' });
  console.log(JSON.stringify({ sid, helperValidated: true }));
} else {
  const config = runtime.resolveDesktopRuntime({}, input.executable);
  console.log(JSON.stringify({ sid, config }));
}
