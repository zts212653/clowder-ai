'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const script = readFileSync(path.join(__dirname, 'scripts/build-desktop.ps1'), 'utf8');

test('portable zip packaging streams with tar.exe and keeps a fallback', () => {
  assert.match(script, /Get-Command tar\.exe/);
  assert.match(script, /& \$tarExe\.Source -a -c -f \$zipPath -C \$staging \./);
  assert.match(script, /Compress-Archive -Path "\$staging\\\*"/);
  assert.match(script, /Portable zip did not produce output/);
});
