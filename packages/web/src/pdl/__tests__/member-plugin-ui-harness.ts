import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createContext, runInContext } from 'node:vm';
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

export async function createMembersHarness(metaOverrides: Record<string, unknown> = {}) {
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
    implicitBindings: [
      { clientId: 'anthropic', carrier: 'cli', ref: 'plugin:official.agent-claude-code/claude-code' },
      { clientId: 'anthropic', carrier: 'sdk', ref: 'plugin:official.agent-claude-code/claude-sdk' },
      { clientId: 'openai', carrier: 'cli', ref: 'plugin:official.agent-codex/codex' },
      { clientId: 'openai', carrier: 'app_server', ref: 'plugin:official.agent-codex/codex-app-server' },
      { clientId: 'google', carrier: 'cli', ref: 'plugin:official.agent-agy/agy' },
      { clientId: 'google', carrier: 'acp', ref: 'plugin:official.agent-agy/agy' },
      { clientId: 'kimi', carrier: 'cli', ref: 'plugin:official.agent-kimi/kimi' },
      { clientId: 'kimi', carrier: 'acp', ref: 'plugin:official.agent-kimi/kimi' },
      { clientId: 'opencode', carrier: 'acp', ref: 'plugin:official.agent-opencode/opencode' },
    ],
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
      officialRuntime('official.agent-claude-code/claude-sdk', 'anthropic', 'Claude Code SDK', ['sdk'], 2),
      officialRuntime('official.agent-codex/codex-app-server', 'openai', 'Codex App Server', ['app_server'], 2),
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
  return { VM, CHANGES, S, meta, testCats };
}
