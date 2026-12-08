import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDirectAgentCarrierSession } from '../dist/domains/cats/services/agents/providers/DirectAgentCarrierSession.js';

function ambient(t, key, value) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

test('a complete direct environment does not restore deleted ambient keys at actual spawn', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'issue1666-direct-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  ambient(t, 'ISSUE1666_DELETED', 'ambient-fixture');
  const wire = await createDirectAgentCarrierSession({
    command: process.execPath,
    args: [
      '-e',
      'console.log(JSON.stringify({deleted:process.env.ISSUE1666_DELETED??null,proxy:process.env.HTTP_PROXY}))',
    ],
    cwd: root,
    env: { HTTP_PROXY: 'http://proxy.fixture.invalid:3128' },
    inheritParentEnv: false,
    invocationId: 'issue1666-direct',
  });
  t.after(() => wire.close());
  const events = [];
  for await (const event of wire.read()) events.push(event);
  assert.deepEqual(events, [{ deleted: null, proxy: 'http://proxy.fixture.invalid:3128' }]);
});
