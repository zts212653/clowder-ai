import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const NOW = Date.UTC(2026, 10, 16, 2, 0);
const SEC = NOW / 1000;
const selection = { accountRef: 'claude', members: [] };

function bindAccounts(
  providers: unknown[],
  post: (path: string) => Promise<unknown>,
  get: (path: string) => unknown = (path) => (path === '/api/accounts' ? { providers } : { selection }),
  cats: unknown[] = [],
) {
  let needed: (diff: { added: string[]; removed: string[] }) => void = () => {};
  let pending: Promise<unknown> = Promise.resolve();
  const context = createContext({
    S: {},
    CS: {},
    VM: {},
    A: {},
    PAGES: {},
    INPUTS: {},
    ENT: {},
    CHANGES: {},
    render: vi.fn(),
    heldNeeded: new Set(),
    projectionNeeded: null,
    settleHold: (p: Promise<unknown>) => {
      pending = p;
    },
    setTimeout,
    clearTimeout,
    chatDataRender: async () => {},
    document: { addEventListener: vi.fn(), hidden: false },
    api: {
      now: () => NOW,
      on: (_: string, fn: typeof needed) => {
        needed = fn;
      },
      get: async (path: string) => get(path),
      post: (path: string) => post(path),
    },
    chatRead: () => ({ cats }),
  });
  runInContext(`${readFileSync('public/pdl-app/accounts.js', 'utf8')}\nbindAccounts();`, context);
  const need = (key: string) => {
    needed({ added: [key], removed: [] });
    return pending;
  };
  return { context, read: () => need('accounts'), need };
}
const rows = (context: ReturnType<typeof createContext>) => runInContext('VM.accounts().login.items', context);

const builtin = {
  id: 'claude',
  displayName: 'Claude',
  clientId: 'anthropic',
  authType: 'oauth',
  builtin: true,
  claudeQuota: {
    samples: {
      'claude-haiku-4-5': {
        observedAt: NOW - 60000,
        windows: {
          five_hour: { utilization: 0.25, resetsAt: SEC + 3600 },
          seven_day: { utilization: 1, resetsAt: SEC + 86400 },
        },
      },
      'claude-fable-5-1': {
        observedAt: NOW - 30000,
        windows: {
          seven_day: { utilization: 0.5, resetsAt: SEC + 86400 },
          seven_day_overage_included: { utilization: 0.9, resetsAt: SEC + 86400 },
          seven_day_opus: { utilization: 0.4 },
        },
      },
    },
  },
};

it('maps a Claude OAuth account into the account quota row and shows the built-in login as CLI-managed', async () => {
  const relay = {
    id: 'relay',
    displayName: 'Relay',
    clientId: 'anthropic',
    authType: 'oauth',
    baseUrl: 'https://relay',
  };
  const { context, read } = bindAccounts([builtin, relay], vi.fn());
  await read();
  const [row, relayRow] = rows(context);
  expect(row.state).toBe('cliManaged');
  expect(row.quota).toBe(true);
  expect(relayRow.quota).toBe(false);
  expect(row.quotaData).toEqual({
    items: [
      {
        window: 'five_hour',
        label: 'five_hour (claude-haiku-4-5)',
        left: 75,
        low: false,
        resetAt: (SEC + 3600) * 1000,
      },
      {
        window: 'seven_day',
        label: 'seven_day (claude-fable-5-1)',
        left: 50,
        low: false,
        resetAt: (SEC + 86400) * 1000,
      },
      {
        window: 'seven_day_overage_included',
        label: 'seven_day_overage_included (claude-fable-5-1)',
        left: 10,
        low: true,
        resetAt: (SEC + 86400) * 1000,
      },
      { window: '', label: 'seven_day_opus (claude-fable-5-1)', left: 60, low: false, resetAt: null },
    ],
    resets: [{ at: (SEC + 3600) * 1000 }, { at: (SEC + 86400) * 1000 }, { at: (SEC + 86400) * 1000 }],
    at: NOW - 30000,
    hasAt: true,
    out: false,
    fail: '',
  });
});

