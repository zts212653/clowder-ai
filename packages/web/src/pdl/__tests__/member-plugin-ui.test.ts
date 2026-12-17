import { describe, expect, it } from 'vitest';
import { createMembersHarness } from './member-plugin-ui-harness';

describe('Phase 3B members.js plugin UI filtering and auto-binding', () => {
  it('keeps the old binding for display without offering it when only CLI is detected', async () => {
    const { VM, S } = await createMembersHarness({
      clients: [{ id: 'openai', label: 'Local', carriers: [['cli', 'CLI']], accounts: [] }],
      runtimes: [],
      implicitBindings: [],
    });
    S.param = 'codex-legacy';
    const { form } = VM.member() as {
      form: { d: { via: string }; via: { value: string; name: string; why: string }[] };
    };
    expect(form.d.via).toBe('app_server');
    expect(form.via.filter((option) => !option.why).map((option) => option.value)).toEqual(['cli']);
    expect(form.via.map((option) => option.name)).not.toContain('app_server');
  });

  it('shows a retired client and its saved carrier only while editing that member', async () => {
    const { VM, S } = await createMembersHarness({
      clients: [
        { id: 'fixture', label: 'New CLI', carriers: [['cli', 'CLI']], accounts: [] },
        { id: 'kimi', label: 'Saved client', historicalOnly: true, carriers: [], accounts: [] },
      ],
      runtimes: [],
      implicitBindings: [],
    });
    expect(VM.member()).toMatchObject({
      form: { clients: [{ value: 'fixture' }, { value: 'kimi' }], via: [{ value: 'cli' }] },
    });
    S.route = 'memberNew';
    S.param = '';
    expect(VM.memberNew()).toMatchObject({
      form: { clients: [{ value: 'fixture' }] },
    });
  });

  it('hides pluginClientNone, hasPluginRuntimes, and fromPlugin when 1 first-party plugin matches on Windows', async () => {
    const { VM, S } = await createMembersHarness();
    const vm = VM.member() as { form: Record<string, unknown> };
    const form = vm.form;
    expect(form.pluginRuntimes).toEqual([{ id: 'plugin:official.agent-kimi/kimi', label: 'Kimi Code' }]);
    expect(form.hasPluginRuntimes).toBe(false);
    expect(form.fromPlugin).toBe('');

    // Auto-binds legacy member without saved agentProvider on open
    S.param = 'codex-legacy';
    const legacyVm = VM.member() as { form: { runtimeChoice: string; hasPluginRuntimes: boolean; fromPlugin: string } };
    expect(legacyVm.form.runtimeChoice).toBe('plugin:official.agent-codex/codex-app-server');
    expect(legacyVm.form.hasPluginRuntimes).toBe(false);
    expect(legacyVm.form.fromPlugin).toBe('');
  });

  it('auto-binds canonical official plugin when opening memberNew or switching clientId/carrier', async () => {
    const { VM, CHANGES, S } = await createMembersHarness();
    S.route = 'memberNew';
    S.param = '';
    const fresh = VM.memberNew() as { form: { runtimeChoice: string; hasPluginRuntimes: boolean; fromPlugin: string } };
    expect(fresh.form.runtimeChoice).toBe('plugin:official.agent-claude-code/claude-code');
    expect(fresh.form.hasPluginRuntimes).toBe(false);
    expect(fresh.form.fromPlugin).toBe('');

    // Switch carrier cli -> sdk
    CHANGES.md({ type: 'change', target: { dataset: { k: 'carrier' }, value: 'sdk' } });
    const sdkVm = VM.memberNew() as { form: { runtimeChoice: string; hasPluginRuntimes: boolean } };
    expect(sdkVm.form.runtimeChoice).toBe('plugin:official.agent-claude-code/claude-sdk');
    expect(sdkVm.form.hasPluginRuntimes).toBe(false);
    expect(sdkVm.form).toMatchObject({ d: { executionApproval: 'auto' } });

    // Switch clientId anthropic -> openai (first carrier = app_server)
    CHANGES.md({ type: 'change', target: { dataset: { k: 'clientId' }, value: 'openai' } });
    const openaiVm = VM.memberNew() as { form: { runtimeChoice: string; fromPlugin: string } };
    expect(openaiVm.form.runtimeChoice).toBe('plugin:official.agent-codex/codex-app-server');
    expect(openaiVm.form.fromPlugin).toBe('');
    CHANGES.md({ type: 'change', target: { dataset: { k: 'carrier' }, value: 'cli' } });
    expect(VM.memberNew()).toMatchObject({ form: { runtimeChoice: 'plugin:official.agent-codex/codex' } });
    CHANGES.md({ type: 'change', target: { dataset: { k: 'clientId' }, value: 'opencode' } });
    expect(VM.memberNew()).toMatchObject({ form: { runtimeChoice: 'plugin:official.agent-opencode/opencode' } });
  });

  it.each([
    'ask_user',
    'auto',
    undefined,
  ] as const)('requires native approval when clearing a managed Claude SDK account with saved %s', async (previousApproval) => {
    const { VM, CHANGES, testCats } = await createMembersHarness();
    const cat = testCats[0];
    Object.assign(cat, { clientId: 'anthropic', carrier: 'sdk' });
    Object.assign(cat.form, {
      clientId: 'anthropic',
      carrier: 'sdk',
      acpAgentProvider: 'plugin:official.agent-claude-code/claude-sdk',
      configurationSource: 'managed_account',
      accountRef: 'managed-claude',
      executionApproval: previousApproval,
    });
    const change = (k: string, value: string) => CHANGES.md({ type: 'change', target: { dataset: { k }, value } });
    expect(VM.member()).toMatchObject({ form: { d: { executionApproval: previousApproval ?? '' } } });
    change('executionApproval', 'auto');
    expect(VM.member()).toMatchObject({ form: { d: { executionApproval: 'auto' } } });
    change('accountRef', '');
    expect(VM.member()).toMatchObject({
      form: {
        configurationSource: 'native_tool',
        active: { executionApproval: true },
        d: { executionApproval: '' },
        approval: { options: [{ v: '' }, { v: 'auto' }] },
      },
    });
    change('executionApproval', 'auto');
    expect(VM.member()).toMatchObject({
      form: { active: { executionApproval: true }, d: { executionApproval: 'auto' } },
    });
    change('accountRef', 'managed-claude');
    change('accountRef', '');
    expect(VM.member()).toMatchObject({ form: { active: { executionApproval: true }, d: { executionApproval: '' } } });
  });

  it('lists compatible choices without opening the selector for the implicit official plugin', async () => {
    const { VM, S, meta } = await createMembersHarness();
    (meta.runtimes as unknown[]).push({
      id: 'plugin:custom.kimi/alt',
      label: 'Custom Kimi',
      clientId: 'kimi',
      memberCarriers: ['cli'],
      installed: true,
      models: [],
    });
    S.route = 'member';
    S.param = 'kimi-cat';
    const vm = VM.member() as { form: { pluginRuntimes: { id: string }[]; hasPluginRuntimes: boolean } };
    expect(vm.form.hasPluginRuntimes).toBe(false);
    expect(vm.form.pluginRuntimes.map((item) => item.id)).toEqual([
      'plugin:official.agent-kimi/kimi',
      'plugin:custom.kimi/alt',
    ]);
  });

  it('keeps the plugin-owned AGY launcher when editing a quick-start member without a personal profile', async () => {
    const { VM, CHANGES, testCats } = await createMembersHarness();
    const cat = testCats[0];
    Object.assign(cat, { clientId: 'google', carrier: 'acp' });
    Object.assign(cat.form, {
      clientId: 'google',
      carrier: 'acp',
      acpAgentProvider: 'plugin:official.agent-agy/agy',
      acpCommand: 'plugin-agent',
      acpStartupArgs: '',
      defaultModel: '',
    });
    CHANGES.md({ type: 'change', target: { dataset: { k: 'nickname' }, value: 'Notes' } });
    expect(VM.member()).toMatchObject({
      form: { active: { agyProfile: false }, d: { acpCmd: 'plugin-agent', acpArgs: '', model: '' } },
    });
  });

  it('keeps native AGY on plugin-owned ACP until a personal account is selected', async () => {
    const { VM, CHANGES, S } = await createMembersHarness();
    S.route = 'memberNew';
    S.param = '';
    const change = (k: string, value: string) => CHANGES.md({ type: 'change', target: { dataset: { k }, value } });
    const form = () =>
      (
        VM.memberNew() as {
          form: { runtimeChoice: string; hasPluginRuntimes: boolean; d: { acpCmd: string; acpArgs: string } };
        }
      ).form;
    change('clientId', 'google');
    expect(form().runtimeChoice).toBe('plugin:official.agent-agy/agy');
    change('carrier', 'acp');
    expect(form().runtimeChoice).toBe('plugin:official.agent-agy/agy');
    expect(form().hasPluginRuntimes).toBe(false);
    expect(form()).toMatchObject({ active: { agyProfile: false }, d: { acpCmd: 'plugin-agent', acpArgs: '' } });
    change('accountRef', 'personal');
    expect(form()).toMatchObject({ active: { agyProfile: true }, configurationSource: 'managed_account' });
    expect(form().d).toMatchObject({ acpCmd: 'agy', acpArgs: 'acp' });
    change('accountRef', '');
    expect(form()).toMatchObject({ active: { agyProfile: false }, d: { acpCmd: 'plugin-agent', acpArgs: '' } });
    change('accountRef', 'personal');
    change('acpCommand', 'G:/configured/agy.exe');
    change('carrier', 'cli');
    change('carrier', 'acp');
    expect(form().d).toMatchObject({ acpCmd: 'G:/configured/agy.exe', acpArgs: 'acp' });
  });

  it('does not replace a saved explicit AGY profile when its account is changed', async () => {
    const { VM, CHANGES, testCats } = await createMembersHarness();
    const cat = testCats[0];
    Object.assign(cat, { clientId: 'google', carrier: 'acp' });
    Object.assign(cat.form, {
      clientId: 'google',
      carrier: 'acp',
      acpAgentProvider: 'plugin:official.agent-agy/agy',
      acpCommand: 'agy',
      acpStartupArgs: 'acp',
      agyAcpEnabled: true,
      agyProfileId: 'existing',
      agyTrustedWorkspaces: 'G:/explicit',
      accountRef: 'personal',
      configurationSource: 'managed_account',
    });
    CHANGES.md({ type: 'change', target: { dataset: { k: 'accountRef' }, value: '' } });
    expect(VM.member()).toMatchObject({
      form: {
        active: { agyProfile: true },
        d: { acpCmd: 'agy', acpArgs: 'acp', agyProfile: 'existing', agyDirs: 'G:/explicit' },
      },
    });
  });

  it('keeps a V1 duplicate out of the Windows choices and selects the DSH plugin from the client field', async () => {
    const { VM, CHANGES, meta } = await createMembersHarness();
    (meta.runtimes as unknown[]).unshift({
      id: 'dsh-desktop',
      label: 'Unbound DSH Desktop',
      dshDesktop: true,
      installed: true,
      form: { clientId: 'acp', carrier: 'acp', acpCommand: 'unbound-dsh' },
    });
    (meta.runtimes as unknown[]).push({
      id: 'plugin:legacy.kimi/echo',
      label: 'Legacy Kimi',
      clientId: 'kimi',
      memberCarriers: ['cli'],
      pluginProtocolVersion: 1,
      installed: true,
    });
    const form = () =>
      (VM.member() as { form: { runtimeChoice: string; clientChoice: string; hasPluginRuntimes: boolean } }).form;
    expect(form().hasPluginRuntimes).toBe(false);
    CHANGES.memberRuntime({ target: { value: 'plugin:legacy.kimi/echo' } });
    expect(form().runtimeChoice).toBe('plugin:official.agent-kimi/kimi');
    CHANGES.md({ type: 'change', target: { dataset: { k: 'client' }, value: 'dsh' } });
    expect(form()).toMatchObject({
      runtimeChoice: 'plugin:official.agent-dsh/dsh',
      clientChoice: 'dsh',
      hasPluginRuntimes: false,
    });
  });

  it('requires explicit selection when only a compatible extension is available', async () => {
    const ref = 'plugin:dev.claude/cli';
    const { VM, CHANGES, S } = await createMembersHarness({
      runtimes: [
        {
          id: ref,
          label: 'Developer Claude',
          clientId: 'anthropic',
          memberCarriers: ['cli'],
          pluginProtocolVersion: 2,
          installed: true,
        },
      ],
    });
    S.route = 'memberNew';
    S.param = '';
    expect(VM.memberNew()).toMatchObject({ form: { runtimeChoice: '', hasPluginRuntimes: true } });
    CHANGES.memberRuntime({ target: { value: ref } });
    expect(VM.memberNew()).toMatchObject({ form: { runtimeChoice: ref, hasPluginRuntimes: true } });
    CHANGES.memberRuntime({ target: { value: '' } });
    expect(VM.memberNew()).toMatchObject({ form: { runtimeChoice: ref } });
  });

  it('hides the unique binding on POSIX and rejects unrelated plugin selections', async () => {
    const { VM, CHANGES } = await createMembersHarness({ windowsPluginOnlyRouting: false });
    const form = () =>
      (VM.member() as { form: { runtimeChoice: string; pluginRuntimes: { id: string }[]; hasPluginRuntimes: boolean } })
        .form;
    expect(form().pluginRuntimes).toEqual([{ id: 'plugin:official.agent-kimi/kimi', label: 'Kimi Code' }]);
    expect(form().hasPluginRuntimes).toBe(false);
    CHANGES.memberRuntime({ target: { value: 'plugin:third.party/echo' } });
    expect(form().runtimeChoice).toBe('plugin:official.agent-kimi/kimi');
  });

  it('restores ACP fields when switching away from a first-party ACP role and back', async () => {
    const { VM, CHANGES } = await createMembersHarness();
    const change = (k: string, value: string) => CHANGES.md({ type: 'change', target: { dataset: { k }, value } });
    const form = () =>
      (VM.member() as { form: { runtimeChoice: string; d: { acpCmd: string; acpArgs: string } } }).form;
    change('carrier', 'acp');
    change('acpCommand', 'kimi');
    change('acpStartupArgs', 'acp --configured');
    change('clientId', 'acp');
    expect(form().d.acpCmd).toBe('');
    change('acpCommand', 'third-party-agent');
    change('clientId', 'kimi');
    change('carrier', 'acp');
    expect(form().runtimeChoice).toBe('plugin:official.agent-kimi/kimi');
    expect(form().d).toMatchObject({ acpCmd: 'kimi', acpArgs: 'acp --configured' });
  });
});
