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

it('does not offer version-only adapters as default team roles', () => {
  const candidates = [
    {
      id: 'plugin:official.agent-kimi/kimi',
      clientId: 'kimi' as const,
      installed: true,
      label: 'Kimi CLI',
      models: [],
    },
    { id: 'plugin:official.agent-a2a/a2a', clientId: 'a2a' as const, installed: true, label: 'A2A', models: [] },
  ];
  const empty = buildQuickStartTeam(candidates, templates, [], [], 'journey');
  expect(empty.detectedRuntimes.map(({ selectable }) => selectable)).toEqual([false, false]);
  expect(empty.roleSlots.every(({ selected, runtime }) => !selected && !runtime)).toBe(true);

  const configured = { ...client, configurationMode: 'custom' as const };
  const mixed = buildQuickStartTeam([...candidates, configured], templates, [], [], 'journey');
  expect(mixed.singleClientReuseMode).toBe(true);
  expect(mixed.roleSlots.every(({ runtime }) => runtime?.id === configured.id)).toBe(true);
});

it('requires positive evidence without overriding an explicit login failure', () => {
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

it('keeps configurable roles unchecked when the declared adapter or chosen account needs a model', () => {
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
  const explicitModel = buildQuickStartTeam([{ ...client, requiresExplicitModel: true }], templates, [], [], 'journey');
  expect(explicitModel.roleSlots.every(({ selected }) => !selected)).toBe(true);
  const managed = buildQuickStartTeam([installed], templates, [], [apiKey], 'journey');
  expect(managed.detectedRuntimes[0]).toMatchObject({ nativeReady: false, selectable: true });
  expect(
    managed.roleSlots.every(
      ({ selected, form, runtime }) => !selected && !form.defaultModel && runtime?.id === installed.id,
    ),
  ).toBe(true);

  const oauth = {
    ...apiKey,
    id: 'existing-login',
    authType: 'oauth' as const,
    kind: 'oauth' as const,
    mode: 'subscription' as const,
  };
  const existing = buildQuickStartTeam([installed], templates, [], [oauth], 'journey');
  expect(existing.roleSlots[0]).toMatchObject({ selected: true, runtime: { nativeReady: false, selectable: true } });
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
