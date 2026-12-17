import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

/**
 * Acceptance contract source: artifacts/agent-per-client-cutover-20261127/dsh-member-display-4a419/
 * member-tuning-fields.fixture.json — effort reads 未设置, Fast reads 未报告 with the toggle hidden;
 * a shared Desktop/tool default never becomes a member value; the stored route stays the raw tuple.
 */

const DSH_ID = 'cat-4nrchd4b';
const DSH_COMMAND = 'G:\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd';
const DSH_ARGS = ['--profile', 'acp', '--patch', 'member.patch.yml'];
const DSH_STORED = '["deepseek-official","deepseek-flash"]';

const DSH_MEMBER = {
  id: 'cat-4nrchd4b',
  nickname: '鲸鲸 deepseek-v4.1-flash',
  name: '小鲸鱼 flash',
  clientId: 'acp',
  carrier: 'acp',
  configurationSource: 'native_tool',
  configurationRevision: 'a7427471',
  defaultModel: DSH_STORED,
  cliEffort: '',
  mentionPatterns: ['@鲸鲸'],
  acp: { command: DSH_COMMAND, startupArgs: DSH_ARGS, transport: 'stdio' },
};

const CLAUDE_MEMBER = {
  acp: undefined as { command: string; startupArgs: string[]; transport: string } | undefined,
  id: 'sonnet',
  nickname: 'Claude',
  name: '布偶猫',
  clientId: 'anthropic',
  carrier: 'cli',
  configurationSource: 'native_tool',
  defaultModel: 'opus',
  cliEffort: '',
  mentionPatterns: ['@sonnet'],
};

const PLUGIN_DSH_ID = 'dsh-plugin-acceptance-1129';
/** The official DSH plugin hosts the Desktop adapter; the member keeps the real dsh launch. */
const PLUGIN_DSH_MEMBER = {
  id: PLUGIN_DSH_ID,
  nickname: 'DSH 插件验收',
  name: 'DSH 插件验收',
  clientId: 'acp',
  carrier: 'acp',
  configurationSource: 'native_tool',
  agentProvider: 'plugin:official.agent-dsh/dsh',
  configurationRevision: 'plugin-1',
  defaultModel: DSH_STORED,
  cliEffort: '',
  mentionPatterns: ['@dsh-plugin-acceptance-1129'],
  acp: { command: DSH_COMMAND, startupArgs: DSH_ARGS, transport: 'stdio' },
};

const NATIVE_DSH_RUNTIME = {
  id: 'dsh',
  label: 'DSH',
  clientId: 'acp',
  dshDesktop: true,
  installed: true,
  models: [],
  acp: { command: DSH_COMMAND, startupArgs: ['--profile', 'acp'], transport: 'stdio' },
  form: {
    clientId: 'acp',
    carrier: 'acp',
    acpCommand: DSH_COMMAND,
    // The discovered tool row carries the template launch, never a member's --patch arguments.
    acpStartupArgs: '--profile acp',
    acpTransport: 'stdio',
    defaultModel: '',
    accountRef: '',
  },
};
/** A discovered/undiscovered adapter runtime for the official DSH plugin member. */
function adapterRuntime(discovered: boolean, command = DSH_COMMAND) {
  return {
    ...NATIVE_DSH_RUNTIME,
    id: 'plugin:official.agent-dsh/dsh',
    discoveredId: 'plugin:official.agent-dsh/dsh',
    dshDesktop: discovered,
    acp: {
      ...NATIVE_DSH_RUNTIME.acp,
      ...(discovered
        ? { command }
        : { agentProvider: 'plugin:official.agent-dsh/dsh', command: 'plugin-agent', startupArgs: [] }),
    },
    form: {
      ...NATIVE_DSH_RUNTIME.form,
      acpAgentProvider: 'plugin:official.agent-dsh/dsh',
      ...(discovered ? { acpCommand: command } : { acpCommand: 'plugin-agent', acpStartupArgs: '' }),
    },
  };
}

const CODE_MEMBER = {
  acp: undefined as { command: string; startupArgs: string[]; transport: string } | undefined,
  id: 'codex',
  nickname: '砚砚 GPT-6.2-Sol · xhigh',
  name: '缅因猫',
  clientId: 'openai',
  carrier: 'app_server',
  configurationSource: 'native_tool',
  configurationRevision: 'dc3af8c0',
  defaultModel: 'gpt-6.2-sol',
  cliEffort: 'xhigh',
  mentionPatterns: ['@codex'],
};

