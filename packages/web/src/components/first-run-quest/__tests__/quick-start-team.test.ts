import { expect, it } from 'vitest';
import { buildQuickStartTeam } from '../quick-start-team';

const templates = ['Script supervisor', 'Access reviewer', 'Concept designer', 'Recorder'].map((name, index) => ({
  id: 'role-' + index,
  name,
  nickname: 'Role ' + index,
  color: { primary: '', secondary: '' },
  avatar: '',
  roleDescription: 'Scope ' + index,
  personality: 'Style ' + index,
}));
const client = {
  id: 'plugin:sample/runner',
  clientId: 'acp' as const,
  installed: true,
  requiresSetup: false,
  models: [],
  label: 'Sample',
};

it('plans independent role templates for a single ready adapter with empty model and effort', () => {
  const plan = buildQuickStartTeam([client], templates, [], [], 'journey');
  expect(plan.singleClientReuseMode).toBe(true);
  expect(plan.roleSlots.map((slot) => [slot.id, slot.selected, slot.form.roleDescription])).toEqual([
    ['role-0', true, 'Scope 0'],
    ['role-1', true, 'Scope 1'],
    ['role-2', true, 'Scope 2'],
    ['role-3', false, 'Scope 3'],
  ]);
  expect(new Set(plan.roleSlots.map((slot) => slot.form.catId)).size).toBe(4);
  expect(plan.roleSlots.every((slot) => slot.runtime?.id === client.id)).toBe(true);
  expect(plan.roleSlots.every((slot) => !slot.form.defaultModel && !slot.form.cliEffort)).toBe(true);
});

it('never preselects an adapter requiring setup even when it is installed', () => {
  const blocked = { ...client, requiresSetup: true };
  const plan = buildQuickStartTeam([blocked], templates, [], [], 'journey');
  expect(plan.detectedRuntimes[0]?.selectable).toBe(false);
  expect(plan.roleSlots.every((slot) => !slot.selected)).toBe(true);
});

it('treats every installed adapter without an explicit setup/login signal as native-ready', () => {
  // Standard adapters (OpenCode, OpenCode Run JSON, HTTP A2A, ...) report `installed: true` and no
  // `requiresSetup`; they must not need extra positive markers to appear in the first-run team.
  const candidates = [
    {
      id: 'plugin:official.agent-kimi/kimi',
      clientId: 'kimi' as const,
      installed: true,
      label: 'Kimi CLI',
      models: [],
    },
    { id: 'plugin:official.agent-a2a/a2a', clientId: 'a2a' as const, installed: true, label: 'A2A', models: [] },
    {
      id: 'plugin:official.agent-opencode/opencode',
      clientId: 'opencode' as const,
      installed: true,
      label: 'OpenCode',
      models: [],
    },
  ];
  const plan = buildQuickStartTeam(candidates, templates, [], [], 'journey');
  expect(plan.detectedRuntimes.map(({ nativeReady, selectable }) => [nativeReady, selectable])).toEqual([
    [true, true],
    [true, true],
    [true, true],
  ]);
  expect(plan.roleSlots.every(({ runtime }) => runtime !== undefined)).toBe(true);

  const configured = { ...client, configurationMode: 'custom' as const };
  const mixed = buildQuickStartTeam([...candidates, configured], templates, [], [], 'journey');
  expect(mixed.singleClientReuseMode).toBe(false);
  expect(mixed.roleSlots.every(({ runtime }) => runtime !== undefined)).toBe(true);
});

it('keeps an installed carrier that explicitly requires setup distinct from ready or missing carriers', () => {
  const setupRequired = { ...client, requiresSetup: true };
  const plan = buildQuickStartTeam([setupRequired], templates, [], [], 'journey');
  expect(plan.detectedRuntimes[0]).toMatchObject({ installed: true, nativeReady: false, selectable: false });
  expect(plan.roleSlots.every(({ selected }) => !selected)).toBe(true);

  for (const unavailable of [
    { ...client, readiness: { status: 'login_required' as const, checkedAt: 1 } },
    { ...client, readiness: { status: 'not_installed' as const, checkedAt: 1 } },
    { ...client, discoveryStatus: 'not_installed' as const },
    { ...client, discoveryStatus: 'adapter_missing' as const },
  ]) {
    const blocked = buildQuickStartTeam([unavailable], templates, [], [], 'journey');
    expect(blocked.detectedRuntimes[0]?.nativeReady).toBe(false);
  }
});

