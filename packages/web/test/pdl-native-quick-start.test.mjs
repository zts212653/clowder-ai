import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { parse } from 'yaml';

const source = await readFile(new URL('../public/pdl-app/members.js', import.meta.url), 'utf8');

function setup(sessionStorage) {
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
    rejectArchitect: false,
    followOnly: false,
    defaultModelStatus: undefined,
    defaultServiceTier: undefined,
    defaultServiceTierLabel: undefined,
    fallbackRuntime: false,
    existingCats: 0,
    extraRuntimes: [],
  };
  A.qsEnter = async (data) => {
    calls.push({ action: 'qsEnter', args: data });
    return true;
  };
  const runtime = { id: 'one', label: 'One CLI', selectable: true, installed: true };
  const remote = { id: 'remote', label: 'Remote A2A', selectable: true, installed: true };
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
    sessionStorage,
    A,
    VM,
    setTimeout(callback, ms) {
      assert.ok(ms >= 1500 && ms <= 2000, 'startup retry stays within the bounded 1.5s–2s backoff');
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
    chatRead: () => ({ cats: Array.from({ length: scenario.existingCats }, (_, i) => ({ id: 'cat-' + i })) }),
    pdlClone: (value) => JSON.parse(JSON.stringify(value)),
    render() {},
    chatDataRender() {
      scenario.onPaint?.(VM.nativeSetup());
    },
    async chatAction(action) {
      calls.push({ action });
    },
    settleHold: (promise) => promise,
    tc: (key, ...args) =>
      key === 'nativeSetup.followNativeModel' ||
      key === 'nativeSetup.followNativeEffort' ||
      key === 'nativeSetup.followNativeSpeed'
        ? args[0] + '（跟随本机）'
        : key,
    tcOr: (key) => key,
    go(page) {
      calls.push({ action: 'go', page });
    },
    chatPort: {
      async action(action, args) {
        calls.push({ action, args });
        if (action === 'nativeDetect') {
          if (scenario.detectPending) await scenario.detectPending;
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
          if (scenario.fallbackRuntime)
            return {
              roleSlots: roleSlots.map((slot) => ({ ...slot, runtime: remote })),
              detectedRuntimes: [runtime, remote, blocked, ...scenario.extraRuntimes],
              singleClientReuseMode: false,
            };
          return {
            roleSlots: scenario.requireInitialModel
              ? roleSlots.map((slot) => ({ ...slot, selected: false, form: { ...slot.form, defaultModel: '' } }))
              : roleSlots,
            readiness: { state: 'ready' },
            detectedRuntimes: [runtime, blocked, ...scenario.extraRuntimes],
            singleClientReuseMode: !scenario.extraRuntimes.length,
          };
        }
        if (action === 'nativePrepare') {
          const { id, form } = JSON.parse(args.value);
          if (id === 'architect' && scenario.slowPreparation) await scenario.slowPreparation;
          return form;
        }
        if (action === 'nativeCreate') {
          const { id } = JSON.parse(args.value);
          if (scenario.firstResponse && id === 'architect') await scenario.firstResponse;
          if (scenario.rejectArchitect && id === 'architect') throw new Error('bad request (400)');
          if (scenario.rejectSecond && id === 'reviewer') throw new Error('owner rejected');
          return { id: 'saved-' + id, defaultModel: scenario.savedModel };
        }
        if (action === 'membersRead') return {};
        if (action === 'qsRuntimeModels') {
          if (scenario.modelsPending) await scenario.modelsPending;
          const { slot, runtime, model, carrier } = JSON.parse(args.value);
          const form = {
            ...slot.form,
            ...(slot.runtime?.id !== runtime.id && runtime.form),
            ...(carrier === undefined ? {} : { carrier }),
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
              defaultModel: scenario.defaultModel,
              defaultModelLabel: scenario.defaultModelStatus ? undefined : runtime.label + ' default',
              defaultModelStatus: scenario.defaultModelStatus,
              defaultEffortLabel: scenario.defaultEffortLabel || 'auto',
              defaultServiceTier: scenario.defaultServiceTier,
              defaultServiceTierLabel: scenario.defaultServiceTierLabel,
              serviceTiers: scenario.defaultServiceTier ? ['standard', 'fast'] : undefined,
              speed: scenario.defaultServiceTier
                ? {
                    options: [
                      { value: '', label: '' },
                      { value: 'standard', label: 'standard' },
                      { value: 'fast', label: 'fast' },
                    ],
                  }
                : undefined,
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

test('only exposes actionable initial roles and waits for a client switch before saving', async () => {
  const { A, VM, CHANGES, scenario, calls } = setup();
  scenario.extraRuntimes = [{ id: 'two', label: 'Two', selectable: true, form: { clientId: 'two' } }];
  const pending = Promise.withResolvers();
  scenario.modelsPending = pending.promise;
  const first = A.nativeDetect({ refresh: false });
  await new Promise(setImmediate);
  assert.equal(VM.nativeSetup().items.length, 0);
  pending.resolve();
  await first;
  await A.nativeSelect({ id: 'reviewer' });
  const change = Promise.withResolvers();
  scenario.modelsPending = change.promise;
  const switching = CHANGES.nativePreference({ target: { value: 'two', dataset: { id: 'architect', k: 'runtime' } } });
  const busy = VM.nativeSetup();
  assert.equal(busy.items[0].runtimeDisabled, true);
  assert.equal(busy.items[0].runtime.id, 'two');
  assert.equal(busy.items[0].modelInput, '');
  assert.equal(busy.items[0].modelValue, '');
  assert.equal(busy.items[0].modelPlaceholder, 'nativeSetup.loadingModels');
  assert.equal(busy.items[0].capabilities, undefined);
  assert.equal(busy.items[1].capabilities.defaultModelLabel, 'One CLI default');
  assert.equal(busy.items[1].runtimeDisabled, false);
  assert.equal(busy.createDisabled, true);
  await A.nativeCreate();
  assert.equal(
    calls.some(({ action }) => action === 'nativeCreate'),
    false,
  );
  change.resolve();
  await switching;
  assert.equal(VM.nativeSetup().items[0].capabilities.defaultModelLabel, 'Two default');
  await A.nativeCreate();
  const created = calls.filter(({ action }) => action === 'nativeCreate').map(({ args }) => JSON.parse(args.value));
  assert.deepEqual(
    created.map(({ id }) => id),
    ['architect', 'creative'],
  );
  assert.equal(created[0].form.clientId, 'two');
});

test('publishes confirmed client counts while cold model catalogs are pending without enabling role actions', async () => {
  const { A, VM, scenario, calls, advanceRetry } = setup();
  scenario.starting = true;
  await A.nativeDetect({ refresh: false });
  assert.equal(VM.nativeSetup().showDetectionSummary, false);
  scenario.starting = false;
  const catalog = Promise.withResolvers();
  scenario.modelsPending = catalog.promise;
  const frames = [];
  scenario.onPaint = (vm) => frames.push(vm);
  const retry = advanceRetry();
  await new Promise(setImmediate);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].showDetectionSummary, true);
  assert.equal(frames[0].initialScan, false);
  assert.equal(frames[0].readyCount, 1);
  assert.equal(frames[0].totalCount, 2);
  assert.equal(frames[0].items.length, 0);
  assert.equal(frames[0].anyBusy, true);
  assert.equal(frames[0].createDisabled, true);
  await A.nativeCreate();
  assert.equal(
    calls.some(({ action }) => action === 'nativeCreate'),
    false,
  );
  catalog.resolve();
  await retry;
  assert.equal(VM.nativeSetup().readyCount, 1);
  assert.equal(VM.nativeSetup().items.length, 3);
  assert.equal(VM.nativeSetup().createDisabled, false);
});

test('a manual refresh keeps the previous summary and rows until the next snapshot is ready', async () => {
  const { A, VM, scenario } = setup();
  await A.nativeDetect({ refresh: false });
  const before = VM.nativeSetup();
  const pending = Promise.withResolvers();
  scenario.modelsPending = pending.promise;
  const scanning = A.nativeDetect({ refresh: true });
  const busy = VM.nativeSetup();
  assert.equal(busy.showDetectionSummary, true);
  assert.equal(busy.totalCount, before.totalCount);
  assert.equal(busy.readyCount, before.readyCount);
  assert.equal(busy.items.length, before.items.length);
  assert.equal(busy.items[0].runtimeDisabled, true);
  pending.resolve();
  await scanning;
});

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
  assert.equal(view.items[0].modelOptions[0].label, 'One CLI default（跟随本机）');
  assert.equal(view.items[0].modelDisabled, false);
  assert.equal(view.createDisabled, false);
});

test('labels a tool-selected default separately from an unavailable catalog', async () => {
  for (const status of ['unreported', 'unavailable']) {
    const { A, VM, scenario } = setup();
    scenario.defaultModelStatus = status;
    await A.nativeDetect({ refresh: false });
    const row = VM.nativeSetup().items[0];
    assert.equal(row.modelPlaceholder, 'composerPop.memberModel.' + status);
    assert.equal(row.modelOptions[0].v, '');
    assert.equal(row.modelDisabled, false);
  }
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
  assert.deepEqual(created.form, before.form);
  assert.equal(created.runtime.label, 'Refreshed CLI');
});

test('redetection keeps a chosen local client instead of washing it into the host fallback', async () => {
  const { A, VM, CHANGES, scenario } = setup();
  await A.nativeDetect({ refresh: false });
  scenario.fallbackRuntime = true;
  await A.nativeDetect({ refresh: true });
  const rows = VM.nativeSetup().items;
  assert.ok(rows.length >= 3);
  for (const row of rows) {
    assert.equal(row.runtime.id, 'one');
    assert.equal(row.runtime.label, 'One CLI');
    assert.equal(row.capabilities.defaultModelLabel, 'One CLI default');
  }
  // The dropdown value and the subtitle hint must describe the same runtime.
  const row = rows.find(({ id }) => id === 'architect');
  assert.equal(
    row.runtimeOptions.some(({ v }) => v === 'one'),
    true,
  );
  assert.equal(row.runtime.id, 'one');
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

test('the first team can reload during submission without losing inherited model captions or storing credentials', async () => {
  const store = new Map();
  const { A, S, scenario } = setup({ setItem: (k, v) => store.set(k, v), getItem: (k) => store.get(k) });
  await A.nativeDetect({ refresh: false });
  const [local, managed, custom] = S.nativeSetup.rows;
  for (const row of [local, managed, custom]) {
    Object.assign(row.slot.form, {
      catId: row.slot.id,
      configurationSource: 'native_tool',
      defaultModel: '',
      acpAgentProvider: 'plugin:sample/tool',
    });
    row.capabilities = {
      defaultModel: 'neon-high',
      defaultModelLabel: 'Neon',
      defaultEffortLabel: 'high',
      accountOptions: ['private'],
    };
  }
  managed.slot.form.accountRef = 'private';
  custom.slot.form.env = { SCOPE: 'private' };
  const first = Promise.withResolvers();
  scenario.firstResponse = first.promise;
  const creating = A.nativeCreate();
  await new Promise(setImmediate);
  const snapshot = JSON.parse(store.get('clowder:team-models') || 'null');
  first.resolve();
  await creating;
  assert.deepEqual(snapshot?.models, [
    {
      catId: 'architect',
      ref: 'plugin:sample/tool',
      carrier: 'cli',
      defaultModel: 'neon-high',
      defaultModelLabel: 'Neon',
      defaultEffortLabel: 'high',
    },
  ]);
});

test('only a matching native model without its own effort inherits the reported effort during reload', async () => {
  const store = new Map();
  const { A, S, calls } = setup({ setItem: (k, v) => store.set(k, v), getItem: (k) => store.get(k) });
  await A.nativeDetect({ refresh: false });
  const [matching, other, explicit] = S.nativeSetup.rows;
  for (const row of [matching, other, explicit]) {
    Object.assign(row.slot.form, { catId: row.slot.id, configurationSource: 'native_tool' });
    row.capabilities = { defaultModel: 'model', defaultModelLabel: 'Reported model', defaultEffortLabel: 'xhigh' };
  }
  other.slot.form.defaultModel = 'another-model';
  explicit.slot.form.cliEffort = 'medium';
  await A.nativeCreate();
  const snapshot = JSON.parse(store.get('clowder:team-models') || 'null');
  assert.deepEqual(
    snapshot?.models.map(({ catId, defaultEffortLabel }) => [catId, defaultEffortLabel]),
    [['architect', 'xhigh']],
  );
  const submitted = calls.filter(({ action }) => action === 'nativeCreate').map(({ args }) => JSON.parse(args.value));
  assert.deepEqual(
    submitted.map(({ form }) => [form.defaultModel, form.cliEffort]),
    [
      ['model', ''],
      ['another-model', ''],
      ['model', 'medium'],
    ],
  );
});

test('the showcase shows the saved provider and model instead of exposing an ACP tuple', async () => {
  const { A, scenario, calls } = setup();
  scenario.savedModel = '["deepseek-official","deepseek-flash"]';
  await A.nativeDetect({ refresh: false });
  await A.nativeCreate();
  assert.equal(calls.find(({ action }) => action === 'qsEnter').args.cats[0].model, 'deepseek-official/deepseek-flash');
});

test('DSH prepares the reported follow-local route and preserves explicit model choices', async () => {
  const { A, S, VM, calls } = setup();
  await A.nativeDetect({ refresh: false });
  const ref = 'plugin:official.agent-dsh/dsh';
  const reported = '["gateway","provider/flash"]';
  const explicit = '["another","provider/flash"]';
  const [inherited, chosen, unknown] = S.nativeSetup.rows;
  for (const row of [inherited, chosen, unknown]) {
    row.slot.runtime = { id: ref, selectable: true, dshDesktop: true };
    Object.assign(row.slot.form, {
      acpAgentProvider: ref,
      configurationSource: 'native_tool',
      carrier: 'acp',
      defaultModel: row === chosen ? explicit : '',
    });
    row.capabilities = {
      defaultModel: row === unknown ? undefined : reported,
      defaultModelLabel: row === unknown ? undefined : 'Flash',
      defaultModelStatus: row === unknown ? 'unreported' : 'reported',
      modelOptions: [reported, explicit].map((value) => ({ value, label: 'Flash' })),
    };
  }
  const first = VM.nativeSetup().items[0];
  assert.match(first.modelInput, /gateway\/provider\/flash（跟随本机）/);
  assert.equal(first.modelValue, '');
  await A.nativeCreate();
  for (const action of ['nativePrepare', 'nativeCreate']) {
    const models = calls
      .filter((call) => call.action === action)
      .map(({ args }) => JSON.parse(args.value).form.defaultModel);
    assert.deepEqual(models, [reported, explicit, '']);
  }
  assert.equal(inherited.slot.form.defaultModel, '');
});

test('a slow DSH preparation finishes before the first create receipt can be interrupted by reload', async () => {
  const { A, VM, scenario, calls } = setup();
  await A.nativeDetect({ refresh: false });
  const slow = Promise.withResolvers();
  scenario.slowPreparation = slow.promise;
  const creating = A.nativeCreate();
  await new Promise(setImmediate);
  assert.equal(calls.filter(({ action }) => action === 'nativePrepare').length, 3);
  assert.equal(calls.filter(({ action }) => action === 'nativeCreate').length, 0);
  assert.equal(VM.nativeSetup().creating, true);
  A.nativeSetupSkip();
  assert.equal(VM.nativeSetup().creating, true);
  slow.resolve();
  await creating;
  assert.equal(calls.filter(({ action }) => action === 'nativeCreate').length, 3);
  assert.equal(calls.filter(({ action }) => action === 'qsEnter').length, 1);
});

test('a failed preparation leaves other members saved and only prepares and creates the failed row on retry', async () => {
  const { A, VM, scenario, calls } = setup();
  await A.nativeDetect({ refresh: false });
  const slow = Promise.withResolvers();
  scenario.slowPreparation = slow.promise;
  const creating = A.nativeCreate();
  slow.reject(new Error('DSH setup failed'));
  await creating;
  const ids = (action) => calls.filter((call) => call.action === action).map((call) => JSON.parse(call.args.value).id);
  assert.deepEqual(ids('nativeCreate'), ['reviewer', 'creative']);
  assert.equal(VM.nativeSetup().submitError, 'DSH setup failed');
  assert.equal(VM.nativeSetup().createDisabled, false);
  scenario.slowPreparation = null;
  await A.nativeCreate();
  assert.deepEqual(ids('nativePrepare'), ['architect', 'reviewer', 'creative', 'architect']);
  assert.deepEqual(ids('nativeCreate'), ['reviewer', 'creative', 'architect']);
});

test('a delayed first response does not block the other selected member writes', async () => {
  const { A, VM, scenario, calls } = setup();
  await A.nativeDetect({ refresh: false });
  const first = Promise.withResolvers();
  scenario.firstResponse = first.promise;
  const creating = A.nativeCreate();
  await new Promise(setImmediate);
  assert.equal(calls.filter(({ action }) => action === 'nativeCreate').length, 3);
  assert.equal(VM.nativeSetup().items[0].creating, true);
  assert.equal(VM.nativeSetup().items[1].existingId, 'saved-reviewer');
  assert.equal(
    calls.some(({ action }) => action === 'qsEnter'),
    false,
  );
  first.resolve();
  await creating;
  assert.equal(calls.filter(({ action }) => action === 'qsEnter').length, 1);
});

test('a failed POST unlocks the row so the owner can change the client/carrier/model and retry', async () => {
  const { A, VM, CHANGES, calls, scenario } = setup();
  await A.nativeDetect({ refresh: false });
  const read = () => VM.nativeSetup().items.find(({ id }) => id === 'architect');
  scenario.rejectArchitect = true;
  await A.nativeCreate();
  const failed = read();
  assert.equal(failed.existingId, undefined);
  assert.equal(failed.creating, false);
  for (const flag of ['selectionDisabled', 'runtimeDisabled', 'modelDisabled', 'carrierDisabled']) {
    assert.equal(failed[flag], false, flag + ' must unlock after a failed POST');
  }

  // Cancelling, re-selecting and changing the carrier/model all stay available on the failed row.
  await A.nativeSelect({ id: 'architect' });
  assert.equal(read().selected, false);
  await A.nativeSelect({ id: 'architect' });
  await CHANGES.nativePreference({ target: { value: 'acp', dataset: { id: 'architect', k: 'carrier' } } });
  await CHANGES.nativePreference({ target: { value: 'other', dataset: { id: 'architect', k: 'model' } } });
  assert.equal(read().form.carrier, 'acp');
  assert.equal(read().form.defaultModel, 'other');

  scenario.rejectArchitect = false;
  await A.nativeCreate();
  const retried = calls
    .filter(({ action }) => action === 'nativeCreate')
    .map(({ args }) => JSON.parse(args.value))
    .findLast(({ id }) => id === 'architect');
  assert.equal(retried.form.carrier, 'acp');
  assert.equal(retried.form.defaultModel, 'other');
  assert.equal(retried.creationForm, undefined);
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
    ['architect', 'reviewer', 'creative'],
  );
  assert.equal(vm.items[0].existingId, 'saved-architect');
  assert.equal(vm.createDisabled, false);
  scenario.rejectSecond = false;
  await A.nativeCreate();
  const requests = calls.filter((call) => call.action === 'nativeCreate').map((call) => call.args);
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[1], requests[3]);
});

test('closing the first-run popup during detection stays dismissed and allows an explicit reopen', async () => {
  const { A, S, VM, calls, scenario, beforePaint, timers } = setup();
  const pending = Promise.withResolvers();
  scenario.detectPending = pending.promise;
  scenario.starting = true;
  S.nativeSetupFrom = 'guide';
  const detecting = A.nativeDetect({ refresh: false });
  assert.equal(VM.nativeSetup().initialScan, true);
  S.popOn.nativeSetup = false;
  beforePaint();
  assert.equal(S.popOn.nativeSetup, false);
  assert.equal(S.nativeSetup, null);
  pending.resolve();
  await detecting;
  beforePaint();
  assert.equal(timers.size, 0);
  assert.equal(S.popOn.nativeSetup, false);
  assert.equal(VM.nativeSetup(), null);
  assert.equal(calls.filter(({ action }) => action === 'guideEntryDismiss').length, 1);
  scenario.starting = false;
  S.route = 'members';
  S.popOn.nativeSetup = true;
  beforePaint();
  await new Promise(setImmediate);
  assert.equal(S.nativeSetupFrom, 'members');
  assert.equal(VM.nativeSetup().createDisabled, false);
  assert.equal(calls.filter(({ action }) => action === 'nativeDetect').length, 2);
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
  assert.equal(await advanceRetry(), 1500);
  assert.equal(VM.nativeSetup().readyCount, 1);
  assert.equal(VM.nativeSetup().items.length, 3);
  assert.equal(calls.filter(({ action, args }) => action === 'nativeDetect' && args.refresh === 'false').length, 2);
  assert.equal(timers.size, 0);
});

test('the default theme lets users skip during detection but not during creation', async () => {
  const theme = parse(await readFile(new URL('../public/pdl/themes/default/theme.yaml', import.meta.url), 'utf8'));
  const module = theme.pdl.modules.find(({ id }) => id === 'member-setup');
  const dialog = module.views['members.setup.window'].blocks[0];
  const skip = dialog.footer.find(({ act }) => act === 'nativeSetupSkip');
  assert.equal(skip.disabled, '$.creating');
  const { A, S, VM, scenario } = setup();
  const pending = Promise.withResolvers();
  scenario.detectPending = pending.promise;
  const detecting = A.nativeDetect({ refresh: false });
  assert.equal(VM.nativeSetup().detecting, true);
  assert.equal(VM.nativeSetup().creating, false);
  A.nativeSetupSkip();
  pending.resolve();
  await detecting;
  assert.equal(S.nativeSetup, null);
  assert.equal(S.popOn.nativeSetup, false);
});

test('bounds startup retries and cancels them when leaving the popup', async () => {
  const pending = setup();
  pending.scenario.starting = true;
  await pending.A.nativeDetect({ refresh: false });
  const delays = [];
  for (let i = 0; i < 6; i++) delays.push(await pending.advanceRetry());
  assert.deepEqual(delays, [1500, 1625, 1750, 1875, 2000, 2000]);
  assert.equal(pending.timers.size, 0);
  // The bounded retry budget settles instead of looping forever.
  assert.ok(pending.VM.nativeSetup().readiness.state === 'starting');

  const closed = setup();
  closed.scenario.starting = true;
  await closed.A.nativeDetect({ refresh: false });
  closed.S.nativeSetupFrom = 'members';
  closed.A.nativeSetupSkip();
  assert.equal(closed.timers.size, 0);
});

test('shows the resolved default model and effort in the control value itself', async () => {
  const { A, VM } = setup();
  await A.nativeDetect({ refresh: false });
  const row = VM.nativeSetup().items[0];
  assert.equal(row.modelOptions[0].v, '');
  assert.equal(row.modelOptions[0].label, 'One CLI default（跟随本机）');
  assert.equal(row.effortOptions[0].label, 'auto（跟随本机）');
});

test('identifies the active model variant and route while keeping the follow-local value empty', async () => {
  const { A, VM, S, scenario } = setup();
  scenario.defaultModel = 'family-high';
  scenario.defaultEffortLabel = 'high';
  await A.nativeDetect({ refresh: false });
  S.nativeSetup.rows[0].slot.form.defaultModel = '';
  const read = () => VM.nativeSetup().items[0];
  assert.equal(read().modelInput, 'One CLI default (High)（跟随本机）');
  assert.equal(read().modelValue, '');
  scenario.defaultModel = '["gateway","provider/model"]';
  await A.nativeDetect({ refresh: true });
  assert.match(read().modelInput, /gateway\/provider\/model/);
  assert.equal(read().modelInput.includes('['), false);
  assert.equal(read().modelValue, '');
});

test('the speed default option names the catalog tier instead of a vague follow-local label', async () => {
  const { A, VM, scenario } = setup();
  scenario.defaultServiceTier = 'fast';
  scenario.defaultServiceTierLabel = '极速';
  await A.nativeDetect({ refresh: false });
  const row = VM.nativeSetup().items[0];
  assert.equal(row.speedOptions[0].v, '');
  assert.equal(row.speedOptions[0].label, '极速（跟随本机）');
  assert.ok(row.speedOptions.some(({ v, label }) => v === 'fast' && label === 'nativeSetup.fast'));
});

test('detecting and creating are separate states with separate copy', async () => {
  const { A, VM, S, calls } = setup();
  await A.nativeDetect({ refresh: false });
  const creation = A.nativeCreate();
  const during = VM.nativeSetup();
  assert.equal(during.creating, true);
  assert.equal(during.detecting, false);
  assert.equal(during.detectLabel, 'nativeSetup.detect');
  assert.equal(during.createLabel, 'nativeSetup.creating');
  assert.equal(during.showDetectionSummary, true);
  assert.equal(during.items.find(({ id }) => id === 'architect').creating, true);
  await creation;
  assert.equal(S.nativeSetup, null);
  assert.equal(calls.filter(({ action, args }) => action === 'qsEnter' && args.firstRun === true).length, 1);
});

test('reuses the short model cache on re-detect and re-reads after an explicit refresh', async () => {
  const { A, calls } = setup();
  await A.nativeDetect({ refresh: false });
  const reads = () => calls.filter(({ action }) => action === 'qsRuntimeModels').length;
  const initial = reads();
  assert.ok(initial > 0);
  await A.nativeDetect({ refresh: false });
  assert.equal(reads(), initial);
  await A.nativeDetect({ refresh: true });
  assert.ok(reads() > initial);
});

test('a first-run team reached through Settings → Members still enters the welcome chat', async () => {
  const { A, S, calls, scenario } = setup();
  S.nativeSetupFrom = 'members';
  scenario.existingCats = 0;
  await A.nativeDetect({ refresh: false });
  await A.nativeCreate();
  const welcome = calls.find(({ action }) => action === 'qsEnter');
  assert.ok(welcome);
  assert.equal(welcome.args.firstRun, true);
  assert.equal(welcome.args.cats.length, 3);
});

test('a reload after team writes can enter welcome from the committed roster without resubmitting', async () => {
  const { A, calls, scenario } = setup();
  scenario.existingCats = 2;
  await A.nativeWelcome();
  assert.equal(calls.filter(({ action }) => action === 'nativeCreate').length, 0);
  const welcome = calls.find(({ action }) => action === 'qsEnter');
  assert.deepEqual(
    Array.from(welcome.args.cats, ({ id }) => id),
    ['cat-0', 'cat-1'],
  );
});

test('adding cats to an existing roster stays on the members page', async () => {
  const { A, S, calls, scenario } = setup();
  S.nativeSetupFrom = 'members';
  scenario.existingCats = 2;
  await A.nativeDetect({ refresh: false });
  await A.nativeCreate();
  assert.equal(
    calls.some(({ action }) => action === 'qsEnter'),
    false,
  );
  assert.ok(calls.some(({ action }) => action === 'membersRead'));
});

test('readiness actions route to accounts/plugin or keep an inline guide open', async () => {
  const inline = setup();
  await inline.A.nativeDetect({ refresh: false });
  inline.A.nativeReadinessAction({ target: 'inline', id: 'one' });
  assert.equal(inline.S.nativeSetup === null, false);
  assert.equal(
    inline.calls.some(({ action }) => action === 'go'),
    false,
  );
  inline.A.nativeReadinessAction({ target: 'inline' });
  assert.equal(inline.calls.find(({ action }) => action === 'go').page, 'ext');

  const accounts = setup();
  await accounts.A.nativeDetect({ refresh: false });
  accounts.A.nativeReadinessAction({ target: 'accounts' });
  assert.equal(accounts.S.nativeSetup, null);
  assert.equal(accounts.calls.find(({ action }) => action === 'go').page, 'accounts');
  assert.equal(accounts.S.nativeSetupResume.route, 'chat');

  const plugin = setup();
  await plugin.A.nativeDetect({ refresh: false });
  plugin.A.nativeReadinessAction({ target: 'plugin', pluginId: 'official.sample/agent' });
  assert.equal(plugin.calls.find(({ action }) => action === 'go').page, 'extItem-official.sample/agent');
});

test('a login-required client with a command gets inline guidance instead of a dead-end button', async () => {
  const { A, VM } = setup();
  await A.nativeDetect({ refresh: false });
  const blocked = VM.nativeSetup().detectedRuntimes.find(({ id }) => id === 'no-auth');
  assert.equal(blocked.setupTarget, 'inline');
  assert.equal(blocked.setupLabel, '');
});

test('a client with an unready default carrier shows its setup hint and offers alternatives', async () => {
  const { A, VM, scenario } = setup();
  scenario.extraRuntimes = [
    {
      id: 'mixed-carriers',
      label: 'Example',
      selectable: true,
      installed: true,
      defaultCarrier: 'sdk',
      supportsNativeTool: { sdk: false, cli: true },
      setupHint: 'Select an account or use the local CLI.',
    },
  ];
  await A.nativeDetect({ refresh: false });
  const view = VM.nativeSetup();
  const runtime = view.detectedRuntimes.find(({ id }) => id === 'mixed-carriers');
  assert.equal(runtime.state, 'needsConfig');
  assert.equal(runtime.selectable, true);
  assert.equal(runtime.setupHint, 'Select an account or use the local CLI.');
  assert.equal(view.readyCount, 1);
});

test('bounds partial-failure retries when no candidate is ready', async () => {
  const { A, VM, scenario, timers, advanceRetry } = setup();
  scenario.partialEmpty = true;
  await A.nativeDetect({ refresh: false });
  assert.equal(VM.nativeSetup().showDetectionSummary, true);
  assert.equal(VM.nativeSetup().partialFailureCount, 1);
  const delays = [];
  for (let i = 0; i < 6; i++) delays.push(await advanceRetry());
  assert.deepEqual(delays, [1500, 1625, 1750, 1875, 2000, 2000]);
  assert.equal(timers.size, 0);
});

test('an auto retry keeps already answered candidates instead of truncating them', async () => {
  const { A, VM, scenario, timers, advanceRetry } = setup();
  await A.nativeDetect({ refresh: false });
  assert.equal(VM.nativeSetup().items.length, 3);
  scenario.starting = true;
  await A.nativeDetect({ refresh: false, startupRetry: true });
  assert.equal(VM.nativeSetup().items.length, 3);
  assert.equal(VM.nativeSetup().noClients, false);
  scenario.starting = false;
  await advanceRetry();
  assert.equal(VM.nativeSetup().items.length, 3);
  assert.equal(timers.size, 0);
});
