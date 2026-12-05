import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { initialState } from '@/components/hub-cat-editor.model';

function officialRuntime(
  id: string,
  clientId: string,
  label: string,
  memberCarriers: string[],
  pluginProtocolVersion: 1 | 2 = 1,
) {
  const ref = `plugin:${id}`;
  return {
    id: ref,
    label,
    clientId,
    memberCarriers,
    pluginProtocolVersion,
    ...(memberCarriers.length === 1 ? { memberCarrier: memberCarriers[0] } : {}),
    ...(memberCarriers.includes('acp')
      ? { acp: { agentProvider: ref, command: 'plugin-agent', startupArgs: [] } }
      : {}),
    isFirstParty: true,
    installed: true,
    models: [],
    form: { clientId, carrier: memberCarriers.at(-1), acpAgentProvider: ref },
  };
}

async function createMembersHarness(metaOverrides: Record<string, unknown> = {}) {
  const VM: Record<string, (...args: unknown[]) => unknown> = {};
  const A: Record<string, (...args: unknown[]) => unknown> = {};
  const CHANGES: Record<string, (e: unknown) => void> = {};
  const INPUTS: Record<string, (e: unknown) => void> = {};
  const SET_AFTER: Record<string, (...args: unknown[]) => void> = {};
  const PAGES: Record<string, () => unknown> = {};
  const ENT: Record<string, unknown> = {};
  const S = { route: 'member', param: 'kimi-cat' };
  const testCats = [
    {
      id: 'kimi-cat',
      name: 'Kimi Cat',
      clientId: 'kimi',
      carrier: 'cli',
      configurationRevision: 'rev-1',
      mentionPatterns: ['@kimi-cat'],
      form: {
        ...initialState(),
        clientId: 'kimi',
        carrier: 'cli',
        configurationSource: 'native_tool',
        acpAgentProvider: 'plugin:official.agent-kimi/kimi',
        defaultModel: 'kimi-k2',
      },
    },
    {
      id: 'codex-legacy',
      name: 'Codex Legacy',
      clientId: 'openai',
      carrier: 'app_server',
      configurationRevision: 'rev-2',
      mentionPatterns: ['@codex-legacy'],
      form: {
        ...initialState(),
        clientId: 'openai',
        carrier: 'app_server',
        configurationSource: 'native_tool',
        acpAgentProvider: undefined,
        defaultModel: 'gpt-5.4',
      },
    },
  ];
  const meta = {
    windowsPluginOnlyRouting: true,
    blank: { ...initialState(), clientId: 'anthropic', carrier: 'cli' },
    codex: { sandboxMode: 'workspace-write', approvalPolicy: 'on-request' },
    strategies: [],
    templates: [],
    libraries: [],
    accounts: [],
    dshMembers: [],
    clients: [
      {
        id: 'anthropic',
        label: 'Claude',
        carriers: [
          ['cli', 'CLI'],
          ['sdk', 'SDK'],
        ],
        accounts: [],
      },
      {
        id: 'openai',
        label: 'Codex',
        carriers: [
          ['app_server', 'App Server'],
          ['cli', 'CLI'],
        ],
        accounts: [],
      },
      {
        id: 'google',
        label: 'AGY',
        carriers: [
          ['cli', 'CLI'],
          ['acp', 'ACP'],
        ],
        accounts: [],
      },
      {
        id: 'kimi',
        label: 'Kimi',
        carriers: [
          ['cli', 'CLI'],
          ['acp', 'ACP'],
        ],
        accounts: [],
      },
      { id: 'opencode', label: 'OpenCode', carriers: [['acp', 'ACP']], accounts: [] },
      { id: 'acp', label: 'ACP', carriers: [['acp', 'ACP']], accounts: [] },
    ],
    runtimes: [
      officialRuntime('official.agent-claude-code/claude-code', 'anthropic', 'Claude Code', ['cli']),
      officialRuntime(
        'local.agent-claude-code-sdk-candidate/claude-sdk',
        'anthropic',
        'Claude Code SDK Candidate',
        ['sdk'],
        2,
      ),
      officialRuntime(
        'local.agent-codex-app-server-candidate/codex-app-server',
        'openai',
        'Codex App Server Candidate',
        ['app_server'],
        2,
      ),
      officialRuntime('official.agent-codex/codex', 'openai', 'Codex', ['cli']),
      officialRuntime('official.agent-agy/agy', 'google', 'AGY', ['cli', 'acp']),
      officialRuntime('official.agent-kimi/kimi', 'kimi', 'Kimi Code', ['cli', 'acp']),
      officialRuntime('official.agent-opencode/opencode', 'opencode', 'OpenCode ACP', ['acp']),
      {
        id: 'plugin:official.agent-dsh/dsh',
        pluginProtocolVersion: 1,
        label: 'DSH Desktop',
        dshDesktop: true,
        clientId: 'acp',
        memberCarrier: 'acp',
        memberCarriers: ['acp'],
        isFirstParty: true,
        installed: true,
        models: [],
        acp: { agentProvider: 'plugin:official.agent-dsh/dsh', command: 'dsh', startupArgs: ['--profile', 'acp'] },
        form: {
          clientId: 'acp',
          carrier: 'acp',
          acpAgentProvider: 'plugin:official.agent-dsh/dsh',
          acpCommand: 'dsh',
          acpStartupArgs: '--profile acp',
          acpTransport: 'stdio',
        },
      },
      {
        id: 'plugin:third.party/echo',
        label: 'Echo ACP',
        clientId: 'acp',
        installed: true,
        models: [],
        acp: { agentProvider: 'plugin:third.party/echo', command: 'plugin-agent', startupArgs: [] },
        form: { clientId: 'acp', carrier: 'acp', acpAgentProvider: 'plugin:third.party/echo' },
      },
    ],
    ...metaOverrides,
  };
  const listeners: Record<string, ((...args: unknown[]) => void)[]> = {};
  let settled!: () => void;
  const done = new Promise<void>((resolve) => {
    settled = resolve;
  });
  const ctx = createContext({
    console,
    Map,
    Set,
    WeakMap,
    Object,
    Array,
    JSON,
    VM,
    A,
    CHANGES,
    INPUTS,
    SET_AFTER,
    PAGES,
    ENT,
    FORMS: {},
    S,
    CS: { voice: { avPathOpen: false } },
    placementData: () => ({ hooks: null, connections: {}, hooksError: '' }),
    pluginHostFrameModel: () => null,
    chatRead: () => ({ cats: testCats }),
    chatDataSnapshot: { project: { settings: { follows: {} } } },
    tc: (k: string) => k,
    tcOr: (k: string) => k,
    pdlClone: <T>(v: T): T => JSON.parse(JSON.stringify(v)),
    pdlView: () => null,
    formDraft: () => {},
    beforeRender: () => {},
    settleHold: <T>(p: T) => p,
    render: () => {},
    go: () => {},
    chatPort: { action: async (name: string) => (name === 'membersRead' ? meta : {}) },
    chatAction: async () => true,
    chatDataRender: () => settled(),
    on: () => {},
    catProviderStatus: () => ({ ok: true }),
    projectionNeeded: new Set(),
    memberLoad: () => '',
    isCloud: () => false,
    clientDefaults: () => ({}),
    api: {
      on: (ev: string, fn: (...args: unknown[]) => void) => {
        listeners[ev] ??= [];
        listeners[ev].push(fn);
      },
      get: async () => ({}),
      post: async () => ({}),
    },
    document: { addEventListener() {} },
    memberFields: {
      clientId: 'clientId',
      carrier: 'carrier',
      defaultModel: 'defaultModel',
      accountRef: 'accountRef',
      cliEffort: 'cliEffort',
      acpCommand: 'acpCommand',
      acpStartupArgs: 'acpStartupArgs',
      acpTransport: 'acpTransport',
    },
    memberPreferences: () => ({ modelLabel: 'm', effortLabel: '', effortSource: '', effortUnset: true }),
    memberRuntimeVM: () => null,
    pcfModel: () => null,
    clientSettingsDirty: () => false,
    clientSettingsState: () => ({}),
    canFollowAccount: () => false,
    officialDshAdapter: 'plugin:official.agent-dsh/dsh',
    officialAgyAdapter: 'plugin:official.agent-agy/agy',
    dshClientName: 'DSH Desktop',
    accountId: 'acc',
  });
  runInContext(
    `${readFileSync(path.join(process.cwd(), 'public', 'pdl-app', 'members.js'), 'utf8')}\nbindMembers();`,
    ctx,
  );
  for (const fn of listeners['sources:needed'] ?? []) {
    fn({ added: ['members:new'] });
  }
  await done;
  return { VM, CHANGES, S, meta };
}

