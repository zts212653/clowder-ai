import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

function captureHostLogs(args, logDir) {
  return execFileSync(process.execPath, ['--import', import.meta.resolve('tsx'), ...args], {
    env: { ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'warn', LOG_CLI_STDERR: '1', LOG_DIR: logDir },
    encoding: 'utf8',
    windowsHide: true,
  });
}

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
  const stdout = captureHostLogs(['--input-type=module', '--eval', fixture], logDir);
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

test('a real isolated child forwards only its first allowed stderr diagnostic and keeps no stderr tail', async (t) => {
  const tempRoot = resolve(tmpdir());
  const root = await mkdtemp(join(tempRoot, 'isolated-text-child-diagnostics-'));
  t.after(async () => {
    assert.equal(dirname(root), tempRoot);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const packageDir = join(root, 'package');
  const logDir = join(root, 'logs');
  await mkdir(packageDir);
  await writeFile(
    join(packageDir, 'adapter.mjs'),
    `
      export default { create() { return { start() { return { actions: {
        async 'fixture.runIsolatedText'({ text }) {
          const newline = String.fromCharCode(10);
          for (const line of [
            'fixture-private-stderr',
            'isolated-text-diagnostic unapproved_reason',
            'isolated-text-diagnostic http_error 099',
            'isolated-text-diagnostic http_error 600',
            'isolated-text-diagnostic http_error 403 fixture-private-suffix',
            'isolated-text-diagnostic timeout ',
            'extra isolated-text-diagnostic invalid_input',
            'isolated-text-diagnostic ' + text,
            'isolated-text-diagnostic request_failed',
          ]) process.stderr.write(line + newline);
          process.exitCode = 17;
          return { status: 'unavailable' };
        },
      } }; } }; } };
    `,
  );
  const launcherUrl = new URL(
    '../../../src/domains/plugin/declared/agent-adapter/agent-adapter-isolated-text.ts',
    import.meta.url,
  );
  const fixture = `
    import assert from 'node:assert/strict';
    import { createIsolatedAgentAdapterLauncher } from ${JSON.stringify(launcherUrl.href)};
    const manifest = { runtime: { entrypoint: './adapter.mjs' } };
    const launcher = createIsolatedAgentAdapterLauncher({
      dataDir: ${JSON.stringify(root)},
      packages: {
        async resolveInstalledPackage() {
          return { rootDir: ${JSON.stringify(packageDir)}, manifest, async verifyIntegrity() {}, async release() {} };
        },
      },
    });
    for (const text of ['http_error 403', 'invalid_response']) {
      const result = await launcher(
        { pluginId: 'fixture.diagnostics', packageDigest: 'fixture-digest', manifest },
        'fixture.runIsolatedText', text, AbortSignal.timeout(30_000), async () => {},
      );
      assert.equal(result, undefined);
    }
  `;
  const fixturePath = join(root, 'host.mjs');
  await writeFile(fixturePath, fixture);
  const stdout = captureHostLogs([fixturePath], logDir);
  const entries = stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const exits = entries.filter((entry) => entry.msg === 'CLI abnormal exit');
  assert.deepEqual(
    exits.map((entry) => entry.exitCode),
    [17, 17],
  );
  const diagnostics = entries
    .filter((entry) => entry.module === 'plugin-isolated-text')
    .map(({ level, time, pid, hostname, module, msg, ...fields }) => {
      assert.equal(msg, 'Isolated text adapter diagnostic');
      return fields;
    });
  assert.deepEqual(diagnostics, [{ type: 'http_error', httpStatus: 403 }, { type: 'invalid_response' }]);
  assert.ok(exits.every((entry) => entry.stderrEmpty === true));
  assert.doesNotMatch(stdout, /fixture-private-|unapproved_reason|isolated-text-diagnostic /);
});
