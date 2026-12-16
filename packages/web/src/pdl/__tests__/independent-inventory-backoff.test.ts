// @vitest-environment node

import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { expect, it } from 'vitest';

const script = readFileSync('public/pdl-app/plugins.js', 'utf8').split('function bindPluginRequests()')[0];
const timeout = Object.assign(new Error('late index'), { name: 'PdlReadError', cause: { name: 'TimeoutError' } });
const forbidden = Object.assign(new Error('forbidden'), { name: 'PdlReadError', cause: { name: 'Error' } });

function fixture(
  firstInventoryFailures: number,
  indexFailure: (id: string, attempt: number) => Error | undefined,
  disabled: string[] = [],
) {
  const plugins = ['late', 'denied', 'healthy', 'later'].map((pluginId) => ({
    pluginId,
    artifact: 'installed',
    intent: disabled.includes(pluginId) ? 'disabled' : 'enabled',
  }));
  let operationChanged: (() => void) | undefined;
  const phases = new Map<string, () => void>();
  const timers = new Map<number, { callback: () => void; delay: number }>();
  const calls: Record<string, number> = {};
  const registered: string[] = [];
  const actions: Record<string, () => void> = {};
  const vm: Record<string, () => string> = {};
  let inventoryReads = 0;
  let nextTimer = 0;
  const context = createContext({
    AbortController,
    S: {},
    A: actions,
    VM: vm,
    CHANGES: {},
    PAGES: {},
    INPUTS: {},
    ENT: {},
    ENGINE_PARTS: {},
    PDL_VIEWS: {},
    SET_AFTER: {},
    PDL_PLUGINS: [],
    PDL_REPLACES: {},
    PDL_SLOT_ITEMS: {},
    pdlReads: () => ({}),
    placementData: () => ({ plugins: { plugins } }),
    plugOn: (id: string) => plugins.some((p) => p.pluginId === id && p.intent === 'enabled'),
    chatPort: {
      async action() {
        inventoryReads++;
        if (inventoryReads <= firstInventoryFailures) throw timeout;
      },
    },
    api: {
      on(name: string, callback: () => void) {
        if (name === 'cat-cafe:plugin-operation-changed') operationChanged = callback;
      },
      async get(path: string) {
        const id = path.split('/').at(-2);
        if (!id) throw new Error('Expected a plugin index path');
        calls[id] = (calls[id] ?? 0) + 1;
        const error = indexFailure(id, calls[id]);
        if (error) throw error;
        return { fragment: { id } };
      },
    },
    onRender: () => {},
    onStart: (phase: string, callback: () => void) => phases.set(phase, callback),
    settleHold: (promise: Promise<unknown>) => promise,
    chatDataRender: async () => {},
    navStale: () => {},
    pdlRegister: (_fragment: object, id: string) => registered.push(id),
    pdlUnregister() {},
    setTimeout: (callback: () => void, delay: number) => {
      const id = ++nextTimer;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout: (id: number) => timers.delete(id),
  });
  runInContext(`${script}\nbindPluginSpaces();`, context);
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  return {
    calls,
    registered,
    timers,
    get inventoryReads() {
      return inventoryReads;
    },
    status: () => vm.pluginEntriesLoad(),
    async start(operation = false) {
      const read = phases.get('theme');
      const register = phases.get('pdl');
      if (!read || !register) throw new Error('Plugin startup callbacks are missing');
      expect(read()).toBeUndefined();
      if (operation) operationChanged?.();
      register();
      await flush();
    },
    async advance() {
      for (const [id, timer] of [...timers]) {
        expect(timer.delay).toBe(30_000);
        timers.delete(id);
        timer.callback();
      }
      await flush();
    },
    async emitOperation() {
      if (!operationChanged) throw new Error('Operation listener missing');
      operationChanged();
      await flush();
    },
    async retry() {
      actions.pluginsReadRetry();
      await flush();
    },
  };
}

it('recovers a late startup index without retrying healthy or denied entries', async () => {
  const f = fixture(0, (id, attempt) => {
    if (id === 'late' && attempt < 3) return timeout;
    if (id === 'denied') return forbidden;
  });
  await f.start();
  expect(f.calls).toEqual({ late: 2, denied: 1, healthy: 1, later: 1 });
  expect(f.registered).toEqual(expect.arrayContaining(['healthy', 'later']));
  expect(f.registered).toHaveLength(2);
  expect(f.timers.size).toBe(1);
  expect(f.status()).toBe('error');

  await f.advance();
  expect(f.calls.late).toBe(3);
  expect(f.calls.denied).toBe(1);
  expect(f.registered).toContain('late');
  await f.retry();
  expect(f.calls).toEqual({ late: 3, denied: 2, healthy: 1, later: 1 });
  expect(f.inventoryReads).toBe(1);
});

it('bounds index recovery and lets one manual retry take over a queued timer', async () => {
  const alwaysLate = (id: string) => (id === 'late' ? timeout : undefined);
  const f = fixture(0, alwaysLate);
  await f.start();
  await f.advance();
  await f.advance();
  expect(f.calls.late).toBe(4);
  expect(f.timers.size).toBe(0);

  const manual = fixture(0, alwaysLate);
  await manual.start();
  await manual.retry();
  await manual.advance();
  expect(manual.calls.late).toBe(3);
  expect(manual.timers.size).toBe(0);
});

it('recovers the initial inventory without waiting to start the shell', async () => {
  const f = fixture(2, () => undefined);
  await f.start();
  expect(f.inventoryReads).toBe(2);
  expect(f.timers.size).toBe(1);
  expect(f.registered).toHaveLength(0);
  await f.advance();
  expect(f.inventoryReads).toBe(3);
  expect(f.registered).toHaveLength(4);
  expect(f.status()).toBe('');
});

it('does not read or retry a disabled index at startup', async () => {
  const f = fixture(0, (id) => (id === 'denied' ? timeout : undefined), ['denied']);
  await f.start();
  expect(f.calls.denied).toBeUndefined();
  expect(f.timers.size).toBe(0);
  expect(f.status()).toBe('');
  await f.retry();
  expect(f.calls.denied).toBeUndefined();
});

it.each([
  false,
  true,
])('keeps bounded cold recovery after three timeouts (operation event during first read = %s)', async (operation) => {
  const f = fixture(3, () => undefined);
  await f.start(operation);
  const afterStart = { reads: f.inventoryReads, timers: f.timers.size, load: f.status() };
  await f.advance();
  await f.advance();
  const outcome = { reads: f.inventoryReads, timers: f.timers.size, load: f.status(), registered: f.registered };
  console.log(JSON.stringify({ operation, afterStart, outcome }));
  expect(outcome).toEqual({ reads: 4, timers: 0, load: '', registered: ['late', 'denied', 'healthy', 'later'] });
});

it.each([
  'backoff',
  'in-flight-and-backoff',
])('keeps startup recovery when a pushed operation arrives in %s', async (timing) => {
  const f = fixture(3, () => undefined);
  await f.start(timing === 'in-flight-and-backoff');
  expect(f.inventoryReads).toBe(2);
  expect(f.timers.size).toBe(1);
  await f.emitOperation();
  const afterEvent = { reads: f.inventoryReads, timers: f.timers.size, load: f.status() };
  await f.advance();
  await f.advance();
  const outcome = { reads: f.inventoryReads, timers: f.timers.size, load: f.status(), entries: f.registered.length };
  console.log(JSON.stringify({ timing, afterEvent, outcome }));
  expect(afterEvent).toEqual({ reads: 2, timers: 1, load: 'error' });
  expect(outcome).toEqual({ reads: 4, timers: 0, load: '', entries: 4 });
});

it('allows an explicit retry to take over a scheduled inventory recovery', async () => {
  const f = fixture(2, () => undefined);
  await f.start();
  expect(f.timers.size).toBe(1);
  await f.retry();
  expect([f.inventoryReads, f.timers.size, f.registered.length, f.status()]).toEqual([3, 0, 4, '']);
});

it('refreshes on a new operation after the automatic inventory budget is exhausted', async () => {
  const f = fixture(4, () => undefined);
  await f.start();
  await f.advance();
  await f.advance();
  expect([f.inventoryReads, f.timers.size, f.registered.length, f.status()]).toEqual([4, 0, 0, 'error']);
  await f.emitOperation();
  expect([f.inventoryReads, f.timers.size, f.registered.length, f.status()]).toEqual([5, 0, 4, '']);
});