/** What the live Desktop reports: a fleet-wide DeepSeek default, not the member's own SWE-2 route. */
const LIVE_DSH_CATALOG = {
  status: 'configured',
  models: [{ value: DSH_STORED, label: 'DeepSeek-V4.1-Flash · deepseek-official' }],
  defaultModel: DSH_STORED,
  defaultModelLabel: 'DeepSeek / DeepSeek-V4.1-Flash',
  defaultModelSource: 'tool_config',
  defaultModelStatus: 'reported',
  defaultEffort: 'high',
  defaultEffortLabel: 'High',
  defaultEffortSource: 'tool_config',
  effortOptions: [
    { value: 'off', label: 'Off' },
    { value: 'low', label: 'Low' },
    { value: 'high', label: 'High' },
    { value: 'max', label: 'Max' },
  ],
};

type BootOptions = {
  /** null models a Desktop whose inspection never resolved, so no catalog ever reaches the page. */
  catalog: unknown | null;
  route?: string;
  param?: string;
  /** A member-recorded Fast tier (`cli.serviceTier`); absent means the member reports none. */
  fast?: string;
  /** A member-recorded effort (`cli.effort`); absent means the member configured none. */
  effort?: string;
  /** Which client the detail page opens for the Fast state cases. */
  client?: 'dsh' | 'codex-oauth' | 'codex-api-key' | 'claude';
  /** Runtime choices the PDL reads; defaults to the discovered native DSH Desktop. */
  runtimes?: unknown[];
  /** Extra member fixtures (e.g. a non-DSH declarative plugin client). */
  cats?: unknown[];
};

