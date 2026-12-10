import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateManifest } from '@clowder-ai/plugin-contract';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../../../dist/domains/plugin/index.js';
import {
  isBundledArchivePromotion,
  prepareHostInitialPlugins,
} from '../../../dist/domains/plugin/manager/initial-plugin-installation.js';
import { manifest } from '../../plugin-official-package-installer.fixture.js';

for (const rejectArchive of [false, true]) {
  test(`restart holds a selected older bundled Worker until archive promotion (reject archive=${rejectArchive})`, async (t) => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'bundled-restart-upgrade-'));
    let runtime;
    t.after(async () => {
      await runtime?.shutdown('test');
      await rm(projectRoot, { recursive: true, force: true });
    });
    const startsPath = join(projectRoot, 'worker-starts');
    await writeFile(startsPath, '');
    const starts = async () => (await readFile(startsPath, 'utf8')).split('\n').filter(Boolean).sort();
    const pluginId = 'official.upgrade-fixture';
    const unrelatedId = 'third.party-fixture';
    const source = { kind: 'catalog', catalogId: pluginId, packageName: '@clowder-ai/upgrade-fixture' };
    const candidates = new Map();
    for (const [index, label, version] of [
      [1, 'old', '0.1.0'],
      [2, 'replacement', '0.2.0'],
      [3, 'unrelated', '0.1.0'],
    ]) {
      const rootDir = join(projectRoot, label);
      const checked = validateManifest(
        manifest({
          pluginId: label === 'unrelated' ? unrelatedId : pluginId,
          version,
          features: [{ id: 'core', name: 'Core', resources: [], capabilities: [] }],
          signals: undefined,
          runtime: { transport: 'builtin', entrypoint: 'entrypoint.mjs' },
        }),
      );
      assert.ok(checked.valid, JSON.stringify(checked));
      const digest = `sha512-${Buffer.alloc(64, index).toString('base64')}`;
      await mkdir(rootDir);
      await writeFile(
        join(rootDir, 'entrypoint.mjs'),
        `import { appendFileSync } from 'node:fs';
         export default { create() { return { async start() {
           appendFileSync(${JSON.stringify(startsPath)}, ${JSON.stringify(`${label}\n`)});
           ${label === 'old' ? "throw new Error('the old bundled Worker cannot start on the new Host');" : ''}
           return { actions: {}, async stop() {} };
         } }; } };`,
      );
      const candidate = {
        rootDir,
        manifest: JSON.parse(JSON.stringify(checked.manifest)),
        expectedPackageDigest: digest,
        computedPackageDigest: digest,
        packagePluginId: checked.manifest.pluginId,
        signalSchemas: {},
        agentClientMetadata: null,
        ...(label === 'unrelated' ? {} : { provenance: source }),
      };
      candidates.set(label, candidate);
    }
    const fixturePackages = {
      async resolve(packageDigest) {
        const candidate = [...candidates.values()].find((value) => value.computedPackageDigest === packageDigest);
        assert.ok(candidate, packageDigest);
        return {
          rootDir: candidate.rootDir,
          manifest: candidate.manifest,
          verifyIntegrity: async () => {},
          release: async () => {},
        };
      },
    };
    const restartFailures = [];
    const makeRuntime = () =>
      createDormantPluginRuntimeComposition({
        projectRoot,
        messageStore: new MessageStore(),
        builtinPackages: { resolve: ({ packageDigest }) => fixturePackages.resolve(packageDigest) },
        packages: { resolveInstalledPackage: fixturePackages.resolve },
        onPluginStartFailure: (failure) => restartFailures.push(failure),
      });
    const initial = makeRuntime();
    const installed = new Map();
    try {
      for (const label of ['old', 'unrelated']) {
        const { pluginInstanceId } = await initial.inventory.installPackage(candidates.get(label));
        installed.set(label, pluginInstanceId);
        await initial.inventoryStore.transaction(async (tx) => {
          const instance = await tx.instances.get(pluginInstanceId);
          await tx.instances.put({ ...instance, activationState: 'enabled', configReadiness: 'ready' });
        });
      }
    } finally {
      await initial.shutdown('test');
    }

    runtime = makeRuntime();
    const candidate = candidates.get('replacement');
    const entry = {
      catalogId: source.catalogId,
      pluginId,
      packageName: source.packageName,
      version: candidate.manifest.version,
      packageDigest: candidate.computedPackageDigest,
      distribution: 'bundled',
      bundledFormat: 'archive',
    };
    const catalog = { snapshot: async () => ({ entries: [entry], status: 'fresh', checkedAt: 100 }) };
    const managerRuntime = createPluginManagerRuntimeComposition({
      runtime,
      catalogProvider: catalog,
      catalogManifests: [],
    });
    const failures = [];
    const rejected = new Error('fixture replacement archive failed integrity before admission');
    const { promise: hostListening, resolve: markListening } = Promise.withResolvers();
    const preparing = prepareHostInitialPlugins({
      hostListening,
      signal: t.signal,
      runtime,
      managerRuntime: {
        ...managerRuntime,
        officialInstaller: {
          async installFromSnapshot(snapshot, catalogId, target, admit) {
            assert.deepEqual(snapshot.entries, [entry]);
            assert.equal(catalogId, entry.catalogId);
            assert.deepEqual(target, { version: entry.version, packageDigest: entry.packageDigest });
            if (rejectArchive) throw rejected;
            return admit(candidate);
          },
        },
      },
      catalog,
      bundledDefaults: [entry],
      bundledLocalArchiveMigrations: new Set([pluginId]),
      // This restart scenario admits no remote first-install selection; without the stub the
      // production default would fetch the published selection inside a distributable lane.
      loadSelection: async () => ({ schemaVersion: 1, plugins: [] }),
      onFailure: (id, error) => failures.push([id, error]),
    });
    const read = (label) => runtime.inventoryStore.read.instances.get(installed.get(label));
    try {
      const recovery = await runtime.recoverAfterRestart({
        desktopWindowsAfter: hostListening,
        skipResume: (record) => isBundledArchivePromotion(entry, record),
      });
      await runtime.lifecycle.drainRestartRecovery();
      const old = await read('old');
      assert.deepEqual(
        [await starts(), old.activationState, old.runtimeState, recovery.resumeRequested],
        [['unrelated'], 'enabled', 'stopped', 1],
        JSON.stringify(restartFailures),
      );
      assert.equal(old.packageDigest, candidates.get('old').computedPackageDigest);
      const unrelated = await read('unrelated');
      assert.equal(unrelated.activationState, 'enabled');
      assert.equal(unrelated.runtimeState, 'healthy');
    } finally {
      markListening();
      await (await preparing).activate();
    }
    const updated = await read('old');
    assert.equal(updated.pluginInstanceId, installed.get('old'));
    assert.equal(updated.activationState, 'enabled');
    assert.equal(updated.runtimeState, rejectArchive ? 'stopped' : 'healthy');
    assert.equal(updated.packageDigest, candidates.get(rejectArchive ? 'old' : 'replacement').computedPackageDigest);
    assert.equal((await read('unrelated')).runtimeState, 'healthy');
    assert.deepEqual(await starts(), rejectArchive ? ['unrelated'] : ['replacement', 'unrelated']);
    assert.deepEqual(restartFailures, []);
    assert.deepEqual(failures, rejectArchive ? [[pluginId, rejected]] : []);
  });
}
