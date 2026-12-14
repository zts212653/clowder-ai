import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { clearEnvironmentCache, getEnvironmentProfile } from '../dist/domains/services/environment-detector.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';

async function fixture() {
  return mkdtemp(join(tmpdir(), 'runtime-io-liveness-'));
}
async function executable(path, text) {
  await writeFile(path, text);
  await chmod(path, 0o755);
}
test('R09: cold concurrent environment requests share a probe while the event loop responds', async () => {
  clearEnvironmentCache();
  let yielded = false;
  const marker = yieldTurn().then(() => {
    yielded = true;
  });
  const [first, second] = await Promise.all([getEnvironmentProfile(true), getEnvironmentProfile(true)]);
  assert.ok(yielded, 'environment detection blocked the API event loop');
  assert.equal(first, second, 'cold callers should share one result');
  await marker;
});
test(
  'R10: PATH lookup does not launch which on a cold resolution',
  { skip: process.platform === 'win32' },
  async () => {
    const root = await fixture();
    const previousPath = process.env.PATH;
    const command = `io-liveness-cli-${process.pid}`;
    try {
      await executable(join(root, command), '#!/bin/sh\nexit 0\n');
      await executable(join(root, 'which'), `#!/bin/sh\n/bin/sleep 0.3\nprintf '%s\\n' '${join(root, command)}'\n`);
      process.env.PATH = root;
      invalidateCliCommand(command);
      const started = performance.now();
      assert.equal(resolveCliCommand(command), join(root, command));
      assert.ok(performance.now() - started < 150, 'synchronous PATH subprocess blocked the API');
    } finally {
      process.env.PATH = previousPath;
      invalidateCliCommand(command);
      await rm(root, { recursive: true, force: true });
    }
  },
);
