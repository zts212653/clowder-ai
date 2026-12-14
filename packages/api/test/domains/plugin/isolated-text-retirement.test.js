import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createIsolatedAgentAdapterLauncher } from '../../../dist/domains/plugin/declared/agent-adapter/agent-adapter-isolated-text.js';

const pluginId = 'fixture.retirement';
const packageDigest = 'fixture-digest';
const manifest = { pluginId, runtime: { transport: 'builtin', entrypoint: './adapter.mjs' } };
const testRoot = tmpdir();

test('isolated staging receives the turn signal and cancellation before launch creates no Job', async (t) => {
  const root = await mkdtemp(join(testRoot, 'isolated-staging-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const controller = new AbortController();
  let released = false;
  const launcher = createIsolatedAgentAdapterLauncher({
    dataDir: root,
    packages: {
      async resolveInstalledPackage(_digest, _phase, _progress, signal) {
        assert.equal(signal, controller.signal, 'staging must receive the original turn signal');
        controller.abort();
        return {
          rootDir: root,
          manifest,
          async release() {
            released = true;
          },
        };
      },
    },
  });
  await assert.rejects(
    launcher(
      { pluginId, packageDigest, manifest },
      'echo.runIsolatedText',
      'not launched',
      controller.signal,
      async () => {},
    ),
    { name: 'AbortError' },
  );
  assert.equal(released, true);
  await assert.rejects(stat(join(root, 'isolated-text')), { code: 'ENOENT' });
});

test(
  'isolated cleanup releases the package while preserving an unconfirmed Job directory',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const root = await mkdtemp(join(testRoot, 'isolated-retirement-'));
    const jobRecord = join(root, 'job-record');
    await writeFile(jobRecord, 'retained');
    await writeFile(join(root, 'adapter.mjs'), '');
    t.after(() => rm(root, { recursive: true, force: true }));
    const module = new URL(
      '../../../dist/domains/plugin/declared/agent-adapter/agent-adapter-isolated-text.js?retirement-fixture',
      import.meta.url,
    );
    const windowsHost = new URL('../../../dist/utils/windows-provider-host.js', import.meta.url);
    const fakeHost = `data:text/javascript,${encodeURIComponent(`
    export { windowsWorkingDirectory } from ${JSON.stringify(windowsHost.href)};
    export async function prepareWindowsProviderHost() {
      return {
        job: { path: ${JSON.stringify(jobRecord)} },
        async holdWorkingDirectory() { throw new Error('fixture stop before launch'); },
        async close() { return { verdict: 'unknown' }; }
      };
    }
  `)}`;
    const hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (context.parentURL === module.href && specifier.endsWith('/windows-provider-host.js'))
          return { url: fakeHost, shortCircuit: true };
        return nextResolve(specifier, context);
      },
    });
    const isolatedLauncher = await import(module.href).finally(() => hooks.deregister());
    let released = false;
    const launcher = isolatedLauncher.createIsolatedAgentAdapterLauncher({
      dataDir: root,
      packages: {
        async resolveInstalledPackage() {
          return {
            rootDir: root,
            manifest,
            async release() {
              released = true;
            },
          };
        },
      },
    });
    await assert.rejects(
      launcher(
        { pluginId, packageDigest, manifest },
        'echo.runIsolatedText',
        'not launched',
        new AbortController().signal,
        async () => {},
      ),
      /isolated_text_process_not_reaped/,
    );
    assert.equal(released, true);
    assert.ok((await readdir(join(root, 'isolated-text'))).some((name) => name.startsWith('turn-')));
    assert.ok((await stat(jobRecord)).isFile());
  },
);