function boot({
  catalog,
  route = 'members',
  param = '',
  fast = '',
  effort = '',
  client = 'dsh',
  runtimes,
  cats,
}: BootOptions) {
  const requested: string[] = [];
  const heldKeys = new Set<string>();
  const projectionNeeded = new Set<string>();
  // The host fans one demand out to every listener; each app module registers its own.
  const listeners: ((diff: { added: string[]; removed: string[] }) => void)[] = [];
  const notify = (diff: { added: string[]; removed: string[] }) => {
    for (const fn of listeners) fn(diff);
  };
  let pending: Promise<unknown> = Promise.resolve();
  // Mirrors the host projection: `membersRead` ships each cat with `form: initialState(cat)`, whose ACP
  // command/args come from cat.acp. The list page has no draft, so this form is all it can identify a member by.
  type FixtureMember = {
    id: string;
    nickname: string;
    name: string;
    clientId: string;
    carrier: string;
    configurationSource: string;
    defaultModel: string;
    cliEffort: string;
    mentionPatterns: string[];
    acp?: { command: string; startupArgs: string[]; transport: string };
    agentProvider?: string | null;
    configurationRevision?: string;
    accountRef?: string;
  };
  const memberForm = (cat: FixtureMember) => ({
    ...cat,
    acpCommand: cat.acp?.command ?? '',
    acpStartupArgs: cat.acp ? cat.acp.startupArgs.join(' ') : '',
    acpTransport: cat.acp?.transport ?? 'stdio',
    acpAgentProvider: cat.agentProvider ?? null,
    cliConfigArgs: [],
    codexSpeed: cat.id === DSH_ID || cat.id === 'codex' ? fast : '',
    cliEffort: cat.id === DSH_ID ? effort : '',
  });
  // The detail page is opened for `param`; shape that member's identity to the requested Fast case.
  const opened = (cat: FixtureMember): FixtureMember =>
    cat.id !== param
      ? cat
      : client === 'codex-oauth' || client === 'codex-api-key'
        ? {
            ...cat,
            clientId: 'openai',
            carrier: 'app_server',
            accountRef: client === 'codex-oauth' ? 'codex-oauth' : 'codex-api-key',
            acp: undefined,
          }
        : cat;
  const settings = {
    cats: [
      DSH_MEMBER,
      CODE_MEMBER,
      CLAUDE_MEMBER,
      PLUGIN_DSH_MEMBER,
      ...((cats as FixtureMember[] | undefined) ?? []),
    ].map((cat) => ({
      ...opened(cat),
      form: memberForm(opened(cat)),
    })),
    runtimes: (runtimes as (typeof NATIVE_DSH_RUNTIME)[] | undefined) ?? [NATIVE_DSH_RUNTIME],
    dshMembers: [DSH_MEMBER.id, PLUGIN_DSH_ID],
    accounts: [
      { id: 'codex-oauth', displayName: 'Codex OAuth', authType: 'oauth', builtin: true },
      { id: 'codex-api-key', displayName: 'Codex key', authType: 'api_key', builtin: true },
    ],
    clients: [],
    // The Host ships the plugin client libraries; the plugin-bound member reads them on the detail form.
    libraries: [],
    strategies: [],
    codex: {},
    owner: { name: 'co-creator', mentionPatterns: ['@co-creator'], color: {} },
    teamPreferences: [],
  };
  const context = createContext({
    S: { route, param, memberFilter: 'on' },
    CS: { voice: { avPathOpen: false }, f: {}, draft: {}, ss: {}, popOn: {}, modal: null },
    VM: {},
    A: {},
    PAGES: {},
    INPUTS: {},
    ENT: {},
    CHANGES: {},
    FORMS: {},
    SET_AFTER: {},
    render() {},
    beforeRender() {},
    formDraft() {},
    settleHold(p: Promise<unknown>) {
      pending = p;
    },
    setTimeout,
    clearTimeout,
    chatDataRender: async () => {},
    document: { addEventListener() {}, hidden: false },
    heldNeeded: heldKeys,
    projectionNeeded,
    chatRead: (key: string) =>
      key === 'memberSettings'
        ? settings
        : key === 'cafeHome'
          ? { navHidden: false, showWelcome: false, state: '' }
          : null,
    chatPort: {
      action: async (name: string, args?: { value?: string }) => {
        if (name === 'membersRead') return settings;
        if (name === 'memberRuntimeModels') {
          requested.push(args?.value ?? '');
          return catalog;
        }
        return null;
      },
    },
    api: {
      on(_: string, fn: (diff: { added: string[]; removed: string[] }) => void) {
        listeners.push(fn);
      },
      get: async () => ({}),
      post: async () => ({}),
    },
    go() {},
    toast() {},
    dialog() {},
    val: () => '',
    picked: () => '',
    fileOf: () => null,
    tc: (key: string) => key,
    tcOr: (key: string) => key,
    pdlClone: (value: unknown) => JSON.parse(JSON.stringify(value)),
    pcfModel: (key: string) => key,
    pcfRaw: () => '',
    pdlView: () => ({}),
    projectChatData: () => ({ threads: [] }),
    projectTeam: () => settings,
    projectMemberAvailability: () => 'available',
    placementData: () => ({ hooks: null, hooksError: '', connections: {}, runtimes: settings.runtimes }),
    memberLoad: () => '',
  });
  runInContext(`${readFileSync('public/pdl-app/members.js', 'utf8')}\nbindMembers();`, context);

  // Drive the same source-demand loop the host runs: render, publish what the view asked for, settle, repeat
  // until a pass asks for nothing new. The catalog only reaches a row on the render after it arrives.
  const settle = async () => {
    for (let pass = 0; pass < 4; pass++) {
      const added = renderAndCollect();
      if (!added.length) {
        await pending;
        return;
      }
      notify({ added, removed: [] });
      await pending;
    }
  };
  const renderAndCollect = () => {
    pending = Promise.resolve();
    runInContext(`VM.${route === 'member' || route.startsWith('member-') ? 'member' : 'members'}()`, context);
    const added = [...projectionNeeded].filter((key) => !heldKeys.has(key));
    for (const key of added) heldKeys.add(key);
    return added;
  };
  const view = () => runInContext(`S.route === 'member' ? VM.member() : VM.members()`, context);
  return { context, settle, requested, view };
}

