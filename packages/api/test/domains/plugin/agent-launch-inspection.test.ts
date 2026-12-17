import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { agentAdapterLaunchPlanSchema } from '@clowder-ai/agent-contract';
import { createAgentLaunchInspection } from '../../../src/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';

test('one inspection resolves a repeated PATH input once and still checks each distinct helper and CLI', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-inspection-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = basename(process.execPath);
  const plan = (id: string, helper: string, command = cli) =>
    agentAdapterLaunchPlanSchema.parse({
      id,
      action: 'openSession',
      executable: { source: 'packageNode', command: helper, nativeInput: { command } },
      args: [],
      cwd: 'workspace',
      transport: 'stdio',
    });
  await writeFile(join(root, 'a.mjs'), '');
  await writeFile(join(root, 'b.mjs'), '');
  const a = plan('first', 'a.mjs');
  const b = plan('second', 'b.mjs');
  const previous = process.env.PATH;
  process.env.PATH = dirname(process.execPath);
  const stat = t.mock.method(fs, 'statSync');
  syncBuiltinESMExports();
  try {
    const inspect = createAgentLaunchInspection([a, b, plan('third', 'a.mjs')], root);
    assert.deepEqual(await inspect(t.signal), { status: 'ready' });
    assert.equal(stat.mock.calls.filter((call) => call.arguments[0] === process.execPath).length, 1);
    const absentHelper = createAgentLaunchInspection([a, plan('missing', 'absent.mjs')], root);
    assert.deepEqual(await absentHelper(t.signal), { status: 'unavailable', reason: 'native_executable_unavailable' });
    const absentCli = createAgentLaunchInspection([a, plan('other', 'a.mjs', 'missing-cli')], root);
    assert.deepEqual(await absentCli(t.signal), { status: 'not-installed' });
    await rm(join(root, 'b.mjs'));
    assert.deepEqual(await inspect(t.signal), { status: 'unavailable', reason: 'native_executable_unavailable' });
  } finally {
    stat.mock.restore();
    syncBuiltinESMExports();
    process.env.PATH = previous;
  }
});
