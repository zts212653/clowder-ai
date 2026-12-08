import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('isolated text failures log only the lifecycle phase and a fixed reason', async (t) => {
  const logDir = await mkdtemp(join(tmpdir(), 'isolated-text-diagnostics-'));
  t.after(async () => {
    await unlink(join(logDir, 'api.log')).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    await rmdir(logDir);
  });
  const moduleUrl = new URL('../../../src/domains/plugin/host-surface/neutral/isolated-text.ts', import.meta.url);
  const fixture = `
    import assert from 'node:assert/strict';
    import { createPluginIsolatedTextHost } from ${JSON.stringify(moduleUrl.href)};
    const privateValue = 'fixture-private-data';
    const error = Object.assign(new Error(privateValue, { cause: new Error(privateValue) }), {
      code: privateValue,
      request: { privateValue },
      apiKey: privateValue,
      auth: privateValue,
    });
    const request = { catId: 'fixture-private-member', text: privateValue };
    const unavailable = { status: 'unavailable' };
    const makeHost = (prepare, assertCurrent = async () => {}) => createPluginIsolatedTextHost({
      services: { prepare, listMemberIds: () => [] },
      assertCurrent,
    });
    assert.deepEqual(await makeHost(() => undefined).run(request), unavailable);
    assert.deepEqual(await makeHost(() => undefined, async () => { throw error; }).run(request), unavailable);
    assert.deepEqual(await makeHost(() => async () => { throw error; }).run(request), unavailable);
    let checks = 0;
    assert.deepEqual(await makeHost(() => async () => 'discarded result', async () => {
      if (++checks === 2) throw error;
    }).run(request), unavailable);
    const host = makeHost(() => undefined);
    assert.deepEqual(await host.run(request, AbortSignal.abort(error)), unavailable);
    AbortSignal.timeout = () => AbortSignal.abort(error);
    assert.deepEqual(await host.run(request), unavailable);
  `;
  const stdout = execFileSync(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), '--input-type=module', '--eval', fixture],
    {
      env: { ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'warn', LOG_DIR: logDir },
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  assert.doesNotMatch(stdout, /fixture-private-|discarded result/);
  const events = stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const { level, time, pid, hostname, module, msg, ...fields } = JSON.parse(line);
      assert.equal(module, 'plugin-isolated-text');
      assert.equal(msg, 'Isolated text turn unavailable');
      return fields;
    });
  assert.deepEqual(events, [
    { phase: 'admission', reason: 'failure' },
    { phase: 'execution', reason: 'failure' },
    { phase: 'completion', reason: 'failure' },
    { phase: 'admission', reason: 'cancelled' },
    { phase: 'admission', reason: 'deadline' },
  ]);
});