it('keeps explicit login and unavailable states ahead of installed legacy markers', () => {
  const candidates = [
    { ...client, id: 'setup-confirmed', requiresSetup: false },
    { ...client, id: 'legacy-readiness', readiness: { status: 'configured' as const, checkedAt: 1 } },
    { ...client, id: 'legacy-discovery', discoveryStatus: 'configured' as const },
    {
      ...client,
      id: 'needs-login',
      requiresSetup: false,
      readiness: { status: 'login_required' as const, checkedAt: 1 },
    },
    { ...client, id: 'not-installed', installed: false, configurationMode: 'native' as const },
  ];
  const plan = buildQuickStartTeam(candidates, templates, [], [], 'journey');
  expect(plan.detectedRuntimes.map(({ nativeReady }) => nativeReady)).toEqual([true, true, true, false, false]);
});

it('keeps roles unchecked when the declared adapter explicitly needs a model selection', () => {
  const explicitModel = buildQuickStartTeam([{ ...client, requiresExplicitModel: true }], templates, [], [], 'journey');
  expect(explicitModel.detectedRuntimes[0]).toMatchObject({ nativeReady: true, selectable: true });
  expect(explicitModel.roleSlots.every(({ selected }) => !selected)).toBe(true);
});

it('still preselects an installed native adapter that has managed accounts', () => {
  const apiKey = {
    id: 'gateway',
    name: 'Gateway',
    displayName: 'Existing gateway',
    clientId: 'acp' as const,
    authType: 'api_key' as const,
    kind: 'api_key' as const,
    mode: 'api_key' as const,
    builtin: false,
    hasApiKey: true,
    createdAt: '',
    updatedAt: '',
  };
  const installed = { ...client, requiresSetup: undefined };
  const managed = buildQuickStartTeam([installed], templates, [], [apiKey], 'journey');
  expect(managed.detectedRuntimes[0]).toMatchObject({ nativeReady: true, selectable: true });
  expect(
    managed.roleSlots
      .filter(({ supplemental }) => !supplemental)
      .every(({ selected, runtime }) => selected && runtime?.id === installed.id),
  ).toBe(true);
});

it('keeps role-to-client assignment stable when re-detection changes candidate order', () => {
  const a = { ...client, id: 'plugin:z/one', label: 'One' };
  const b = { ...client, id: 'plugin:a/two', label: 'Two' };
  const c = { ...client, id: 'plugin:m/three', label: 'Three' };
  const first = buildQuickStartTeam([a, b, c], templates, [], [], 'journey');
  const second = buildQuickStartTeam([c, a, b], templates, [], [], 'journey');
  const ids = (plan: ReturnType<typeof buildQuickStartTeam>) => plan.roleSlots.map((slot) => slot.runtime?.id);
  expect(ids(first)).toEqual(ids(second));
  expect(ids(first).slice(0, 3)).toEqual([b.id, c.id, a.id]);
});

it('fills three selected roles when the only template is already represented on the roster', () => {
  const [first] = buildQuickStartTeam([client], templates.slice(0, 1), [], [], 'journey').roleSlots;
  const existing = {
    id: first.form.catId,
    name: first.form.name,
    nickname: first.form.nickname,
    displayName: first.form.displayName,
    mentionPatterns: [first.form.mentionPatterns],
    color: templates[0].color,
  } as Parameters<typeof buildQuickStartTeam>[2][number];
  const plan = buildQuickStartTeam([client], templates.slice(0, 1), [existing], [], 'journey');
  const selected = plan.roleSlots.filter(({ selected }) => selected);
  expect(selected).toHaveLength(3);
  expect(new Set(plan.roleSlots.map(({ form }) => form.catId)).size).toBe(4);
  expect(new Set(plan.roleSlots.map(({ form }) => form.nickname)).size).toBe(4);
  expect(selected.map(({ form }) => form.mentionPatterns)).toEqual(['@Role 0-2', '@Role 0-3', '@Role 0-4']);
});