describe('Phase 3B members.js plugin UI filtering and auto-binding', () => {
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
    expect(legacyVm.form.runtimeChoice).toBe('plugin:local.agent-codex-app-server-candidate/codex-app-server');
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
    expect(sdkVm.form.runtimeChoice).toBe('plugin:local.agent-claude-code-sdk-candidate/claude-sdk');
    expect(sdkVm.form.hasPluginRuntimes).toBe(false);

    // Switch clientId anthropic -> openai (first carrier = app_server)
    CHANGES.md({ type: 'change', target: { dataset: { k: 'clientId' }, value: 'openai' } });
    const openaiVm = VM.memberNew() as { form: { runtimeChoice: string; fromPlugin: string } };
    expect(openaiVm.form.runtimeChoice).toBe('plugin:local.agent-codex-app-server-candidate/codex-app-server');
    expect(openaiVm.form.fromPlugin).toBe('');
    CHANGES.md({ type: 'change', target: { dataset: { k: 'carrier' }, value: 'cli' } });
    expect(VM.memberNew()).toMatchObject({ form: { runtimeChoice: 'plugin:official.agent-codex/codex' } });
    CHANGES.md({ type: 'change', target: { dataset: { k: 'clientId' }, value: 'opencode' } });
    expect(VM.memberNew()).toMatchObject({ form: { runtimeChoice: 'plugin:official.agent-opencode/opencode' } });
  });

  it('shows dropdown only with multiple compatible plugins, excluding unrelated first-party & 3rd-party ACP plugins', async () => {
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
    expect(vm.form.hasPluginRuntimes).toBe(true);
    expect(vm.form.pluginRuntimes.map((item) => item.id)).toEqual([
      'plugin:official.agent-kimi/kimi',
      'plugin:custom.kimi/alt',
    ]);
  });

  it('binds the official AGY V1 on Windows and supplies the native ACP launch defaults', async () => {
    const { VM, CHANGES } = await createMembersHarness();
    const change = (k: string, value: string) => CHANGES.md({ type: 'change', target: { dataset: { k }, value } });
    const form = () =>
      (
        VM.member() as {
          form: { runtimeChoice: string; hasPluginRuntimes: boolean; d: { acpCmd: string; acpArgs: string } };
        }
      ).form;
    change('clientId', 'google');
    expect(form().runtimeChoice).toBe('plugin:official.agent-agy/agy');
    change('carrier', 'acp');
    expect(form().runtimeChoice).toBe('plugin:official.agent-agy/agy');
    expect(form().hasPluginRuntimes).toBe(false);
    expect(form().d).toMatchObject({ acpCmd: 'agy', acpArgs: 'acp' });
    change('acpCommand', 'G:/configured/agy.exe');
    change('carrier', 'cli');
    change('carrier', 'acp');
    expect(form().d).toMatchObject({ acpCmd: 'G:/configured/agy.exe', acpArgs: 'acp' });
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
