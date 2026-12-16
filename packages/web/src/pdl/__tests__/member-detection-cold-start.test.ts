// @vitest-environment node

import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { expect, it, type Mock, vi } from 'vitest';

type Catalog = {
  defaultModel: string;
  defaultModelLabel: string;
  defaultModelStatus?: 'reported' | 'unreported' | 'unavailable';
  modelOptions?: { value: string; label: string }[];
};

function build(id: string) {
  const runtime = { id, label: id, selectable: true };
  return {
    runtime,
    slot: {
      id,
      roleLabel: id,
      selected: true,
      selectable: true,
      runtime,
      form: { displayName: id, mentionPatterns: `@${id}`, defaultModel: '', carrier: 'cli' },
    },
  };
}

// The shape of one detection answer as the VM sees it. partialFailures is
// optional because a complete scan never carries them.
type Detection = {
  readiness: { state: string; action?: string };
  detectedRuntimes: ReturnType<typeof build>['runtime'][];
  roleSlots: ReturnType<typeof build>['slot'][];
  partialFailures?: string[];
};

type BuilderAction = Mock<(name: string, args: { value: string }) => Promise<unknown>> & {
  detection: Detection;
  models: Mock<() => Catalog>;
};

type SetupRow = {
  capabilities?: Catalog;
  slot: { id: string; form: { defaultModel?: string } };
  modelInput?: unknown;
};

function openBuilder() {
  const roles = ['a', 'b', 'c'].map(build);
  const partial: Detection = {
    readiness: { state: 'starting', action: 'retry' },
    detectedRuntimes: roles.map(({ runtime }) => runtime),
    roleSlots: roles.map(({ slot }) => slot),
    // member-actions.ts maps partial failures to ids before the VM sees them.
    partialFailures: ['slow'],
  };
  const action = vi.fn(async (name: string, args: { value: string }) => {
    if (name === 'guideEntryDismiss') return true;
    if (name === 'nativeDetect') return action.detection;
    if (name !== 'qsRuntimeModels') throw Error(name);
    const { slot } = JSON.parse(args.value);
    return { slot, capabilities: action.models() };
  }) as BuilderAction;
  action.detection = partial;
  action.models = vi.fn((): Catalog => ({ defaultModel: 'current', defaultModelLabel: 'current' }));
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
    PLATFORM: { uuid: () => 'cold-start' },
    document: { addEventListener() {} },
    on() {},
    formDraft() {},
    beforeRender() {},
    settleHold: <T>(p: T) => p,
    render: paint,
    chatDataRender: paint,
    tc: (key: string, value?: string) => value || key,
    // One saved cat makes this a cold re-open, not a first-run team.
    chatRead: () => ({ cats: [{ id: 'saved-cat' }] }),
    chatPort: { action },
    chatAction: action,
    api: { on() {} },
    memberFields: {},
    setTimeout: vi.fn(() => 1),
    clearTimeout: vi.fn(),
  });
  runInContext(`${readFileSync('public/pdl-app/members.js', 'utf8')}\nbindMembers();`, ctx);
  return { A: ctx.A, S: ctx.S, view: ctx.VM.nativeSetup, action, timer: ctx.setTimeout };
}

it('never presents a partial cold scan as the final team', async () => {
  const { A, S, view, action } = openBuilder();
  await A.nativeDetect({ refresh: false });

  // The host is still starting: answered clients are useful progress but not a final team.
  expect(view()).toMatchObject({
    readiness: { state: 'starting' },
    items: [],
    totalCount: 3,
    createDisabled: true,
  });
  expect(S.nativeSetup.rows).toHaveLength(0);
  expect(action.models).not.toHaveBeenCalled();

  // A later complete scan produces the rows once, including the clients it added.
  action.detection = {
    readiness: { state: 'ready' },
    detectedRuntimes: action.detection.detectedRuntimes.concat(
      ['d', 'e', 'f'].map((id) => ({ id, label: id, selectable: true })),
    ),
    roleSlots: action.detection.roleSlots,
  };
  await A.nativeDetect({ refresh: true });
  expect(view()).toMatchObject({ items: [{}, {}, {}], totalCount: 6, createDisabled: false });
});

it('an automatic first-run popup never dismisses the guide, while an explicit skip does', async () => {
  const { A, S, action } = openBuilder();
  // Automatic detection opens the popup with an "auto" origin; closing it must not write the
  // first-run guide receipt (the 0-member empty state used to be dismissed 20s after startup).
  S.nativeSetup = { rows: [] };
  S.nativeSetupFrom = 'auto';
  A.nativeSetupSkip();
  expect(action.mock.calls.some(([name]) => name === 'guideEntryDismiss')).toBe(false);
  expect(S.guideDismissedThisSession).toBeUndefined();

  // A skip the user actually chose from the guide is a dismissal and suppresses re-arming here.
  S.nativeSetup = { rows: [] };
  S.nativeSetupFrom = 'guide';
  A.nativeSetupSkip();
  expect(action.mock.calls.some(([name]) => name === 'guideEntryDismiss')).toBe(true);
  expect(S.guideDismissedThisSession).toBe(true);
});

