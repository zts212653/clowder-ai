import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';

const source = await readFile(new URL('../public/pdl-app/members.js', import.meta.url), 'utf8');

function setup() {
  const A = {};
  const VM = {};
  const CHANGES = {};
  const INPUTS = {};
  const S = { popOn: { nativeSetup: true }, route: 'chat' };
  const calls = [];
  let beforePaint;
  let timerId = 0;
  const timers = new Map();
  const scenario = {
    detectEmpty: false,
    starting: false,
    partialEmpty: false,
    noModel: false,
    requireInitialModel: false,
    rejectSecond: false,
    followOnly: false,
    extraRuntimes: [],
  };
  const runtime = { id: 'one', label: 'One CLI', selectable: true, installed: true };
  const blocked = {
    id: 'no-auth',
    label: 'Sign-in CLI',
    installed: true,
    selectable: false,
    readiness: { status: 'login_required', loginCommand: 'example login' },
  };
  const roleSlots = ['architect', 'reviewer', 'creative', 'supplemental'].map((roleKind, i) => ({
    id: roleKind,
    roleLabel: 'Role ' + i,
    supplemental: i >= 3,
    runtime,
    selected: i < 3,
    selectable: true,
    form: {
      displayName: 'Cat ' + i,
      mentionPatterns: '@cat-' + i,
      clientId: 'default-client',
      carrier: 'cli',
      defaultModel: 'model',
      cliEffort: '',
    },
  }));

  const ctx = createContext({
    A,
    VM,
    setTimeout(callback, ms) {
      assert.ok(ms > 0);
      timers.set(++timerId, { callback, ms });
      return timerId;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    S,
    CHANGES,
    INPUTS,
    CS: { voice: {} },
    SET_AFTER: {},
    ENT: {},
    PAGES: {},
    FORMS: {},
    PLATFORM: { uuid: () => 'journey' },
    formDraft() {},
    beforeRender: (callback) => {
      beforePaint = callback;
    },
    on() {},
    api: { on() {} },
    document: { addEventListener() {} },
    chatRead: () => ({ cats: [] }),
    pdlClone: (value) => JSON.parse(JSON.stringify(value)),
    render() {},
    chatDataRender() {},
    settleHold: (promise) => promise,
    tc: (key) => key,
    tcOr: (key) => key,
    chatPort: {
      async action(action, args) {
        calls.push({ action, args });
        if (action === 'nativeDetect') {
          if (scenario.starting)
            return { roleSlots: [], detectedRuntimes: [], readiness: { state: 'starting', action: 'retry' } };
          if (scenario.partialEmpty)
            return {
              roleSlots: [],
              detectedRuntimes: [],
              readiness: { state: 'ready' },
              partialFailures: [{ id: 'slow-client' }],
            };
          if (scenario.detectEmpty) return { roleSlots: [], detectedRuntimes: [], readiness: { state: 'failed' } };
          return {
            roleSlots: scenario.requireInitialModel
              ? roleSlots.map((slot) => ({ ...slot, selected: false, form: { ...slot.form, defaultModel: '' } }))
              : roleSlots,
            detectedRuntimes: [runtime, blocked, ...scenario.extraRuntimes],
            singleClientReuseMode: !scenario.extraRuntimes.length,
          };
        }
        if (action === 'nativeCreate') {
          const { id } = JSON.parse(args.value);
          if (scenario.rejectSecond && id === 'reviewer') throw new Error('owner rejected');
          return { id: 'saved-' + id };
        }
        if (action === 'membersRead') return {};
        if (action === 'qsRuntimeModels') {
          const { slot, runtime, model } = JSON.parse(args.value);
          const form = {
            ...slot.form,
            ...(slot.runtime?.id !== runtime.id && runtime.form),
            ...(model === undefined ? {} : { defaultModel: model }),
          };
          return {
            slot: {
              ...slot,
              runtime,
              selectable: !scenario.noModel && (!scenario.requireInitialModel || !!form.defaultModel),
              form,
            },
            capabilities: {
              modelOptions: scenario.followOnly
                ? [{ value: '', label: 'Default' }]
                : [
                    { value: 'model', label: 'Model' },
                    { value: 'other', label: 'Other' },
                  ],
              effortOptions: model === 'other' ? [{ value: 'high', label: 'High' }] : null,
            },
          };
        }
        throw new Error('Unexpected action: ' + action);
      },
    },
  });

  runInContext(source + '\nbindMembers();', ctx);
  return {
    A,
    VM,
    CHANGES,
    INPUTS,
    S,
    calls,
    scenario,
    beforePaint,
    timers,
    async advanceRetry() {
      const [[id, entry]] = timers;
      timers.delete(id);
      await entry.callback();
      return entry.ms;
    },
  };
}

test('native setup presents independent role rows even when a single client is ready', async () => {
  const { A, VM } = setup();
  await A.nativeDetect({ refresh: false });
  const vm = VM.nativeSetup();
  assert.equal(vm.singleClientReuseMode, true);
  assert.equal(vm.readyCount, 1);
  assert.equal(vm.totalCount, 2);
  assert.equal(vm.items.length, 3);
  assert.ok(vm.items.every((row) => row.runtime.id === 'one' && row.effortManaged));
  assert.equal(vm.supplemental[0].id, 'supplemental');
  assert.equal(vm.detectedRuntimes[1].state, 'loginRequired');
  assert.equal(vm.createDisabled, false);
});

test('allows typing a model when the only reported option is to follow the local default', async () => {
  const { A, VM, scenario } = setup();
  scenario.followOnly = true;
  await A.nativeDetect({ refresh: false });
  const view = VM.nativeSetup();
  assert.equal(view.items[0].modelOptions[0].label, 'nativeSetup.followNative');
  assert.equal(view.items[0].modelDisabled, false);
  assert.equal(view.createDisabled, false);
});

test('personality changes survive capability refresh when switching models', async () => {
  const { A, VM, CHANGES, INPUTS } = setup();
  await A.nativeDetect({ refresh: false });
  A.nativeAdjust({ id: 'reviewer' });
  INPUTS.nativeIdentity({ target: { value: 'Check the result', dataset: { id: 'reviewer', k: 'roleDescription' } } });
  await CHANGES.nativePreference({ target: { value: 'other', dataset: { id: 'reviewer', k: 'model' } } });
  const row = VM.nativeSetup().items.find((item) => item.id === 'reviewer');
  assert.equal(row.adjusting, true);
  assert.equal(row.form.roleDescription, 'Check the result');
  assert.equal(row.form.defaultModel, 'other');
  assert.equal(row.effortManaged, false);
  assert.equal(row.capabilities.effortOptions[0].value, 'high');
});

test('redetection revalidates the chosen client and keeps its complete creation form', async () => {
  const { A, CHANGES, VM, S, calls, scenario } = setup();
  S.nativeSetupFrom = 'members';
  const selected = {
    id: 'different',
    label: 'Different CLI',
    installed: true,
    selectable: true,
    form: { clientId: 'chosen-client', carrier: 'acp', acpAgentProvider: 'fixture-adapter', acpCommand: 'fixture-cli' },
  };
  scenario.extraRuntimes = [selected];
  await A.nativeDetect({ refresh: false });
  await CHANGES.nativePreference({ target: { value: selected.id, dataset: { id: 'reviewer', k: 'runtime' } } });
  const before = VM.nativeSetup().items.find(({ id }) => id === 'reviewer');
  assert.equal(before.form.clientId, 'chosen-client');

  scenario.extraRuntimes = [{ ...selected, label: 'Refreshed CLI' }];
  await A.nativeDetect({ refresh: true });
  const last = calls
    .filter(({ action }) => action === 'qsRuntimeModels')
    .map(({ args }) => JSON.parse(args.value))
    .findLast(({ slot }) => slot.id === 'reviewer');
  assert.equal(last.runtime.label, 'Refreshed CLI');
  assert.deepEqual(last.slot.form, before.form);
  await A.nativeCreate();
  const created = calls
    .filter(({ action }) => action === 'nativeCreate')
    .map(({ args }) => JSON.parse(args.value))
    .find(({ id }) => id === 'reviewer');
  assert.deepEqual(created.creationForm, before.form);
  assert.equal(created.runtime.label, 'Refreshed CLI');
});

test('blocks duplicate edited handles within the selected team', async () => {
  const { A, VM, INPUTS } = setup();
  await A.nativeDetect({ refresh: false });
  INPUTS.nativeIdentity({
    target: { value: 'cat-0', dataset: { id: 'reviewer', k: 'mentionPatterns' } },
  });
  const vm = VM.nativeSetup();
  assert.equal(vm.createDisabled, true);
  assert.deepEqual(
    Array.from(vm.items)
      .filter((row) => row.aliasConflict)
      .map((row) => row.id),
    ['architect', 'reviewer'],
  );
});

test('allows another client or manual model input when a required model is missing', async () => {
  const { A, VM, scenario } = setup();
  scenario.noModel = true;
  await A.nativeDetect({ refresh: false });
  const row = VM.nativeSetup().items[0];
  assert.equal(row.selectable, false);
  assert.equal(row.runtimeDisabled, false);
  assert.equal(row.modelDisabled, false);
  assert.equal(VM.nativeSetup().createDisabled, true);
});

test('a failed redetection retains saved roles and the exact pending request', async () => {
  const { A, VM, scenario, calls, S } = setup();
  S.nativeSetupFrom = 'members';
  await A.nativeDetect({ refresh: false });
  scenario.rejectSecond = true;
  await A.nativeCreate();
  assert.equal(VM.nativeSetup().items[0].existingId, 'saved-architect');
  scenario.detectEmpty = true;
  await A.nativeDetect({ refresh: true });
  const vm = VM.nativeSetup();
  assert.deepEqual(
    Array.from(vm.items, (role) => role.id),
    ['architect', 'reviewer'],
  );
  assert.equal(vm.items[0].existingId, 'saved-architect');
  assert.equal(vm.createDisabled, false);
  scenario.rejectSecond = false;
  await A.nativeCreate();
  const requests = calls.filter((call) => call.action === 'nativeCreate').map((call) => call.args);
  assert.deepEqual(requests[1], requests[2]);
});

test('closing the popup keeps the creation receipt available until the request settles', async () => {
  const { A, S, scenario, beforePaint } = setup();
  await A.nativeDetect({ refresh: false });
  scenario.rejectSecond = true;
  const creation = A.nativeCreate();
  const pending = S.nativeSetup;
  S.popOn.nativeSetup = false;
  beforePaint();
  assert.equal(S.popOn.nativeSetup, true);
  assert.equal(S.nativeSetup, pending);
  await creation;
  S.popOn.nativeSetup = false;
  beforePaint();
  assert.equal(S.nativeSetup, null);
});

test('an unchecked role can fill its required model before joining the selection', async () => {
  const { A, VM, CHANGES, scenario } = setup();
  scenario.requireInitialModel = true;
  await A.nativeDetect({ refresh: false });
  const read = () => VM.nativeSetup().items[0];
  assert.equal(read().selected, false);
  assert.equal(read().modelDisabled, false);
  assert.equal(read().selectionDisabled, true);
  await CHANGES.nativePreference({ target: { value: 'other', dataset: { id: 'architect', k: 'model' } } });
  assert.equal(read().form.defaultModel, 'other');
  assert.equal(read().selected, false);
  assert.equal(read().selectionDisabled, false);
  await A.nativeSelect({ id: 'architect' });
  assert.equal(read().selected, true);
  assert.equal(VM.nativeSetup().createDisabled, false);
});

test('waits for startup and automatically detects the ready team without showing zero clients', async () => {
  const { A, VM, calls, scenario, timers, advanceRetry } = setup();
  scenario.starting = true;
  await A.nativeDetect({ refresh: false });
  assert.equal(VM.nativeSetup().noClients, false);
  assert.equal(VM.nativeSetup().showDetectionSummary, false);
  assert.equal(timers.size, 1);
  scenario.starting = false;
  assert.equal(await advanceRetry(), 500);
  assert.equal(VM.nativeSetup().readyCount, 1);
  assert.equal(VM.nativeSetup().items.length, 3);
  assert.equal(calls.filter(({ action, args }) => action === 'nativeDetect' && args.refresh === 'false').length, 2);
  assert.equal(timers.size, 0);
});

test('bounds startup retries and cancels them when leaving the popup', async () => {
  const pending = setup();
  pending.scenario.starting = true;
  await pending.A.nativeDetect({ refresh: false });
  const delays = [];
  for (let i = 0; i < 3; i++) delays.push(await pending.advanceRetry());
  assert.deepEqual(delays, [500, 1500, 4500]);
  assert.equal(pending.timers.size, 0);
  assert.equal(pending.VM.nativeSetup().readiness.state, 'starting');

  const closed = setup();
  closed.scenario.starting = true;
  await closed.A.nativeDetect({ refresh: false });
  closed.S.nativeSetupFrom = 'members';
  closed.A.nativeSetupSkip();
  assert.equal(closed.timers.size, 0);
});

test('bounds partial-failure retries when no candidate is ready', async () => {
  const { A, VM, scenario, timers, advanceRetry } = setup();
  scenario.partialEmpty = true;
  await A.nativeDetect({ refresh: false });
  assert.equal(VM.nativeSetup().showDetectionSummary, true);
  assert.equal(VM.nativeSetup().partialFailureCount, 1);
  const delays = [];
  for (let i = 0; i < 3; i++) delays.push(await advanceRetry());
  assert.deepEqual(delays, [500, 1500, 4500]);
  assert.equal(timers.size, 0);
});

test('an auto retry keeps already answered candidates instead of truncating them', async () => {
  const { A, VM, scenario, timers, advanceRetry } = setup();
  await A.nativeDetect({ refresh: false });
  assert.equal(VM.nativeSetup().items.length, 3);
  scenario.starting = true;
  await A.nativeDetect({ refresh: false, retry: true });
  assert.equal(VM.nativeSetup().items.length, 3);
  assert.equal(VM.nativeSetup().noClients, false);
  scenario.starting = false;
  await advanceRetry();
  assert.equal(VM.nativeSetup().items.length, 3);
  assert.equal(timers.size, 0);
});