it('list row shows a readable route label when the Desktop catalog never resolved', async () => {
  const { context, settle } = boot({ catalog: null });
  await settle();
  await settle();
  const rows = runInContext('VM.members().rows', context);
  const dsh = rows.find((row: { id: string }) => row.id === DSH_MEMBER.id);
  // The card prints `model`; for a DSH member that must never be the opaque tuple.
  expect(dsh.model).toBe('deepseek-flash · deepseek-official');
  expect(dsh.model).not.toContain('["');
  // The exact stored value stays addressable for save/compare paths.
  expect(dsh.savedModel).toBe(DSH_STORED);
});

it('list row never presents the fleet-wide Desktop default as the member model label', async () => {
  const { context, settle } = boot({ catalog: LIVE_DSH_CATALOG });
  await settle();
  await settle();
  const rows = runInContext('VM.members().rows', context);
  const dsh = rows.find((row: { id: string }) => row.id === DSH_MEMBER.id);
  // The list names the member's own model; the fleet default may only appear as a qualified hint elsewhere.
  expect(dsh.model).toBe('deepseek-flash · deepseek-official');
  expect(dsh.model).not.toContain('DeepSeek-V4.1-Flash');
  expect(dsh.model).not.toContain('["');
  expect(dsh.savedModel).toBe(DSH_STORED);
});

it('the list asks the tool for a catalog once for a DSH member with a saved route', async () => {
  const { settle, requested } = boot({ catalog: LIVE_DSH_CATALOG });
  await settle();
  const asked = requested.map((body) => JSON.parse(body) as { runtimeId: string; dshDesktop?: boolean });
  // The member's own DSH tool is the only valid target; the generic `dsh` template without --patch is not.
  expect(asked.some((body) => body.runtimeId === 'acp:cat-4nrchd4b')).toBe(true);
  expect(asked.every((body) => body.dshDesktop !== true)).toBe(true);
});

it('keeps the DSH model route when the catalog label is malformed', async () => {
  const catalog = { ...LIVE_DSH_CATALOG, models: [{ value: DSH_STORED, label: '{"model":"legacy"}' }] };
  const { context, settle } = boot({ catalog, route: 'member', param: DSH_ID });
  await settle();
  expect(runInContext('VM.member().form.d.model', context)).toBe(DSH_STORED);
  expect(runInContext('VM.member().form.modelDisplay', context)).toBe('memberForm.runtime.savedModel');
});

it('list row reports DSH effort as unreported rather than borrowing the tool default', async () => {
  const { context, settle } = boot({ catalog: LIVE_DSH_CATALOG });
  await settle();
  const rows = runInContext('VM.members().rows', context);
  const dsh = rows.find((row: { id: string }) => row.id === DSH_MEMBER.id);
  // The catalog carries defaultEffort 'high' from the shared Desktop config; the member recorded none.
  expect(dsh.effortLabel).toBeUndefined();
  expect(dsh.effortUnset).toBe(true);
});
it('detail page reports the member effort as unset when no member value exists', async () => {
  const { settle, view } = boot({ catalog: LIVE_DSH_CATALOG, route: 'member', param: DSH_ID });
  await settle();
  const detail = view() as { form: { preferences: { effortLabel?: string; effortSource?: string } } };
  expect(detail.form.preferences.effortLabel).toBeUndefined();
  expect(detail.form.preferences.effortSource).toBeUndefined();
});

it('detail page never shows a Fast toggle for a member whose Fast state is unreported', async () => {
  const { settle, context } = boot({ catalog: LIVE_DSH_CATALOG, route: 'member', param: DSH_ID });
  await settle();
  runInContext(`S.param = ${JSON.stringify(DSH_ID)}; S.route = 'member'`, context);
  await settle();
  const detail = runInContext('VM.member()', context) as {
    form: { speedOn: boolean; end: string; preferences: { fastKnown?: boolean } };
  };
  expect(detail.form.speedOn).toBe(false);
  expect(detail.form.preferences.fastKnown).toBe(false);
});

