import { readFileSync } from 'node:fs';
import type { BootstrapAction } from '@cat-cafe/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { apiFetch } from '@/utils/api-client';
import { useOpsBindings } from '../useOpsBindings';
import { fixtureData } from './chat-fixture';
import { act, cleanup, renderHook, waitFor } from './hook-host';
import { createOwnerConsole, projectOwner } from './owner-console';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn(), API_URL: 'https://api.test' }));
afterEach(cleanup);
const ui = () => ({
  opsView: 'daemon',
  obsV: 'overview',
  toolCat: '',
  toolType: '',
  toolRange: 7,
  rpReview: false,
  rpArch: false,
});
it('keeps every registered daemon identity and copies the corresponding attach command without executing it', async () => {
  const sessions = [
    { daemonShortId: 'owner-active', state: 'working', cwd: '/owner-workspace' },
    { daemonShortId: 'owner-failed', state: 'error', detail: 'Owner diagnostic', updatedAt: '2026-11-03T00:00:00Z' },
  ];
  vi.mocked(apiFetch)
    .mockReset()
    .mockResolvedValue(new Response(JSON.stringify(sessions)));
  const { result } = renderHook(() => useOpsBindings(fixtureData(), ui(), true));
  await waitFor(() =>
    expect(projectOwner('ops', result.current, ui(), fixtureData(), undefined).cafeWsOps.load).toBe(''),
  );
  const model = projectOwner('ops', result.current, ui(), fixtureData(), undefined).cafeWsOps as {
    daemon: { rows: { id: string; state: string; attachCmd: string }[]; diag: unknown[] };
  };
  expect(model.daemon.rows.map((r) => r.id)).toEqual(['owner-active', 'owner-failed']);
  expect(model.daemon.rows[0].state).toBe('working');
  expect(model.daemon.rows[1].attachCmd).toBe('claude attach owner-failed');
  expect(model.daemon.diag).toContainEqual({ id: 'owner-failed', detail: 'Owner diagnostic', state: 'error' });
  expect(vi.mocked(apiFetch).mock.calls).toEqual([['/api/agent-sessions', undefined, undefined]]);
});
it('shows a failed read as an exception, then re-reads the real empty catalogue on refresh', async () => {
  vi.mocked(apiFetch)
    .mockReset()
    .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'owner_unavailable' }), { status: 503 }))
    .mockResolvedValueOnce(new Response('[]'));
  const { result } = renderHook(() => useOpsBindings(fixtureData(), ui(), true));
  await waitFor(() =>
    expect(projectOwner('ops', result.current, ui(), fixtureData(), undefined).cafeWsOps.load).toBe('error'),
  );
  await act(() => result.current.action('refresh', { k: 'daemon' }));
  expect(projectOwner('ops', result.current, ui(), fixtureData(), undefined).cafeWsOps).toMatchObject({
    load: '',
    daemon: { has: false, rows: [] },
  });
});