it('marks a reading stale once its reset passed or it is ten minutes old', async () => {
  const old = {
    ...builtin,
    claudeQuota: {
      samples: {
        haiku: { observedAt: NOW - 600000, windows: { five_hour: { utilization: 0.2, resetsAt: SEC + 60 } } },
      },
    },
  };
  const { context, read } = bindAccounts([old], vi.fn());
  await read();
  expect(rows(context)[0].quotaData.fail).toBe('stale');
});

it('reads Claude quota through the Claude endpoint and keeps the stored reading when the read fails', async () => {
  const post = vi
    .fn()
    .mockResolvedValueOnce({ accountRef: 'claude', claudeQuota: builtin.claudeQuota })
    .mockRejectedValueOnce(Object.assign(new Error('claude_quota_owner_unknown'), { status: 503 }))
    .mockRejectedValueOnce(Object.assign(new Error('claude_quota_credential_changed'), { status: 409 }));
  const { context, read } = bindAccounts([builtin], post);
  await read();
  await runInContext('A.accQuota({ k: "claude" })', context);
  expect(post).toHaveBeenCalledWith('/api/accounts/claude/claude/quota');
  expect(rows(context)[0].quotaData.fail).toBe('');
  await runInContext('A.accQuota({ k: "claude" })', context);
  let row = rows(context)[0];
  expect(row.quotaData.fail).toBe('owner_unknown');
  expect(row.quotaData.items).toHaveLength(4);
  expect(row.quotaBusy).toBe(false);
  await runInContext('A.accQuota({ k: "claude" })', context);
  row = rows(context)[0];
  expect(row.quotaIdentityChanged).toBe(true);
  expect(row.quotaData.fail).toBe('');
});

it("draws a family's bar from its accounts in use, over windows not yet reset, and AGY's Gemini pool", async () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  const agy = (id: string, gemini: number, other: number) => ({
    id,
    displayName: id,
    agy: true,
    authType: 'oauth',
    agyQuotaReady: true,
    agyQuota: {
      observedAt: NOW - 60000,
      items: [
        { label: 'Gemini', usedPercent: gemini, poolId: 'agy-gemini', resetsAt: iso(NOW + 3600000) },
        { label: 'Claude · GPT', usedPercent: other, poolId: 'agy-claude-gpt', resetsAt: iso(NOW + 3600000) },
      ],
    },
  });
  const kimi = {
    id: 'kimi',
    displayName: 'Kimi',
    clientId: 'kimi',
    authType: 'oauth',
    kimiLoginReady: true,
    kimiQuota: {
      observedAt: NOW - 7200000,
      items: [
        { label: 'week', usedPercent: 100, resetsAt: iso(NOW - 60000) },
        { label: '5h', usedPercent: 100, resetsText: 'Resets in 1h' },
        { label: 'day', usedPercent: 40, resetsText: 'Resets in 3h' },
      ],
    },
  };
  const providers = [agy('agy-used', 30, 100), agy('agy-idle', 100, 100), kimi];
  const get = (path: string) =>
    path === '/api/accounts'
      ? { providers }
      : path === '/api/config/quota-pin'
        ? { pinned: true, selectedAccountRefs: null }
        : { selection: { members: path.includes('/agy/') ? [{ id: 'siamese', accountRef: 'agy-used' }] : [] } };
  const { context, read, need } = bindAccounts(providers, vi.fn(), get, [{ id: 'kimi-cat', accountRef: 'kimi' }]);
  await read();
  await need('quotaPin');
  const bar = (family: string) =>
    runInContext('VM.quotaPin().bars', context).find((b: { family: string }) => b.family === family);
  // The idle account's 0% and the other pool's 0% are not the family's reading.
  expect(bar('agy')).toMatchObject({ left: 70, low: false });
  // "week" already reset, and "5h" reset an hour after a reading two hours old: only "day" is current.
  expect(bar('kimi')).toMatchObject({ left: 60, low: false });
});