it('locks a previous ready team while a later scan is still starting', async () => {
  const { A, view, action } = openBuilder();
  action.detection = {
    readiness: { state: 'ready' },
    detectedRuntimes: ['a', 'b', 'c'].map((id) => ({ id, label: id, selectable: true })),
    roleSlots: ['a', 'b', 'c'].map((id) => build(id).slot),
  };
  await A.nativeDetect({ refresh: false });
  expect(view().items).toHaveLength(3);
  action.detection = {
    readiness: { state: 'starting', action: 'retry' },
    detectedRuntimes: [{ id: 'a', label: 'a', selectable: true }],
    roleSlots: [build('a').slot],
  };
  await A.nativeDetect({ refresh: true });
  expect(view()).toMatchObject({
    readiness: { state: 'starting' },
    createDisabled: true,
    items: [{ selectable: false, runtimeDisabled: true }, { selectable: false }, { selectable: false }],
  });
});

it('rechecks a starting host that already has usable answers and partial failures', async () => {
  const { A, S, view, action, timer } = openBuilder();
  action.detection = { ...action.detection, partialFailures: ['slow'] };
  await A.nativeDetect({ refresh: false });

  // Creation is locked by the starting state, so the bounded recheck must follow that same lock.
  expect(view()).toMatchObject({ readiness: { state: 'starting' }, createDisabled: true, retrying: true });
  expect(timer).toHaveBeenCalledTimes(1);
  await A.nativeCreate();
  expect(action.mock.calls.map(([name]) => name)).toEqual(['nativeDetect']);

  // The bounded retry settles on the host's final team instead of staying locked.
  action.detection = { ...action.detection, readiness: { state: 'ready' } };
  await timer.mock.calls.at(-1)![0]();
  expect(S.nativeSetup.rows).toHaveLength(3);
  expect(view()).toMatchObject({ createDisabled: false, retrying: false });
  expect(timer).toHaveBeenCalledTimes(1);
});

it('does not poll a ready team that only has partial failures', async () => {
  const { A, view, action, timer } = openBuilder();
  action.detection = { ...action.detection, readiness: { state: 'ready' }, partialFailures: ['slow'] };
  await A.nativeDetect({ refresh: false });

  expect(view()).toMatchObject({
    createDisabled: false,
    retrying: false,
    partialFailureCount: 1,
    items: [{}, {}, {}],
  });
  expect(timer).not.toHaveBeenCalled();
});

it('renders a persisted default sentinel as the concrete local model', async () => {
  const { A, S, view, action } = openBuilder();
  action.detection = { ...action.detection, readiness: { state: 'ready' } };
  action.models = vi.fn(() => ({
    defaultModel: 'default',
    defaultModelLabel: 'kitcoding-claude/claude-fable-5-2[1m]',
  })) as typeof action.models;
  await A.nativeDetect({ refresh: false });
  const row = S.nativeSetup.rows.find((candidate: SetupRow) => candidate.capabilities);
  row.slot.form.defaultModel = 'default';
  row.modelInput = undefined;
  const item = view().items.find((candidate: { id: string }) => candidate.id === row.slot.id);
  expect(item.modelDefaultLabel).toContain('kitcoding-claude');
  expect(item.modelValue).not.toBe('default');
  expect(JSON.stringify({ value: item.modelValue, input: item.modelInput, options: item.modelOptions })).not.toContain(
    '"default"',
  );
});

it('uses a probed model list instead of claiming the model was not reported', async () => {
  const { A, view, action } = openBuilder();
  action.detection = { ...action.detection, readiness: { state: 'ready' } };
  action.models = vi.fn(() => ({
    defaultModel: '',
    defaultModelLabel: '',
    defaultModelStatus: 'unreported' as const,
    modelOptions: [
      { value: 'openrouter/claude-fable', label: 'openrouter/claude-fable' },
      { value: 'openrouter/gpt-5', label: 'openrouter/gpt-5' },
    ],
  })) as typeof action.models;
  await A.nativeDetect({ refresh: false });
  const item = view().items[0];
  expect(item.modelDefaultLabel).toBe('openrouter/claude-fable');
  expect(item.modelOptions.map((option: { v: string }) => option.v)).toContain('openrouter/gpt-5');
  expect(JSON.stringify(item)).not.toContain('暂未报告');
});
