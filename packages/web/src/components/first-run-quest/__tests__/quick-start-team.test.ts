import { expect, it } from 'vitest';
import templateConfig from '../../../../../../cat-template.json';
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

it('recommends an available native carrier when the declared preference is unavailable', () => {
  const runtime = {
    ...client,
    defaultCarrier: 'sdk' as const,
    supportedCarriers: ['sdk', 'cli'] as const,
    supportsNativeTool: { sdk: false, cli: true },
  };
  const plan = buildQuickStartTeam([runtime], templates, [], [], 'journey');
  expect(plan.roleSlots[0]?.form.carrier).toBe('cli');
  expect(plan.roleSlots[0]?.selected).toBe(true);
  expect(plan.detectedRuntimes[0]?.supportedCarriers).toEqual(['sdk', 'cli']);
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
  expect(plan.roleSlots.slice(0, 3).every(({ runtime }) => runtime !== undefined)).toBe(true);
  // No second role borrows a client once three distinct clients exist: the fourth role is optional.
  expect(plan.roleSlots[3]).toMatchObject({ supplemental: true, selected: false, runtime: undefined });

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
  const custom = { ...client, setupTarget: 'accounts' as const, requiresSetup: true };
  const localDefault = {
    ...apiKey,
    id: 'local-default',
    authType: 'oauth' as const,
    mode: 'subscription' as const,
    kind: 'builtin' as const,
    builtin: true,
    hasApiKey: false,
  };
  const localAlias = {
    ...localDefault,
    id: 'alias',
    builtin: false,
    kind: 'oauth' as const,
    nativeLogin: { home: 'local', officialDefault: true },
  };
  const localOnly = buildQuickStartTeam([custom], templates, [], [localDefault, localAlias], 'journey');
  expect(localOnly.detectedRuntimes[0]).toMatchObject({ nativeReady: false, selectable: false, accounts: [] });
  const configured = buildQuickStartTeam([custom], templates, [], [localDefault, apiKey], 'journey');
  expect(configured.detectedRuntimes[0]?.accounts.map(({ id }) => id)).toEqual(['gateway']);
  expect(configured.detectedRuntimes[0]).toMatchObject({ nativeReady: false, selectable: true });
  expect(configured.roleSlots.every(({ selected }) => !selected)).toBe(true);
  const unconfigured = buildQuickStartTeam([custom], templates, [], [{ ...apiKey, hasApiKey: false }], 'journey');
  expect(unconfigured.detectedRuntimes[0]?.selectable).toBe(false);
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

it('binds the six default roles to their template preferences one-to-one and leaves optional roles unselected', () => {
  const runtimes = [
    { id: 'claude-runtime', label: 'Claude Code', clientId: 'anthropic' as const, installed: true, models: [] },
    { id: 'codex-runtime', label: 'Codex', clientId: 'openai' as const, installed: true, models: [] },
    { id: 'antigravity', label: 'Antigravity', clientId: 'antigravity' as const, installed: true, models: [] },
    { id: 'kimi-runtime', label: 'Kimi Code', clientId: 'kimi' as const, installed: true, models: [] },
    { id: 'dsh-runtime', label: 'DSH', clientId: 'acp' as const, installed: true, models: [] },
    { id: 'opencode-runtime', label: 'OpenCode', clientId: 'opencode' as const, installed: true, models: [] },
  ];
  const plan = buildQuickStartTeam(runtimes, templateConfig.roleTemplates, [], [], 'journey');
  const byId = Object.fromEntries(plan.roleSlots.map((slot) => [slot.id, slot]));
  expect(byId.ragdoll.runtime?.id).toBe('claude-runtime');
  expect(byId['maine-coon'].runtime?.id).toBe('codex-runtime');
  expect(byId.siamese.runtime?.id).toBe('antigravity');
  expect(byId['turkish-van'].runtime?.id).toBe('kimi-runtime');
  expect(byId.dsh.runtime?.id).toBe('dsh-runtime');
  expect(byId['golden-chinchilla'].runtime?.id).toBe('opencode-runtime');
  expect(plan.roleSlots.filter(({ selected }) => selected)).toHaveLength(6);
  expect(new Set(plan.roleSlots.filter(({ selected }) => selected).map(({ runtime }) => runtime?.id)).size).toBe(6);
  expect(byId.bengal).toMatchObject({ selected: false, supplemental: true });
  expect(byId['dragon-li']).toMatchObject({ selected: false, supplemental: true });
});

it('only round-robins clients when fewer than three are ready', () => {
  const ready = [
    { id: 'client-a', label: 'A', clientId: 'anthropic' as const, installed: true, models: [] },
    { id: 'client-z', label: 'Z', clientId: 'openai' as const, installed: true, models: [] },
  ];
  const plan = buildQuickStartTeam(ready, templates.slice(0, 3), [], [], 'journey');
  const selected = plan.roleSlots.filter(({ selected }) => selected);
  expect(plan.singleClientReuseMode).toBe(false);
  expect(selected).toHaveLength(3);
  expect(selected.map(({ runtime }) => runtime?.id)).toEqual(['client-a', 'client-z', 'client-a']);

  const distinct = [...ready, { id: 'client-m', label: 'M', clientId: 'google' as const, installed: true, models: [] }];
  const noReuse = buildQuickStartTeam(distinct, templates.slice(0, 4), [], [], 'journey');
  const picked = noReuse.roleSlots.filter(({ selected }) => selected).map(({ runtime }) => runtime?.id);
  expect(noReuse.singleClientReuseMode).toBe(false);
  expect(picked).toEqual(['client-a', 'client-m', 'client-z']);
  expect(new Set(picked).size).toBe(picked.length);
});

it('uses runtime.defaultCarrier before the first carrier in an array', () => {
  const plan = buildQuickStartTeam(
    [
      {
        ...client,
        memberCarriers: ['cli', 'acp'] as const,
        defaultCarrier: 'acp' as const,
      },
    ],
    templates.slice(0, 1),
    [],
    [],
    'journey',
  );
  expect(plan.roleSlots.filter(({ selected }) => selected).every(({ form }) => form.carrier === 'acp')).toBe(true);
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

const teamPolicy = {
  preferredClient: 'CodeAgent',
  uniqueModels: true,
  modelTiers: [{ endsWith: 'CodeAgent' }, { startsWith: 'Alpha-', notEndsWith: 'CodeAgent' }],
  fallbackExcludeContains: ['Legacy'],
};

it('puts the first three default cats on a policy preferred client when multiple harnesses are ready', () => {
  const runtimes = [
    { ...client, id: 'plugin:vendor/other', clientId: 'openai' as const, label: 'Other' },
    { ...client, id: 'plugin:vendor/codeagent', clientId: 'codeagent' as const, label: 'CodeAgent' },
    { ...client, id: 'plugin:vendor/third', clientId: 'anthropic' as const, label: 'Third' },
  ];
  const plan = buildQuickStartTeam(runtimes, templates, [], [], 'journey', teamPolicy);
  const selected = plan.roleSlots.filter((slot) => slot.selected);
  expect(selected).toHaveLength(3);
  expect(selected.map((slot) => slot.runtime?.id)).toEqual([
    'plugin:vendor/codeagent',
    'plugin:vendor/codeagent',
    'plugin:vendor/codeagent',
  ]);
  expect(selected.map((slot) => slot.initialModelIndex)).toEqual([0, 1, 2]);
  expect(selected.map((slot) => slot.teamModelDefault?.index)).toEqual([0, 1, 2]);
  expect(selected.every((slot) => slot.teamModelDefault?.policy === teamPolicy)).toBe(true);
  expect(plan.roleSlots[3]).toMatchObject({ selected: false, supplemental: true });
});

it('uses the only usable Agent harness plugin for all three defaults even without a policy', () => {
  const runtimes = [
    { ...client, id: 'plugin:vendor/codeagent', clientId: 'codeagent' as const, label: 'CodeAgent' },
    {
      ...client,
      id: 'acp:custom',
      clientId: 'acp' as const,
      label: 'Custom ACP',
      acp: { command: 'x', startupArgs: [] },
    },
  ];
  const plan = buildQuickStartTeam(runtimes, templates.slice(0, 3), [], [], 'journey');
  const selected = plan.roleSlots.filter((slot) => slot.selected);
  expect(selected).toHaveLength(3);
  expect(selected.every((slot) => slot.runtime?.id === 'plugin:vendor/codeagent')).toBe(true);
  expect(selected.map((slot) => slot.initialModelIndex)).toEqual([0, 1, 2]);
  expect(selected.every((slot) => slot.teamModelDefault === undefined)).toBe(true);
});

it('falls back to the existing public assignment when the preferred client is unavailable', () => {
  const runtimes = [
    { ...client, id: 'plugin:vendor/one', clientId: 'openai' as const, label: 'One' },
    { ...client, id: 'plugin:vendor/two', clientId: 'anthropic' as const, label: 'Two' },
    { ...client, id: 'plugin:vendor/three', clientId: 'codeagent' as const, label: 'Three' },
  ];
  const baseline = buildQuickStartTeam(runtimes, templates.slice(0, 3), [], [], 'journey');
  const fallback = buildQuickStartTeam(runtimes, templates.slice(0, 3), [], [], 'journey', {
    ...teamPolicy,
    preferredClient: 'not-installed-client',
  });
  const shape = (plan: ReturnType<typeof buildQuickStartTeam>) =>
    plan.roleSlots.map((slot) => [slot.id, slot.runtime?.id, slot.initialModelIndex, slot.selected]);
  expect(shape(fallback)).toEqual(shape(baseline));
  expect(fallback.roleSlots.every((slot) => slot.teamModelDefault === undefined)).toBe(true);
});
