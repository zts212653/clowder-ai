// @vitest-environment node

import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { createContext, runInContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

type Catalog = { defaultModel: string; defaultModelLabel: string; defaultEffortLabel?: string };

function firstRun() {
  const runtimes = ['a', 'b'].map((id) => ({ id, label: id, selectable: true }));
  const roleSlots = runtimes.map((runtime) => ({
    runtime,
    id: runtime.id,
    selected: true,
    selectable: true,
    form: { displayName: runtime.id, mentionPatterns: `@${runtime.id}`, defaultModel: '', carrier: 'cli' },
  }));
  const detection = { detectedRuntimes: runtimes, roleSlots, readiness: { state: 'ready' } };
  const models = vi.fn(async (): Promise<Catalog> => ({ defaultModel: 'current', defaultModelLabel: 'current' }));
  const action = vi.fn(async (name: string, args: { value: string }) => {
    if (name === 'nativeDetect') return detection;
    if (name !== 'qsRuntimeModels') throw Error(name);
    const { slot } = JSON.parse(args.value);
    return { slot, capabilities: await models() };
  });
  const paint = vi.fn();
  const ctx = createContext({
    VM: {},
    A: {},
    CHANGES: {},
    INPUTS: {},
    SET_AFTER: {},
    PAGES: {},
    ENT: {},
    FORMS: {},
    S: { route: 'home', popOn: { nativeSetup: true } },
    CS: { voice: {} },
    PLATFORM: { uuid: () => 'first-run' },
    document: { addEventListener() {} },
    on() {},
    formDraft() {},
    beforeRender() {},
    settleHold: <T>(p: T) => p,
    render: paint,
    chatDataRender: paint,
    tc: (key: string, value?: string) => (key === 'nativeSetup.signInHint' ? key : value || key),
    chatRead: () => ({ cats: [] }),
    chatPort: { action },
    api: { on() {} },
    memberFields: {},
    setTimeout: vi.fn(() => 1),
    clearTimeout: vi.fn(),
  });
  runInContext(`${readFileSync('public/pdl-app/members.js', 'utf8')}\nbindMembers();`, ctx);
  return { A: ctx.A, S: ctx.S, view: ctx.VM.nativeSetup, detection, action, models, paint };
}

it('guides inline sign-in without inventing a login command or hiding one the client supplied', async () => {
  const { A, view, detection } = firstRun();
  for (const runtime of detection.detectedRuntimes) {
    Object.assign(runtime, {
      selectable: false,
      installed: true,
      setupTarget: 'inline',
      readiness: { status: 'login_required', loginCommand: runtime.id === 'b' ? 'b login' : undefined },
    });
  }
  await A.nativeDetect({ refresh: false });
  expect(view().detectedRuntimes).toMatchObject([
    { state: 'loginRequired', setupHint: 'nativeSetup.signInHint', loginCommand: undefined },
    { state: 'loginRequired', loginCommand: 'b login' },
  ]);
});

it('shows confirmed first-run roles as each catalog resolves and keeps creation locked until all finish', async () => {
  const { A, view, action, models, paint } = firstRun();
  const slow = Promise.withResolvers<Catalog>();
  models.mockImplementationOnce(() => slow.promise);
  paint.mockImplementation(view);
  const ready = A.nativeDetect({ refresh: false });
  expect(paint.mock.results.at(-1)?.value).toMatchObject({ initialScan: true, detecting: true, createDisabled: true });
  await setImmediate();
  expect(paint.mock.results.at(-1)?.value).toMatchObject({
    detecting: false,
    anyBusy: true,
    readyCount: 2,
    createDisabled: true,
    items: [
      { loading: true, modelDisabled: true, modelPlaceholder: 'nativeSetup.loadingModels' },
      { loading: false, modelDisabled: false, modelInput: 'current' },
    ],
  });
  await A.nativeCreate();
  await A.nativeDetect({ refresh: true });
  expect(action.mock.calls.map(([name]) => name)).toEqual(['nativeDetect', 'qsRuntimeModels', 'qsRuntimeModels']);
  slow.resolve({ defaultModel: 'slow', defaultModelLabel: 'slow' });
  await ready;
  expect(view()).toMatchObject({ anyBusy: false, createDisabled: false, items: [{ modelInput: 'slow' }, {}] });
});

it('keeps a failed catalog visible and prevents creating the team with missing preferences', async () => {
  const { A, view, models } = firstRun();
  models.mockRejectedValueOnce(new Error('catalog unavailable'));
  await A.nativeDetect({ refresh: false });
  expect(view()).toMatchObject({
    anyBusy: false,
    createDisabled: true,
    items: [{ error: 'catalog unavailable', modelDisabled: true }, { modelInput: 'current' }],
  });
});

it('keeps a provisional first scan out of the team and retries without requesting catalogs', async () => {
  const { A, detection, view, models } = firstRun();
  detection.readiness.state = 'starting';
  await A.nativeDetect({ refresh: false });
  expect(view()).toMatchObject({ retrying: true, items: [], createDisabled: true });
  expect(models).not.toHaveBeenCalled();
});

it('keeps the previous rows locked until a manual re-detect has replaced all catalogs', async () => {
  const { A, view, models } = firstRun();
  await A.nativeDetect({ refresh: false });
  const slow = Promise.withResolvers<Catalog>();
  models.mockImplementationOnce(() => slow.promise);
  const refresh = A.nativeDetect({ refresh: true });
  await setImmediate();
  expect(view()).toMatchObject({
    detecting: true,
    createDisabled: true,
    items: [{ modelDisabled: true, modelInput: 'current' }, { modelDisabled: true }],
  });
  slow.resolve({ defaultModel: 'replacement', defaultModelLabel: 'replacement' });
  await refresh;
  expect(view().items[0].modelInput).toBe('replacement');
});

it('ignores a discarded scan that resolves after the replacement, including its cache write', async () => {
  const { A, S, view, models } = firstRun();
  const slow = Promise.withResolvers<Catalog>();
  models.mockImplementationOnce(() => slow.promise);
  const stale = A.nativeDetect({ refresh: false });
  await setImmediate();
  A.nativeSetupSkip();
  S.popOn.nativeSetup = true;
  await A.nativeDetect({ refresh: true });
  slow.resolve({ defaultModel: 'stale', defaultModelLabel: 'stale' });
  await stale;
  A.nativeSetupSkip();
  S.popOn.nativeSetup = true;
  await A.nativeDetect({ refresh: false });
  expect(models).toHaveBeenCalledTimes(4);
  expect(view().items[0].modelInput).toBe('current');
});

const dualCatalog = {
  defaultModel: 'current',
  defaultModelLabel: 'current',
  carrierOptions: ['cli', 'app_server'].map((value) => ({ value, label: value })),
};

it.each([
  'capabilities',
  'supportedCarriers',
  'memberCarriers',
])('refreshes only the changed catalog when %s narrows on reopen', async (field) => {
  const { A, S, detection, view, models } = firstRun();
  const setCarriers = (carriers: string[]) =>
    Object.assign(detection.detectedRuntimes[0], {
      capabilities: { carriers: ['cli', 'app_server'] },
      supportedCarriers: ['cli', 'app_server'],
      memberCarriers: ['cli', 'app_server'],
      [field]: field === 'capabilities' ? { carriers } : carriers,
    });
  setCarriers(['cli', 'app_server']);
  models.mockResolvedValueOnce(dualCatalog);
  await A.nativeDetect({ refresh: false });
  expect(view().items[0].carrierOptions).toHaveLength(2);
  A.nativeSetupSkip();
  S.popOn.nativeSetup = true;
  setCarriers(['cli']);
  await A.nativeDetect({ refresh: false });
  expect(view().items[0]).toMatchObject({ carrierOptions: null, currentCarrier: 'cli' });
  expect(models).toHaveBeenCalledTimes(3);
});

it.each([
  'failed',
  'starting',
  'disconnected',
])('retains saved receipts and locks pending carriers until recovery after a %s scan', async (state) => {
  const { A, S, view, action, models } = firstRun();
  models.mockResolvedValueOnce(dualCatalog);
  await A.nativeDetect({ refresh: false });
  S.nativeSetup.rows[1].created = { id: 'saved', mentionPatterns: ['@saved'] };
  if (state === 'disconnected') action.mockRejectedValueOnce(new Error(state));
  else action.mockResolvedValueOnce({ readiness: { state }, detectedRuntimes: [], roleSlots: [] });
  await A.nativeDetect({ refresh: true });
  expect(view()).toMatchObject({
    createDisabled: true,
    readiness: { state: state === 'disconnected' ? 'failed' : state },
    noClients: false,
    items: [
      { selected: true, selectable: false, carrierOptions: null, carrierDisabled: true },
      { existingId: 'saved' },
    ],
  });
  action.mockClear();
  await A.nativeCreate();
  expect(action).not.toHaveBeenCalled();
  await A.nativeDetect({ refresh: true });
  expect(view()).toMatchObject({
    createDisabled: false,
    items: [{ selected: true, currentCarrier: 'cli', carrierDisabled: false }, { existingId: 'saved' }],
  });
  expect(action.mock.calls.map(([name]) => name)).toEqual(['nativeDetect', 'qsRuntimeModels']);
});

it.each([
  'Neon',
  'Neon (High)',
])('shows the native route with a single variant for %s and preserves explicit aliases', async (label) => {
  const { A, view, models, detection } = firstRun();
  detection.roleSlots[1].form.defaultModel = 'default';
  models.mockResolvedValueOnce({ defaultModel: 'neon-high', defaultModelLabel: label, defaultEffortLabel: 'high' });
  models.mockResolvedValueOnce({ defaultModel: 'gateway/local', defaultModelLabel: 'gateway/local' });
  await A.nativeDetect({ refresh: false });
  const items = view().items as Array<{
    form: { defaultModel?: string };
    modelDefaultLabel: string;
    modelInput: string;
    modelValue: string;
    modelOptions: Array<{ v: string; label: string }>;
  }>;
  expect(items).toHaveLength(2);
  expect(items).toMatchObject([
    {
      modelDefaultLabel: 'Neon (High) · neon-high',
      modelInput: 'Neon (High) · neon-high',
      modelValue: '',
      form: { defaultModel: '' },
    },
    {
      modelDefaultLabel: 'gateway/local',
      modelInput: 'gateway/local',
      modelValue: '',
      form: { defaultModel: 'default' },
    },
  ]);
  for (const item of items) {
    expect(item.modelOptions.every((option) => option.v !== 'default' && !option.label.includes('default'))).toBe(true);
    expect(JSON.stringify(item.modelOptions)).not.toContain('"default"');
  }
});

it('keeps an explicit non-sentinel model alias instead of the local default', async () => {
  const { A, view, models, detection } = firstRun();
  detection.roleSlots[0].form.defaultModel = 'gateway/custom-alias';
  models.mockResolvedValueOnce({ defaultModel: 'local-default', defaultModelLabel: 'Local default' });
  models.mockResolvedValueOnce({ defaultModel: 'local-default', defaultModelLabel: 'Local default' });
  await A.nativeDetect({ refresh: false });
  const explicit = view().items[0] as {
    form: { defaultModel?: string };
    modelDefaultLabel: string;
    modelInput: string;
    modelValue: string;
    modelOptions: Array<{ v: string; label: string }>;
  };
  expect(explicit).toMatchObject({
    form: { defaultModel: 'gateway/custom-alias' },
    modelInput: 'gateway/custom-alias',
    modelValue: 'gateway/custom-alias',
  });
  expect(explicit.modelDefaultLabel).toContain('Local default');
  expect(explicit.modelInput).not.toContain('Local default');
  expect(explicit.modelOptions.every((option) => option.v !== 'default')).toBe(true);
  expect(JSON.stringify(explicit.modelOptions)).not.toContain('"default"');
});