it('detail page keeps a DSH Fast value read-only instead of offering a toggle that cannot save', async () => {
  const { settle, context } = boot({ catalog: LIVE_DSH_CATALOG, route: 'member', param: DSH_ID, fast: 'standard' });
  await settle();
  runInContext(`S.param = ${JSON.stringify(DSH_ID)}; S.route = 'member'`, context);
  await settle();
  const detail = runInContext('VM.member()', context) as {
    form: {
      speedOn: boolean;
      speedReported: boolean;
      speedReportedLabel: string;
      speedUnreported: boolean;
      preferences: { fastKnown?: boolean };
    };
  };
  // The save path only writes cli.serviceTier for Codex OAuth, so a DSH legacy value renders read-only:
  // it is neither an editable toggle nor "unreported" — both would misstate what the member recorded.
  expect(detail.form.speedOn).toBe(false);
  expect(detail.form.speedReported).toBe(true);
  expect(detail.form.speedReportedLabel).toBe('standard');
  expect(detail.form.speedUnreported).toBe(false);
  expect(detail.form.preferences.fastKnown).toBe(true);
});

it('detail page keeps an explicit member effort when no catalog resolved', async () => {
  const { settle, context } = boot({ catalog: null, route: 'member', param: DSH_ID, effort: 'high' });
  await settle();
  runInContext(`S.param = ${JSON.stringify(DSH_ID)}; S.route = 'member'`, context);
  await settle();
  const detail = runInContext('VM.member()', context) as {
    form: { preferences: { effort?: string; effortLabel?: string; effortSource?: string; effortUnset?: boolean } };
  };
  // A stored cli.effort is evidence on its own; a missing catalog only means no label list, not "unset".
  expect(detail.form.preferences.effortLabel).toBe('high');
  expect(detail.form.preferences.effortSource).toBe('member');
  expect(detail.form.preferences.effortUnset).toBe(false);
});

it('detail model control shows the member label while the save value stays the stored route', async () => {
  const { settle, context } = boot({ catalog: LIVE_DSH_CATALOG, route: 'member', param: DSH_ID });
  await settle();
  runInContext(`S.param = ${JSON.stringify(DSH_ID)}; S.route = 'member'`, context);
  await settle();
  const detail = runInContext('VM.member()', context) as {
    form: { d: { model: string }; modelDisplay: string };
  };
  expect(detail.form.modelDisplay).toBe('DeepSeek-V4.1-Flash · deepseek-official');
  expect(detail.form.modelDisplay).not.toContain('["');
  // the exact value a save writes is untouched
  expect(detail.form.d.model).toBe(DSH_STORED);
});

it('the model picker marks the current item by its stored route, not by the readable label', async () => {
  const { settle, context } = boot({ catalog: LIVE_DSH_CATALOG, route: 'member', param: DSH_ID });
  await settle();
  runInContext(`S.param = ${JSON.stringify(DSH_ID)}; S.route = 'member'`, context);
  await settle();
  const detail = runInContext('VM.member()', context) as { form: { modelDisplay: string; d: { model: string } } };
  // The control shows the readable label, so anything that asks "which candidate is selected" must use this
  // exact value instead — the theme hands it to the input as `curValue`.
  expect(detail.form.modelDisplay).toBe('DeepSeek-V4.1-Flash · deepseek-official');
  expect(detail.form.modelDisplay).not.toBe(detail.form.d.model);
  expect(detail.form.d.model).toBe(DSH_STORED);
});

function bootInputs() {
  const store: Record<string, { value: string; dataset: Record<string, string> }> = {};
  const ctx = createContext({
    A: {},
    S: {},
    INPUTS: {},
    CHANGES: {},
    COMBO: {},
    h: (v: unknown) => String(v ?? ''),
    menuAnchor: () => {},
    render: () => {},
    actFn: () => () => {},
    tc: (k: string) => k,
    pvText: (v: unknown) => String(v ?? ''),
    document: { getElementById: (id: string) => store[id] ?? null, addEventListener: () => {} },
  });
  const src = readFileSync('public/pdl/library/inputs.js', 'utf8');
  try {
    runInContext(src, ctx);
  } catch {
    /* sections requiring the full engine are allowed to fail */
  }
  return { ctx, store };
}

it('the model candidate menu marks the current item by its stored route', () => {
  const { ctx, store } = bootInputs();
  const combo = [
    { v: '["deepseek-official","deepseek-flash"]', label: 'DeepSeek-V4.1-Flash · deepseek-official' },
    { v: '["deepseek-official","deepseek-v4-pro"]', label: 'DeepSeek-V4-Pro · deepseek-official' },
  ];
  runInContext(`COMBO['f-model'] = ${JSON.stringify(combo)};`, ctx);
  store['f-model'] = {
    value: 'DeepSeek-V4.1-Flash · deepseek-official',
    dataset: { cur: '["deepseek-official","deepseek-flash"]' },
  };
  runInContext("A.comboOpen({for:'f-model'})", ctx);
  const items = runInContext('S.menu.items', ctx) as { cur: boolean }[];
  expect(items.map((i) => i.cur)).toEqual([true, false]);
});