it('groups confirmed Codex sources after a native A to B switch without merging workspace or quota owners', async () => {
  const native = {
    id: 'codex',
    displayName: 'Codex App',
    clientId: 'openai',
    authType: 'oauth',
    builtin: true,
    models: [],
    codexLoginStatus: 'ready',
    nativeLogin: { home: '/native', identity: { userId: 'A', workspaceId: 'one', email: 'a@example.test' } },
  };
  const identity = { userId: 'B', workspaceId: 'one', email: 'b@example.test' };
  const managed = {
    id: 'managed-b',
    displayName: 'Managed B',
    clientId: 'openai',
    authType: 'oauth',
    models: [],
    codex: { status: 'ready', identity, credentialHome: '/managed' },
    quota: {
      status: 'unavailable',
      observedAt: NOW,
      items: [],
      owner: { accountRef: 'managed-b', userId: 'B', workspaceId: 'one' },
      failure: { kind: 'renewal_required' },
      lastSuccess: { observedAt: NOW - 60000, items: [{ label: 'week', usedPercent: 98 }] },
    },
  };
  const otherWorkspace = {
    ...managed,
    id: 'managed-other',
    quota: undefined,
    codex: { ...managed.codex, identity: { ...identity, workspaceId: 'two' } },
  };
  const unknown = {
    ...managed,
    id: 'managed-unknown',
    quota: undefined,
    codex: { ...managed.codex, status: 'identity_changed' },
  };
  const providers = [native, managed, otherWorkspace, unknown];
  const chosen = { accountRef: managed.id, members: [{ id: 'one', available: true, accountRef: managed.id }] };
  const post = vi.fn().mockResolvedValue({});
  const { context, read } = bindAccounts(providers, post, (path) =>
    path === '/api/accounts' ? { providers } : { selection: chosen },
  );
  await read();
  expect(rows(context)).toHaveLength(4);
  Object.assign(native.nativeLogin, { identity });
  await read();
  const items = rows(context);
  expect(items).toHaveLength(3);
  const group = items.find((item: { sources?: unknown[] }) => item.sources);
  expect(group.name).toBe(identity.email);
  expect(group.sources.map((source: { id: string }) => source.id).sort()).toEqual(['codex', 'managed-b']);
  expect(group.selectedSource.id).toBe('managed-b');
  expect(group.selectedSource.quotaData.fail).toBe('renewal_required');
  expect(group.selectedSource.quotaData.items[0].left).toBe(2);
  Object.assign(managed.quota, { lastSuccess: undefined });
  await read();
  expect(rows(context).find((item: { sources?: unknown[] }) => item.sources).selectedSource.quotaData.hasAt).toBe(
    false,
  );
  expect(items.find((item: { id: string }) => item.id === unknown.id)).toMatchObject({
    state: 'identity_changed',
    managed: true,
    canSwitch: false,
  });
  chosen.members.push({ id: 'two', available: true, accountRef: 'codex' });
  await read();
  expect(rows(context).find((item: { sources?: unknown[] }) => item.sources).selectedSource).toBeUndefined();
  await runInContext('A.accRelogin({ id: "managed-unknown" })', context);
  expect(post).toHaveBeenCalledWith('/api/accounts/managed-unknown/codex/login/start');

  const preview = vi
    .fn<(...args: [string, unknown, unknown]) => Promise<never>>()
    .mockRejectedValue(Object.assign(new Error('native identity changed'), { status: 409 }));
  context.api.post = preview;
  context.dialog = vi.fn();
  context.displayedSourceIdentity = rows(context)
    .find((item: { sources?: unknown[] }) => item.sources)
    .sources.find((source: { id: string }) => source.id === 'codex').nativeIdentity;
  await runInContext('A.accSwitch({ k: "codex" })', context);
  Object.assign(native.nativeLogin, { identity: { ...identity, workspaceId: 'two' } });
  await read();
  await runInContext('A.accSwitch({ k: "codex", retry: true })', context);
  await runInContext('A.accSwitch({ k: "codex", nativeIdentity: displayedSourceIdentity })', context);
  await runInContext('A.accSwitch({ k: "codex" })', context);
  expect(preview.mock.calls.map(([, , body]) => body)).toEqual(
    ['one', 'one', 'one', 'two'].map((workspaceId) => ({
      scope: 'local',
      includeOverrides: false,
      expectedNativeIdentity: { userId: 'B', workspaceId },
    })),
  );
});

