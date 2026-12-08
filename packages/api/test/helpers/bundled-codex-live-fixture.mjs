import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createLiveCompanionWorkerPort } from '../../dist/domains/concierge/live/companion/live-companion-worker-port.js';
import { BUNDLED_PACKAGE_ARCHIVES } from '../../dist/domains/plugin/bundled-package-index.js';
import { preflightPluginArchive } from '../../dist/domains/plugin/external-runtime/archive-preflight.js';

const sourcePrefix = 'package/src/';
const codexFixtureSource = /^(?:app-server\/[a-z-]+|readonly-features|native-served-model)\.mjs$/u;

export async function loadBundledCodexFixture(signal) {
  const bundled = Object.values(BUNDLED_PACKAGE_ARCHIVES).find((row) => row.pluginId === 'official.agent-codex');
  assert.ok(bundled);
  const archive = fileURLToPath(
    new URL('../../dist/domains/plugin/bundled-packages/' + bundled.archivePath, import.meta.url),
  );
  const hash = createHash('sha512');
  const members = await preflightPluginArchive(
    archive,
    signal,
    (path, directory) =>
      !directory && path.startsWith(sourcePrefix) && codexFixtureSource.test(path.slice(sourcePrefix.length)),
    (chunk) => hash.update(chunk),
  );
  assert.equal('sha512-' + hash.digest('base64'), bundled.packageDigest);
  const root = await mkdtemp(join(tmpdir(), 'bundled-codex-live-test-'));
  await mkdir(join(root, 'app-server'));
  for (const [path, data] of members) {
    const name = path.slice(sourcePrefix.length);
    assert.match(name, codexFixtureSource);
    await writeFile(join(root, name), data);
  }
  return {
    load: (file) => import(pathToFileURL(join(root, 'app-server', file))),
    close: () => rm(root, { recursive: true, force: true }),
  };
}

export async function loadCodexReadonlyFeatures(signal = new AbortController().signal) {
  const bundle = await loadBundledCodexFixture(signal);
  try {
    return (await bundle.load('../readonly-features.mjs')).readonlyFeatures;
  } finally {
    await bundle.close();
  }
}

export async function* runBundledCodexLive(
  t,
  { wire, live, prompt, prepare, outcome, threadId = 'native', signal = t.signal },
) {
  const bundle = await loadBundledCodexFixture(signal);
  t.after(bundle.close);
  const { createAppServerRpc } = await bundle.load('app-server-rpc.mjs');
  const { runLiveSession } = await bundle.load('live-session.mjs');
  const exited = Promise.withResolvers();
  const close = async (force) => {
    if (force && wire.terminate) await wire.terminate();
    else await wire.close();
    exited.resolve();
  };
  const rpc = createAppServerRpc({
    stdout: (async function* () {
      for await (const frame of wire.read()) yield Buffer.from(JSON.stringify(frame) + '\n');
    })(),
    stderr: (async function* () {})(),
    exit: (async function* () {
      await exited.promise;
    })(),
    async write(bytes) {
      return wire.write(JSON.parse(Buffer.from(bytes).toString('utf8')));
    },
    endInput: () => close(false),
    terminate: () => close(true),
  });
  const scope = { hostSessionId: 'host-test', nativeSessionId: threadId };
  yield* runLiveSession({
    rpc,
    scope,
    signal,
    initialTurn: { threadId: scope.nativeSessionId, input: [{ type: 'text', text: prompt }] },
    live: createLiveCompanionWorkerPort(live, scope, signal, {
      runtime: { provider: 'openai', carrier: 'app_server', protocol: 'json_rpc' },
      tools: { finalSurface: 'declared_only', declaredServerNames: [] },
      prepare,
      outcome,
    }),
  });
}