/** Fast is exactly one of three states, or nothing at all. Reads the detail page for one client shape. */
async function fastState(options: BootOptions) {
  const { settle, context } = boot({ ...options, route: 'member', param: options.param ?? DSH_ID });
  await settle();
  runInContext(`S.param = ${JSON.stringify(options.param ?? DSH_ID)}; S.route = 'member'`, context);
  await settle();
  const detail = runInContext('VM.member()', context) as {
    form: { speedOn: boolean; speedReported: boolean; speedReportedLabel: string; speedUnreported: boolean };
  };
  return detail.form;
}

it('Codex OAuth keeps the editable Fast control and never pairs it with 未报告', async () => {
  const set = await fastState({ catalog: LIVE_DSH_CATALOG, param: 'codex', client: 'codex-oauth', fast: 'fast' });
  expect(set.speedOn).toBe(true);
  expect(set.speedReported).toBe(false);
  expect(set.speedUnreported).toBe(false);
  // an empty tier on the same binding stays editable only — no 未报告 overlap (review counter-example)
  const empty = await fastState({ catalog: LIVE_DSH_CATALOG, param: 'codex', client: 'codex-oauth' });
  expect(empty.speedOn).toBe(true);
  expect(empty.speedUnreported).toBe(false);
});

it('Codex API key shows a recorded tier read-only and 未报告 when it recorded none', async () => {
  const recorded = await fastState({
    catalog: LIVE_DSH_CATALOG,
    param: 'codex',
    client: 'codex-api-key',
    fast: 'standard',
  });
  expect(recorded.speedOn).toBe(false);
  expect(recorded.speedReported).toBe(true);
  expect(recorded.speedReportedLabel).toBe('standard');
  expect(recorded.speedUnreported).toBe(false);
  const none = await fastState({ catalog: LIVE_DSH_CATALOG, param: 'codex', client: 'codex-api-key' });
  expect(none.speedOn).toBe(false);
  expect(none.speedReported).toBe(false);
  expect(none.speedUnreported).toBe(true);
});

it('a DSH member shows its recorded tier read-only and 未报告 only when it recorded none', async () => {
  const recorded = await fastState({ catalog: LIVE_DSH_CATALOG, fast: 'standard' });
  expect(recorded.speedOn).toBe(false);
  expect(recorded.speedReported).toBe(true);
  expect(recorded.speedReportedLabel).toBe('standard');
  expect(recorded.speedUnreported).toBe(false);
  const none = await fastState({ catalog: LIVE_DSH_CATALOG });
  expect(none.speedOn).toBe(false);
  expect(none.speedReported).toBe(false);
  expect(none.speedUnreported).toBe(true);
});

it('a client without any Fast concept shows no Fast row at all', async () => {
  // Claude / AGY / Kimi / OpenCode never store a tier: showing 未报告 there would invent a setting.
  const claude = await fastState({ catalog: LIVE_DSH_CATALOG, param: 'sonnet', client: 'claude' });
  expect(claude.speedOn).toBe(false);
  expect(claude.speedReported).toBe(false);
  expect(claude.speedUnreported).toBe(false);
});

it('a candidate pick carries its original value in both events after the control is redrawn', () => {
  const route = '["fixture-alternate","alternate-not-default"]';
  const dispatch = vi.fn((event: CustomEvent<{ comboValue: string }>) => {
    if (event.type === 'input') input.value = 'Alternate Model · fixture-alternate';
  });
  const input = {
    value: 'DeepSeek-V4.1-Flash · deepseek-official',
    dataset: { cur: DSH_STORED },
    dispatchEvent: dispatch,
  };
  const context = createContext({
    A: {},
    S: {},
    INPUTS: {},
    CHANGES: {},
    KEY_FNS: [],
    PAINT_SYNC: [],
    render: () => {},
    PDL_COMPONENTS: {},
    ENGINE_PARTS: {},
    LIB_CATALOG: {},
    onRender: () => {},
    treeMatch: () => {},
    CustomEvent,
    document: { getElementById: () => input, addEventListener: () => {} },
  });
  runInContext(readFileSync('public/pdl/library/inputs.js', 'utf8'), context);
  runInContext(`A.comboPick({for:"f-model", v:${JSON.stringify(route)}})`, context);
  expect(dispatch.mock.calls.map(([event]) => [event.type, event.detail.comboValue])).toEqual([
    ['input', route],
    ['change', route],
  ]);
  expect(input.dataset.cur).toBe(DSH_STORED);
});

