import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareInitialPluginInstallation } from '../../../dist/domains/plugin/manager/initial-plugin-installation.js';
import { createInitialPluginSetup } from '../../../dist/domains/plugin/manager/initial-plugin-setup.js';
import { MachineOfficialPluginCatalog } from '../../../dist/domains/plugin/manager/machine-catalog-provider.js';

const bundled = [
  {
    catalogId: 'official.example',
    pluginId: 'official.example',
    packageName: '@clowder-ai/example',
    version: '1.0.0',
    distribution: 'bundled',
    presentation: { displayName: 'Example' },
  },
];

const emptyCatalog = () => ({ plugins: [] });
const validateEmptyCatalog = (value) =>
  value && typeof value === 'object'
    ? { valid: true, catalog: { plugins: [] } }
    : { valid: false, errors: ['not an object'] };

function fetchFailed() {
  return Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }),
  });
}

function catalog(options = {}) {
  return new MachineOfficialPluginCatalog({
    loadCatalog: async () => emptyCatalog(),
    validateCatalog: validateEmptyCatalog,
    bundledEntries: bundled,
    now: () => 1,
    ...options,
  });
}

/** Observe every unhandled rejection for the duration of `run`, including a trailing macrotask. */
async function collectUnhandled(run) {
  const seen = [];
  const handler = (reason) => seen.push(reason);
  process.on('unhandledRejection', handler);
  try {
    await run();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    process.off('unhandledRejection', handler);
  }
  return seen;
}

test('a taxonomy ECONNRESET that rejects before the catalog settles never becomes an unhandled rejection', async () => {
  const provider = catalog({
    loadCatalog: () => new Promise((resolve) => setTimeout(() => resolve(emptyCatalog()), 40)),
    loadTaxonomy: async () => {
      throw fetchFailed();
    },
  });

  const unhandled = await collectUnhandled(async () => {
    const snapshot = await provider.snapshot();
    assert.equal(snapshot.status, 'fresh');
    assert.deepEqual(
      snapshot.entries.map(({ pluginId }) => pluginId),
      ['official.example'],
    );
  });
  assert.deepEqual(unhandled, []);
});

test('a catalog ECONNRESET with a later overlay rejection is fully observed', async () => {
  const provider = catalog({
    loadCatalog: async () => {
      throw fetchFailed();
    },
    contractOverlay: {
      contractVersion: '0.4.0-candidate.3',
      load: () => new Promise((_resolve, reject) => setTimeout(() => reject(fetchFailed()), 40)),
    },
  });

  const unhandled = await collectUnhandled(async () => {
    const snapshot = await provider.snapshot();
    assert.equal(snapshot.status, 'degraded');
    assert.equal(snapshot.errorCode, 'CATALOG_FETCH_FAILED');
  });
  assert.deepEqual(unhandled, []);
});

test('an overlay ECONNRESET that rejects before the catalog settles is handled by the same boundary', async () => {
  const provider = catalog({
    loadCatalog: () => new Promise((resolve) => setTimeout(() => resolve(emptyCatalog()), 40)),
    contractOverlay: {
      contractVersion: '0.4.0-candidate.3',
      load: async () => {
        throw fetchFailed();
      },
    },
  });

  const unhandled = await collectUnhandled(async () => {
    const snapshot = await provider.snapshot();
    assert.equal(snapshot.status, 'degraded');
    assert.equal(snapshot.errorCode, 'CATALOG_FETCH_FAILED');
  });
  assert.deepEqual(unhandled, []);
});

test('an initial-plugins.json ECONNRESET during startup settles through the retry owner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'initial-plugin-selection-'));
  const onFailure = [];
  const controller = new AbortController();
  const setup = createInitialPluginSetup({
    signal: controller.signal,
    retryDelays: [],
    onFailure: (error) => onFailure.push(error),
    run: async () => {
      await prepareInitialPluginInstallation({
        signal: controller.signal,
        statePath: join(root, 'initial-plugin-installation.json'),
        inventory: {},
        catalog: { snapshot: async () => ({ entries: [], status: 'fresh', checkedAt: null }) },
        installer: {},
        loadSelection: async () => {
          throw fetchFailed();
        },
        activate: async () => {},
        onFailure: () => {},
      });
    },
  });

  try {
    const unhandled = await collectUnhandled(async () => {
      setup.retry();
      await setup.waitForActive();
    });
    assert.deepEqual(unhandled, []);
    assert.equal(onFailure.length, 1);
    assert.equal(setup.snapshot().status, 'failed');
  } finally {
    controller.abort();
    await rm(root, { recursive: true, force: true });
  }
});