it('aligns external governance list rows, detail drill-down, and preview operation labels with the default theme', async () => {
  const actions: BootstrapAction['action'][] = ['created', 'updated', 'symlinked', 'skipped', 'deleted'];
  const projects = [
    {
      projectPath: '/ext/healthy-app',
      status: 'healthy',
      packVersion: '1.4.1',
      lastSyncedAt: 1765180800000,
      findings: [],
    },
    {
      projectPath: '/ext/stale-app',
      status: 'stale',
      packVersion: '1.0.0',
      lastSyncedAt: 1765000000000,
      findings: [],
    },
    {
      projectPath: '/ext/clean-app',
      status: 'never-synced',
      packVersion: null,
      lastSyncedAt: null,
      findings: [],
    },
  ];
  vi.mocked(apiFetch).mockImplementation(async (input) => {
    const url = String(input);
    if (url === '/api/governance/health') return new Response(JSON.stringify({ projects }));
    if (url === '/api/brake/settings')
      return new Response(JSON.stringify({ enabled: true, thresholdMinutes: 90, mode: 'gentle' }));
    if (url === '/api/threads') return new Response(JSON.stringify({ threads: [] }));
    if (url === '/api/governance/confirm') {
      return new Response(
        JSON.stringify({
          ok: true,
          report: {
            projectPath: '/ext/healthy-app',
            timestamp: 1765180800000,
            packVersion: '1.4.1',
            dryRun: true,
            selection: { docsLifecycle: true },
            previewChecksum: 'chk-preview',
            actions: actions.map((action, idx) => ({
              file: `file-${idx}.md`,
              action,
              reason: 'test',
            })),
          },
        }),
      );
    }
    throw new Error(`Unexpected url: ${url}`);
  });

  const ws: Record<string, unknown> = {
    ...ui(),
    opsView: 'gov',
    govPath: null,
    gov: { docs: true },
  };
  const { result } = renderHook(() => useOpsBindings(fixtureData(), ws as never, true));
  await waitFor(() =>
    expect(projectOwner('ops', result.current, ws, fixtureData(), undefined).cafeWsOps.load).toBe(''),
  );

  const listModel = projectOwner('ops', result.current, ws, fixtureData(), undefined).cafeWsOps.gov;
  expect(listModel.list).toBe(true);
  expect(listModel.rows).toMatchObject([
    {
      id: '/ext/healthy-app',
      i: '/ext/healthy-app',
      path: '/ext/healthy-app',
      install: 'installed',
      installed: true,
      version: '1.4.1',
      at: 1765180800000,
    },
    {
      id: '/ext/stale-app',
      i: '/ext/stale-app',
      path: '/ext/stale-app',
      install: 'outdated',
      installed: false,
      version: '1.0.0',
      at: 1765000000000,
    },
    {
      id: '/ext/clean-app',
      i: '/ext/clean-app',
      path: '/ext/clean-app',
      install: 'missing',
      installed: false,
      version: null,
      at: null,
    },
  ]);

  const pdl = parse(readFileSync('public/pdl/themes/default/theme.yaml', 'utf8')).pdl;
  const projectRow = pdl.rows['ops.governProject'];
  const argKey = String(projectRow.args.v).slice(1);
  expect(listModel.rows[0][argKey]).toBe('/ext/healthy-app');

  // Verify clicking the row argument opens detail view
  const consoleHost = createOwnerConsole({ ws });
  Object.assign(consoleHost.context, {
    CHANGES: {},
    INPUTS: {},
    FORMS: {},
    PAGES: {},
    VIEW_LOAD: {},
    VIEW_AFTER: {},
    DIALOGS: {},
    MODALS: {},
    POPUPS: {},
    MENUS: {},
    LIVE: {},
    KEY_FNS: [],
    DROP_HANDLERS: [],
    ENT: {},
    SET_AFTER: {},
    PANEL_VIEWS: {},
    PANELS: {},
    REGION_TABS: { panel: {} },
    RESIZERS: {},
    ENGINE_PARTS: {},
    PATH_STORES: {},
    STATE_ROOTS: {},
    ROUTE_ANCHOR: {},
    NAV_RESET: [],
    PDL_GUARDS: {},
    PDL_DATA: {},
    PDL_LIVE: {},
    PDL_TABS: {},
    PDL_COMPONENTS: {},
    ACT_AFTER: {},
    NEAR_VIEW: {},
    rtBind: () => {},
    treeMatch: () => {},
    treeLoad: () => {},
    listNext: () => {},
    onOpenToggle: () => {},
    store: { get: () => ({}), set: () => {} },
    formDraft: () => {},
    panelShown: () => false,
    document: { addEventListener: () => {} },
    on: () => {},
    onRender: () => {},
    beforeRender: () => {},
    chatAction: (name: string, d: Record<string, string>) => result.current.action(name, d),
    navFocusC: () => 'ws',
    navTop: () => ({ f: 'ops' }),
    navOpen: () => {},
  });
  consoleHost.read('bindProject()');
  await act(() => consoleHost.context.A.govOpen({ v: listModel.rows[0][argKey] }));
  ws.gov = { docs: true };
  await act(() => result.current.action('wsGovPrev', { v: 'add' }));

  const detailModel = projectOwner('ops', result.current, ws, fixtureData(), undefined).cafeWsOps.gov.d;
  expect(detailModel.path).toBe('/ext/healthy-app');
  expect(detailModel.install).toBe('installed');
  expect(detailModel.prev.rows.map((r: { operation: string }) => r.operation)).toEqual(actions);

  const patchMap = pdl.rows['ops.governPatch'].cols[0].v.parts[0].text.map as Record<string, string>;
  const zhWorkspace = JSON.parse(readFileSync('public/pdl/themes/default/i18n/zh/workspace.json', 'utf8'));
  const enWorkspace = JSON.parse(readFileSync('public/pdl/themes/default/i18n/en/workspace.json', 'utf8'));
  const lookup = (dict: Record<string, unknown>, dotted: string) =>
    dotted.split('.').reduce<unknown>((acc, part) => (acc as Record<string, unknown> | undefined)?.[part], dict);
  for (const action of actions) {
    const token = patchMap[action];
    expect(token, `missing map entry for ${action}`).toMatch(/^t:/);
    const key = token.slice(2);
    expect(typeof lookup(zhWorkspace, key), `zh key ${key}`).toBe('string');
    expect(typeof lookup(enWorkspace, key), `en key ${key}`).toBe('string');
  }
});