it('member edits use the event choice for picks and honor ordinary input with a current route', async () => {
  const { settle, context } = boot({ catalog: LIVE_DSH_CATALOG, route: 'member', param: DSH_ID });
  await settle();
  runInContext(`S.param = ${JSON.stringify(DSH_ID)}; S.route = "member"`, context);
  await settle();

  const route = '["fixture-alternate","alternate-not-default"]';
  const target = { dataset: { k: 'model', cur: DSH_STORED }, value: 'Alternate Model · fixture-alternate' };
  const draftModel = () => runInContext('VM.member().form.d.model', context);
  runInContext(`CHANGES.md(${JSON.stringify({ type: 'change', detail: { comboValue: route }, target })})`, context);
  expect(draftModel()).toBe(route);
  runInContext(
    `INPUTS.md(${JSON.stringify({ type: 'input', target: { dataset: { k: 'model', cur: route }, value: '' } })})`,
    context,
  );
  expect(draftModel()).toBe('');
});

it('list row names a plugin-hosted DSH member route instead of the raw tuple', async () => {
  const { context, settle } = boot({
    catalog: LIVE_DSH_CATALOG,
    runtimes: [NATIVE_DSH_RUNTIME, adapterRuntime(true)],
  });
  await settle();
  await settle();
  const rows = runInContext('VM.members().rows', context) as { id: string; model: string; savedModel: string }[];
  const plugin = rows.find((row) => row.id === PLUGIN_DSH_ID);
  // The official DSH plugin member keeps the same stored route as the native one; the card must decode it.
  expect(plugin?.model).toBe('deepseek-flash · deepseek-official');
  expect(plugin?.model).not.toContain('["');
  expect(plugin?.savedModel).toBe(DSH_STORED);
});

it('explains an empty profile without reporting a missing credential or clearing the saved model', async () => {
  const { settle, view } = boot({
    catalog: { status: 'unavailable', models: [], message: 'model_catalog_not_configured' },
    route: 'member',
    param: PLUGIN_DSH_ID,
    runtimes: [NATIVE_DSH_RUNTIME, adapterRuntime(true)],
  });
  await settle();
  await settle();
  const detail = view() as { form: { dshSetupError: string; d: { model: string } } };
  expect(detail.form.dshSetupError).toBe('composerPop.memberModel.notConfigured');
  expect(detail.form.d.model).toBe(DSH_STORED);
});

it('detail page reads a plugin-hosted DSH member through its bound adapter', async () => {
  const { context, settle, requested } = boot({
    catalog: LIVE_DSH_CATALOG,
    route: 'member',
    param: PLUGIN_DSH_ID,
    runtimes: [NATIVE_DSH_RUNTIME, adapterRuntime(true)],
  });
  await settle();
  await settle();
  // The catalog is read for the bound adapter ref, never the same-command native Desktop.
  expect(
    requested.some((body) => {
      const request = JSON.parse(body);
      return (
        request.ref === 'plugin:official.agent-dsh/dsh' &&
        request.catId === PLUGIN_DSH_ID &&
        request.dshDesktop === undefined
      );
    }),
  ).toBe(true);
  expect(requested.some((body) => JSON.parse(body).runtimeId === 'dsh')).toBe(false);
  const detail = runInContext('VM.member()', context) as {
    form: {
      modelDisplay: string;
      d: { model: string };
      speedOn: boolean;
      speedUnreported: boolean;
      preferences: { modelSource?: string; effortUnset?: boolean; effortLabel?: string };
    };
  };
  expect(detail.form.modelDisplay).toBe('DeepSeek-V4.1-Flash · deepseek-official');
  expect(detail.form.d.model).toBe(DSH_STORED);
  expect(detail.form.preferences.modelSource).toBe('member');
  // A tool-wide effort is not the member's; with no member effort it reads 未设置 like the native member.
  expect(detail.form.preferences.effortUnset).toBe(true);
  expect(detail.form.preferences.effortLabel).toBeUndefined();
  // DSH reports no Fast tier: 未报告, and no editable toggle.
  expect(detail.form.speedOn).toBe(false);
  expect(detail.form.speedUnreported).toBe(true);
});

