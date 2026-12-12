import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type MachineCatalogValidationResult,
  MachineOfficialPluginCatalog,
} from '../../../dist/domains/plugin/manager/machine-catalog-provider.js';

const bundled = [
  {
    catalogId: 'official.example',
    pluginId: 'official.example',
    packageName: '@clowder-ai/example',
    version: '1.0.0',
    distribution: 'bundled' as const,
    presentation: { displayName: 'Example' },
  },
];

const validateEmptyCatalog = (value: unknown): MachineCatalogValidationResult =>
  value && typeof value === 'object'
    ? { valid: true, catalog: { plugins: [] } as never }
    : { valid: false, errors: ['not an object'] };

function catalog(loadCatalog: () => Promise<unknown>, loadTaxonomy?: () => Promise<unknown>) {
  return new MachineOfficialPluginCatalog({
    loadCatalog,
    ...(loadTaxonomy && { loadTaxonomy }),
    validateCatalog: validateEmptyCatalog,
    bundledEntries: bundled,
    now: () => 1,
  });
}

test('ECONNRESET from the machine catalog degrades to the bundled catalog without rejecting', async () => {
  const provider = catalog(async () => {
    throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } });
  });

  const snapshot = await provider.snapshot();
  assert.equal(snapshot.status, 'degraded');
  assert.equal(snapshot.errorCode, 'CATALOG_FETCH_FAILED');
  assert.deepEqual(
    snapshot.entries.map(({ pluginId }) => pluginId),
    ['official.example'],
  );
  assert.equal(provider.localSnapshot().entries.length, 1);
});

test('a taxonomy transport failure still accepts the catalog and keeps the bundled taxonomy', async () => {
  const provider = catalog(
    async () => ({ plugins: [] }),
    async () => {
      throw Object.assign(new Error('taxonomy failed'), { code: 'ETIMEDOUT' });
    },
  );

  const snapshot = await provider.snapshot();
  assert.equal(snapshot.status, 'fresh');
  assert.equal(snapshot.entries.length, 1);
});

test('an unexpected refresh failure is converted to a degraded snapshot', async () => {
  const provider = catalog(
    async () => ({ plugins: [] }),
    async () => {
      throw new Error('unexpected taxonomy failure');
    },
  );
  // Replace the validator with one that throws to exercise the catch-all guard.
  const failing = new MachineOfficialPluginCatalog({
    loadCatalog: async () => ({}),
    loadTaxonomy: async () => ({}),
    validateCatalog: () => {
      throw new Error('validator crashed');
    },
    bundledEntries: bundled,
  });

  const snapshot = await failing.snapshot();
  assert.equal(snapshot.status, 'degraded');
  assert.equal(snapshot.errorCode, 'CATALOG_CONTRACT_INVALID');
  assert.equal((await provider.snapshot()).status, 'fresh');
});