it.each([
  { selected: 'codex', active: 'managed-b', display: 'managed-b', renewal: true },
  { selected: 'managed-b', active: 'codex', display: 'codex', renewal: false },
  { selected: 'managed-b', active: undefined, display: 'managed-b', renewal: true },
])('shows $display when $selected is saved and $active has active members', async ({
  selected,
  active,
  display,
  renewal,
}) => {
  const identity = { userId: 'B', workspaceId: 'one' };
  const providers = [
    {
      id: 'codex',
      clientId: 'openai',
      displayName: 'Codex App',
      authType: 'oauth',
      builtin: true,
      codexLoginStatus: 'ready',
      nativeLogin: { identity },
      quota: {
        owner: { accountRef: 'codex', ...identity },
        status: 'ok',
        observedAt: NOW,
        items: [{ label: 'week', usedPercent: 40 }],
      },
    },
    {
      id: 'managed-b',
      clientId: 'openai',
      displayName: 'Managed B',
      authType: 'oauth',
      codex: { identity, status: 'ready' },
      quota: {
        owner: { accountRef: 'managed-b', ...identity },
        status: 'unavailable',
        observedAt: NOW,
        items: [],
        failure: { kind: 'renewal_required' },
      },
    },
  ];
  const members = [{ id: 'one', available: !!active, accountRef: active ?? 'codex', bindingMode: 'override' }];
  const { context, read } = bindAccounts(providers, vi.fn(), (path) =>
    path === '/api/accounts' ? { providers } : { selection: { accountRef: selected, members } },
  );
  await read();

  const [group] = rows(context);
  expect(group.selectedSource.id).toBe(display);
  if (renewal) {
    expect(group.selectedSource.quotaData.fail).toBe('renewal_required');
    expect(group.quotaData).toBeNull();
  } else {
    expect(group.quotaData.items[0].left).toBe(60);
  }
});

it('drops a native quota response for A after the desktop login moves to B during refresh', async () => {
  const A = { userId: 'A', workspaceId: 'one' };
  const B = { userId: 'B', workspaceId: 'one' };
  const native = {
    id: 'codex',
    displayName: 'Codex App',
    clientId: 'openai',
    authType: 'oauth',
    builtin: true,
    models: [],
    codexLoginStatus: 'ready',
    nativeLogin: { home: '/native', identity: A },
  };
  const post = vi.fn(async () => {
    native.nativeLogin.identity = B;
    return {
      quota: {
        owner: { accountRef: native.id, ...A },
        status: 'ok',
        observedAt: NOW,
        items: [{ label: 'week', usedPercent: 20 }],
      },
    };
  });
  const { context, read } = bindAccounts([native], post);
  await read();
  await runInContext('A.accQuota({ k: "codex" })', context);
  expect(rows(context)[0]).toMatchObject({ quotaIdentityChanged: true, quotaData: null });
  Object.assign(native, {
    quota: {
      owner: { accountRef: native.id, ...B },
      status: 'ok',
      observedAt: NOW + 1,
      items: [{ label: 'week', usedPercent: 40 }],
    },
  });
  await read();
  expect(rows(context)[0]).toMatchObject({ quotaIdentityChanged: false, quotaData: { items: [{ left: 60 }] } });
});

it('routes the v2 managed Codex relogin action to its own account', async () => {
  const post = vi.fn().mockResolvedValue({});
  const { context, read } = bindAccounts(
    [{ id: 'managed-b', displayName: 'Managed B', clientId: 'openai', authType: 'oauth', codex: { status: 'ready' } }],
    post,
  );
  await read();
  Object.assign(context, {
    PDL_COMPONENTS: {},
    pv: (prop: { lit: unknown }) => prop.lit,
    h: String,
    tc: String,
    actAttrs: (action: string, args: Record<string, string>) => {
      if (action === 'accRelogin') context.reloginArgs = args;
      return '';
    },
  });
  runInContext(readFileSync('public/pdl/themes/v2/components/v2/v2d.js', 'utf8'), context);
  await runInContext(
    'PDL_COMPONENTS.v2AccountMenu({ data: { lit: VM.accounts().login.items[0] } }); A.accRelogin(reloginArgs);',
    context,
  );
  expect(post).toHaveBeenCalledExactlyOnceWith('/api/accounts/managed-b/codex/login/start');
});
