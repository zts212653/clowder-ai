import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const script = await readFile(new URL('../../../../web/public/pdl-app/plugins.js', import.meta.url), 'utf8');

test('startup requests only enabled plugin indexes with potential PDL, two at a time', async () => {
  const candidates = [
    ...Array.from({ length: 15 }, (_, i) => ({
      pluginId: `disabled-${i}`,
      artifact: 'installed',
      intent: 'disabled',
      consolePdl: 'unknown',
    })),
    ...Array.from({ length: 15 }, (_, i) => ({
      pluginId: `empty-${i}`,
      artifact: 'installed',
      intent: 'enabled',
      consolePdl: 'none',
    })),
    ...['known', 'pending', 'legacy'].map((pluginId, i) => ({
      pluginId,
      artifact: 'installed',
      intent: 'enabled',
      consolePdl: ['present', 'unknown', undefined][i],
    })),
  ];
  const callbacks = new Map();
  const starts = new Map();
  const reads = [];
  const actions = [];
  const pending = [];
  const state = {
    A: {},
    AbortController,
    CHANGES: {},
    ENGINE_PARTS: {},
    ENT: {},
    INPUTS: {},
    PAGES: {},
    S: {},
    SET_AFTER: {},
    VM: {},
    api: {
      on(name, invoke) {
        if (!callbacks.has(name)) callbacks.set(name, []);
        callbacks.get(name).push(invoke);
      },
      get(path) {
        reads.push(path.split('/').at(-2));
        const { promise, resolve } = Promise.withResolvers();
        pending.push(() => resolve({ fragment: null }));
        return promise;
      },
    },
    chatPort: {
      action: async (name, args) => {
        actions.push({ name, args });
        return candidates;
      },
    },
    chatDataRender: async () => {},
    onRender() {},
    onStart(name, invoke) {
      starts.set(name, invoke);
    },
    pdlReads: () => ({}),
    placementData: () => ({ plugins: { plugins: candidates } }),
    clearTimeout,
    setTimeout,
    settleHold: (promise) => promise,
  };
  runInNewContext(`${script}\nbindPluginSpaces();`, state);
  await starts.get('theme')();
  starts.get('pdl')();
  await setImmediate();
  // The first inventory read is local: startup never waits for marketplace discovery.
  assert.deepEqual(
    actions.map(({ name, args }) => [name, args.inventoryOnly, args.local]),
    [['settingsPluginsRead', 'true', 'true']],
  );
  assert.deepEqual(reads, ['known', 'pending']);
  pending.shift()();
  await setImmediate();
  assert.deepEqual(reads, ['known', 'pending', 'legacy']);
  pending.splice(0).forEach((resolve) => {
    resolve();
  });
  await setImmediate();
  assert.deepEqual(reads, ['known', 'pending', 'legacy']);

  // An explicitly viewed disabled plugin can still load its index.
  for (const invoke of callbacks.get('sources:needed')) invoke({ added: ['pluginDetail:disabled-0'] });
  await setImmediate();
  assert.deepEqual(reads, ['known', 'pending', 'legacy', 'disabled-0']);
  pending.shift()();
  await setImmediate();

  candidates[1].intent = 'enabled';
  callbacks.get('cat-cafe:plugin-operation-changed')[0]();
  await setImmediate();
  assert.deepEqual(reads, ['known', 'pending', 'legacy', 'disabled-0', 'disabled-1']);
  pending.shift()();
});
