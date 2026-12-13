// Deliberate fault only. Consume a real probe without ever reporting readiness or producing a reply.
import assert from 'node:assert/strict';
import { realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const temp = realpathSync(process.env.TEMP);
assert.equal(temp, resolve(root, '.tmp'));
assert.equal(process.env.SPIKE_PROFILES_JSON, undefined);
assert.equal(process.env.SPIKE_EXEC_JSON, undefined);
const record = method => writeFileSync(join(temp, 'probe-stall-' + process.pid + '.json'),
  JSON.stringify({ pid: process.pid, parentPid: process.ppid, method, at: Date.now() }), { mode: 0o600 });
if (process.argv.includes('--version')) record('--version');
else {
  const lines = createInterface({ input: process.stdin });
  lines.once('line', line => {
    const { method } = JSON.parse(line);
    assert.equal(method, 'initialize');
    record(method);
  });
}
// If the Host fails to terminate this exact process, the evidence gate must fail.
setTimeout(() => process.exit(78), 240_000);
