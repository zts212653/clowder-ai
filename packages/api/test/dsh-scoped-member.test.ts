import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectDshNativeLaunch } from '../src/config/native-accounts/dsh-installation.js';

test('native recognition requires the qualified installed program and unchanged explicit profile arguments', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-installation-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'program'),
    entry = join(directory, 'lib/bin.js'),
    command = join(root, 'dsh');
  mkdirSync(join(directory, 'lib'), { recursive: true });
  writeFileSync(entry, '#!/usr/bin/env node\nprocess.exit(1);\n');
  if (process.platform !== 'win32') {
    chmodSync(entry, 0o700);
    symlinkSync(entry, command);
  }
  const manifest = join(directory, 'package.json');
  writeFileSync(manifest, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.1-rc.2' }));
  const input = {
    command: process.platform === 'win32' ? process.execPath : command,
    args: process.platform === 'win32' ? [entry, '--profile', 'acp'] : ['--profile', 'acp'],
    env: { DSH_HOME: join(root, 'native') },
    projectRoot: root,
  };
  const inspected = inspectDshNativeLaunch(input);
  assert.ok(inspected);
  assert.equal(inspected.packagePath, manifest);
  assert.equal(inspectDshNativeLaunch({ ...input, args: [...input.args, '--patch', 'untrusted.yml'] }), null);
  writeFileSync(manifest, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0' }));
  assert.ok(inspectDshNativeLaunch(input), 'the installed launch remains supported after a compatible update');
  writeFileSync(manifest, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.0-rc.1' }));
  assert.equal(inspectDshNativeLaunch(input), null);
});