it('plugin-hosted DSH member keeps its stored label when the bound adapter is not discovered', async () => {
  const { context, settle, requested } = boot({
    catalog: LIVE_DSH_CATALOG,
    route: 'member',
    param: PLUGIN_DSH_ID,
    runtimes: [NATIVE_DSH_RUNTIME, adapterRuntime(false)],
  });
  await settle();
  await settle();
  // Never borrow the same-command native Desktop: no catalog is read for an undiscovered bound adapter.
  expect(requested.some((body) => JSON.parse(body).dshDesktop === true)).toBe(false);
  const detail = runInContext('VM.member()', context) as {
    form: { modelDisplay: string; d: { model: string }; preferences: { catalog: unknown } };
  };
  // The stored route stays readable; no foreign candidates are offered.
  expect(detail.form.modelDisplay).toBe('deepseek-flash · deepseek-official');
  expect(detail.form.d.model).toBe(DSH_STORED);
  expect(detail.form.preferences.catalog).toBeNull();
});

it('does not offer an official DSH adapter whose saved launch moved to another path', async () => {
  const moved = 'D:/DSH/resources/runtime/cli/bin/dsh.cmd';
  const { context, settle, requested } = boot({
    catalog: LIVE_DSH_CATALOG,
    route: 'member',
    param: PLUGIN_DSH_ID,
    runtimes: [NATIVE_DSH_RUNTIME, adapterRuntime(true, moved)],
  });
  await settle();
  await settle();
  // The save still requires the member's saved launch; a same-ref runtime at another path is not the source.
  expect(requested.some((body) => JSON.parse(body).dshDesktop === true)).toBe(false);
  const detail = runInContext('VM.member()', context) as {
    form: { modelDisplay: string; preferences: { catalog: unknown } };
  };
  expect(detail.form.modelDisplay).toBe('deepseek-flash · deepseek-official');
  expect(detail.form.preferences.catalog).toBeNull();
});

it.each([
  'plugin:official.agent-codex/codex',
  'plugin:official.agent-claude-code/claude-code',
  'plugin:official.agent-kimi/kimi',
  'plugin:official.agent-agy/agy',
])('keeps a non-DSH declarative plugin catalog on its ref (%s)', async (ref) => {
  const member = {
    id: 'plugin-client-1',
    nickname: 'Plugin Client',
    name: 'Plugin Client',
    clientId: 'acp',
    carrier: 'acp',
    configurationSource: 'native_tool',
    agentProvider: ref,
    defaultModel: 'plugin-model',
    cliEffort: '',
    mentionPatterns: ['@plugin-client-1'],
    acp: { command: 'plugin-agent', startupArgs: [] as string[], transport: 'stdio' },
  };
  const runtime = {
    ...NATIVE_DSH_RUNTIME,
    id: ref,
    dshDesktop: false,
    acp: { agentProvider: ref, command: 'plugin-agent', startupArgs: [] as string[] },
    form: {
      ...NATIVE_DSH_RUNTIME.form,
      acpAgentProvider: ref,
      acpCommand: 'plugin-agent',
      acpStartupArgs: '',
    },
  };
  const { context, settle, requested } = boot({
    catalog: null,
    route: 'member',
    param: 'plugin-client-1',
    runtimes: [NATIVE_DSH_RUNTIME, runtime],
    cats: [member],
  });
  await settle();
  await settle();
  // A declarative plugin that is not the official DSH adapter keeps its own ref catalog.
  expect(requested.some((body) => JSON.parse(body).ref === ref)).toBe(true);
  const detail = runInContext('VM.member()', context) as { form: { d: { model: string } } };
  expect(detail.form.d.model).toBe('plugin-model');
});
