import { afterEach, expect, it, vi } from 'vitest';
import { apiFetch } from '@/utils/api-client';
import { useSettingsBindings } from '../useSettingsBindings';
import { act, cleanup, renderHook, waitFor } from './hook-host';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));
afterEach(async () => {
  await cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const listPath = '/api/plugin-manager/plugins/_local';
const iconsPath = listPath + '/icons?';

function installed(pluginId: string, packageDigest = 'digest-1') {
  return {
    pluginId,
    displayName: pluginId,
    artifact: 'installed',
    intent: 'enabled',
    packageDigest,
    icon: { type: 'svg', src: `/api/plugin-manager/plugins/${pluginId}/icon` },
  };
}

function inlineIcon(seed: string) {
  return `data:image/svg+xml;base64,${Buffer.from(seed).toString('base64')}`;
}

function requestedIds(path: string) {
  return new URL(path, 'http://fixture.local').searchParams.get('ids')!.split(',');
}

function readInventory(result: { current: ReturnType<typeof useSettingsBindings> }) {
  return result.current.action('settingsPluginsRead', { inventoryOnly: 'true', local: 'true' });
}

it('shows installed rows immediately and hydrates their artwork in one batch', async () => {
  const iconRead = Promise.withResolvers<Response>();
  const plugin = installed('fixture.batch.immediate', 'digest-immediate');
  const calls: string[] = [];
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    calls.push(String(path));
    if (path === listPath) return Response.json({ plugins: [plugin] });
    if (String(path).startsWith(iconsPath)) return iconRead.promise;
    throw new Error('Unexpected request ' + String(path));
  });
  const { result } = renderHook(useSettingsBindings);
  await act(() => readInventory(result));
  // The batch is still pending: the row is usable with the built-in plugin placeholder.
  expect(result.current.data.plugins?.plugins[0].icon).toBe('puzzle');
  expect(calls).toEqual([listPath, iconsPath + 'ids=fixture.batch.immediate']);
  iconRead.resolve(
    Response.json({
      icons: [{ pluginId: plugin.pluginId, packageDigest: plugin.packageDigest, src: inlineIcon('immediate') }],
    }),
  );
  await waitFor(() =>
    expect(result.current.data.plugins?.plugins[0].icon).toEqual({ type: 'svg', src: inlineIcon('immediate') }),
  );
  expect(calls.filter((path) => path.endsWith('/icon'))).toHaveLength(0);
  expect(calls.filter((path) => path.startsWith(iconsPath))).toHaveLength(1);
});

it('joins concurrent reads and reuses artwork by package digest', async () => {
  const iconRead = Promise.withResolvers<Response>();
  const plugin = installed('fixture.batch.reuse', 'digest-reuse');
  const calls: string[] = [];
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    calls.push(String(path));
    if (path === listPath) return Response.json({ plugins: [plugin] });
    if (String(path).startsWith(iconsPath)) return iconRead.promise;
    throw new Error('Unexpected request ' + String(path));
  });
  const { result } = renderHook(useSettingsBindings);
  await act(() => Promise.all([readInventory(result), readInventory(result)]));
  expect(calls.filter((path) => path.startsWith(iconsPath))).toHaveLength(1);
  iconRead.resolve(
    Response.json({
      icons: [{ pluginId: plugin.pluginId, packageDigest: plugin.packageDigest, src: inlineIcon('reuse') }],
    }),
  );
  await waitFor(() =>
    expect(result.current.data.plugins?.plugins[0].icon).toEqual({ type: 'svg', src: inlineIcon('reuse') }),
  );
  await act(() => readInventory(result));
  expect(result.current.data.plugins?.plugins[0].icon).toEqual({ type: 'svg', src: inlineIcon('reuse') });
  expect(calls.filter((path) => path.startsWith(iconsPath))).toHaveLength(1);
});

it('keeps a meaningful placeholder when a batch omits an icon and never retries that digest', async () => {
  const present = installed('fixture.batch.present', 'digest-present');
  const missing = installed('fixture.batch.missing', 'digest-missing');
  let batches = 0;
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === listPath) return Response.json({ plugins: [present, missing] });
    if (String(path).startsWith(iconsPath)) {
      batches += 1;
      return Response.json({
        icons: [{ pluginId: present.pluginId, packageDigest: present.packageDigest, src: inlineIcon('present') }],
      });
    }
    throw new Error('Unexpected request ' + String(path));
  });
  const { result } = renderHook(useSettingsBindings);
  await act(() => readInventory(result));
  await waitFor(() =>
    expect(result.current.data.plugins?.plugins[0].icon).toEqual({ type: 'svg', src: inlineIcon('present') }),
  );
  expect(result.current.data.plugins?.plugins[1].icon).toBe('puzzle');
  expect(batches).toBe(1);
  await act(() => readInventory(result));
  expect(result.current.data.plugins?.plugins[1].icon).toBe('puzzle');
  expect(batches).toBe(1);
});

it('replaces artwork after an upgrade and ignores a late response for the previous digest', async () => {
  const oldIcon = Promise.withResolvers<Response>();
  const pluginId = 'fixture.batch.upgrade';
  let packageDigest = 'digest-old';
  const calls: string[] = [];
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    calls.push(String(path));
    if (path === listPath) return Response.json({ plugins: [installed(pluginId, packageDigest)] });
    if (String(path).startsWith(iconsPath)) {
      if (packageDigest === 'digest-old') return oldIcon.promise;
      return Response.json({
        icons: [{ pluginId, packageDigest, src: inlineIcon('upgraded') }],
      });
    }
    throw new Error('Unexpected request ' + String(path));
  });
  const { result } = renderHook(useSettingsBindings);
  await act(() => readInventory(result));
  expect(result.current.data.plugins?.plugins[0].icon).toBe('puzzle');
  packageDigest = 'digest-new';
  await act(() => readInventory(result));
  await waitFor(() =>
    expect(result.current.data.plugins?.plugins[0].icon).toEqual({ type: 'svg', src: inlineIcon('upgraded') }),
  );
  oldIcon.resolve(Response.json({ icons: [{ pluginId, packageDigest: 'digest-old', src: inlineIcon('stale') }] }));
  await act(async () => {});
  expect(result.current.data.plugins?.plugins[0].icon).toEqual({ type: 'svg', src: inlineIcon('upgraded') });
  expect(calls.filter((path) => path.startsWith(iconsPath))).toHaveLength(2);
});

it('keeps custom, inline and named icons while replacing uninstalled Host artwork', async () => {
  const custom = { ...installed('fixture.batch.custom', 'digest-custom'), icon: 'puzzle' };
  const inline = {
    ...installed('fixture.batch.inline', 'digest-inline'),
    icon: { type: 'png', src: inlineIcon('inline') },
  };
  const asset = {
    pluginId: 'fixture.batch.asset',
    artifact: 'absent',
    icon: { type: 'svg', src: '/images/plugin-fixtures/asset.svg' },
  };
  const absent = {
    pluginId: 'fixture.batch.absent',
    artifact: 'absent',
    icon: { type: 'svg', src: '/api/plugin-manager/plugins/fixture.batch.absent/icon' },
  };
  const calls: string[] = [];
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    calls.push(String(path));
    if (path === listPath) return Response.json({ plugins: [custom, inline, asset, absent] });
    throw new Error('Unexpected request ' + String(path));
  });
  const { result } = renderHook(useSettingsBindings);
  await act(() => readInventory(result));
  expect(result.current.data.plugins?.plugins.map(({ icon }) => icon)).toEqual([
    'puzzle',
    { type: 'png', src: inlineIcon('inline') },
    asset.icon,
    'puzzle',
  ]);
  expect(calls).toEqual([listPath]);
});

it('gives every uninstalled candidate the placeholder without one icon request per row', async () => {
  const states = ['absent', 'staged', 'verified', 'quarantined'] as const;
  const candidates = Array.from({ length: 52 }, (_, index) => ({
    pluginId: 'fixture.candidate.' + index,
    displayName: 'Candidate ' + index,
    artifact: states[index % states.length],
    packageDigest: 'digest-candidate-' + index,
    icon: {
      type: index % 2 ? ('png' as const) : ('svg' as const),
      src: `/api/plugin-manager/plugins/fixture.candidate.${index}/icon`,
    },
  }));
  const named = { ...candidates[0], pluginId: 'fixture.candidate.named', icon: 'github' };
  const custom = { ...candidates[1], pluginId: 'fixture.candidate.custom', icon: '/images/custom.svg' };
  const inline = {
    ...candidates[2],
    pluginId: 'fixture.candidate.inline',
    icon: { type: 'svg' as const, src: inlineIcon('candidate') },
  };
  const unnamed = { ...candidates[3], pluginId: 'fixture.candidate.unnamed', icon: undefined };
  const calls: string[] = [];
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    calls.push(String(path));
    if (path === listPath) return Response.json({ plugins: [...candidates, named, custom, inline, unnamed] });
    throw new Error('Unexpected request ' + String(path));
  });
  const { result } = renderHook(useSettingsBindings);
  await act(() => readInventory(result));
  const plugins = result.current.data.plugins?.plugins ?? [];
  expect(plugins).toHaveLength(56);
  expect(plugins.slice(0, 52).map(({ icon }) => icon)).toEqual(Array(52).fill('puzzle'));
  expect(plugins.slice(52).map(({ icon }) => icon)).toEqual(['github', '/images/custom.svg', inline.icon, undefined]);
  expect(calls).toEqual([listPath]);
  expect(calls.filter((path) => path.endsWith('/icon'))).toHaveLength(0);
  expect(calls.filter((path) => path.startsWith(iconsPath))).toHaveLength(0);
});

it('still batches an installed row mixed with many uninstalled candidates', async () => {
  const plugin = installed('fixture.batch.mixed', 'digest-mixed');
  const candidates = Array.from({ length: 51 }, (_, index) => ({
    pluginId: 'fixture.mixed.' + index,
    artifact: 'absent',
    icon: { type: 'svg', src: `/api/plugin-manager/plugins/fixture.mixed.${index}/icon` },
  }));
  const iconRead = Promise.withResolvers<Response>();
  const calls: string[] = [];
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    calls.push(String(path));
    if (path === listPath) return Response.json({ plugins: [plugin, ...candidates] });
    if (String(path).startsWith(iconsPath)) return iconRead.promise;
    throw new Error('Unexpected request ' + String(path));
  });
  const { result } = renderHook(useSettingsBindings);
  await act(() => readInventory(result));
  expect(result.current.data.plugins?.plugins.slice(0, 1)[0].icon).toBe('puzzle');
  expect(result.current.data.plugins?.plugins.slice(1).map(({ icon }) => icon)).toEqual(Array(51).fill('puzzle'));
  expect(calls).toEqual([listPath, iconsPath + 'ids=' + plugin.pluginId]);
  iconRead.resolve(
    Response.json({
      icons: [{ pluginId: plugin.pluginId, packageDigest: plugin.packageDigest, src: inlineIcon('mixed') }],
    }),
  );
  await waitFor(() =>
    expect(result.current.data.plugins?.plugins[0].icon).toEqual({ type: 'svg', src: inlineIcon('mixed') }),
  );
  expect(result.current.data.plugins?.plugins.slice(1).map(({ icon }) => icon)).toEqual(Array(51).fill('puzzle'));
  expect(calls.filter((path) => path.endsWith('/icon'))).toHaveLength(0);
  expect(calls.filter((path) => path.startsWith(iconsPath))).toHaveLength(1);
});

it('settles installed detail artwork without delaying the detail read', async () => {
  const iconRead = Promise.withResolvers<Response>();
  const pluginId = 'fixture.batch.detail';
  const plugin = { ...installed(pluginId, 'digest-detail'), configFields: [] };
  const calls: string[] = [];
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    calls.push(String(path));
    if (path === `${listPath}/${pluginId}`) return Response.json({ plugin });
    if (String(path).startsWith(iconsPath)) return iconRead.promise;
    throw new Error('Unexpected request ' + String(path));
  });
  const { result } = renderHook(useSettingsBindings);
  await act(() => result.current.action('settingsPluginDetailRead', { id: pluginId }));
  expect(result.current.data.pluginDetails[pluginId].icon).toBe('puzzle');
  expect(calls).toEqual([`${listPath}/${pluginId}`, iconsPath + 'ids=' + pluginId]);
  iconRead.resolve(
    Response.json({ icons: [{ pluginId, packageDigest: plugin.packageDigest, src: inlineIcon('detail') }] }),
  );
  await waitFor(() =>
    expect(result.current.data.pluginDetails[pluginId].icon).toEqual({ type: 'svg', src: inlineIcon('detail') }),
  );
  expect(calls.filter((path) => path.endsWith('/icon'))).toHaveLength(0);
});

it('reads at most 32 installed icon ids per batch', async () => {
  const plugins = Array.from({ length: 33 }, (_, index) => installed('fixture.batch.' + index, 'digest-' + index));
  const batches: string[][] = [];
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === listPath) return Response.json({ plugins });
    if (String(path).startsWith(iconsPath)) {
      const ids = requestedIds(String(path));
      batches.push(ids);
      return Response.json({
        icons: ids.map((pluginId) => ({
          pluginId,
          packageDigest: 'digest-' + pluginId.split('.').at(-1),
          src: inlineIcon(pluginId),
        })),
      });
    }
    throw new Error('Unexpected request ' + String(path));
  });
  const { result } = renderHook(useSettingsBindings);
  await act(() => readInventory(result));
  await waitFor(() =>
    expect(result.current.data.plugins?.plugins[32].icon).toEqual({
      type: 'svg',
      src: inlineIcon('fixture.batch.32'),
    }),
  );
  expect(batches.map((ids) => ids.length)).toEqual([32, 1]);
  expect(new Set(batches.flat()).size).toBe(33);
  expect(batches.flat().some((pluginId) => pluginId.includes('/'))).toBe(false);
});

it('keeps an installed detail custom string icon without starting an icon batch', async () => {
  const pluginId = 'fixture.batch.detail-custom';
  const plugin = { ...installed(pluginId, 'digest-detail-custom'), icon: 'puzzle', configFields: [] };
  const calls: string[] = [];
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    calls.push(String(path));
    if (path === `${listPath}/${pluginId}`) return Response.json({ plugin });
    throw new Error('Unexpected request ' + String(path));
  });
  const { result } = renderHook(useSettingsBindings);
  await act(() => result.current.action('settingsPluginDetailRead', { id: pluginId }));
  expect(result.current.data.pluginDetails[pluginId].icon).toBe('puzzle');
  expect(calls).toEqual([`${listPath}/${pluginId}`]);
});

it('shares one artwork batch between a list and a detail read for the same digest', async () => {
  const pluginId = 'fixture.batch.shared';
  const plugin = { ...installed(pluginId, 'digest-shared'), configFields: [] };
  const iconRead = Promise.withResolvers<Response>();
  const calls: string[] = [];
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    calls.push(String(path));
    if (path === listPath) return Response.json({ plugins: [plugin] });
    if (path === `${listPath}/${pluginId}`) return Response.json({ plugin });
    if (String(path).startsWith(iconsPath)) return iconRead.promise;
    throw new Error('Unexpected request ' + String(path));
  });
  const { result } = renderHook(useSettingsBindings);
  await act(() =>
    Promise.all([readInventory(result), result.current.action('settingsPluginDetailRead', { id: pluginId })]),
  );
  expect(result.current.data.plugins?.plugins[0].icon).toBe('puzzle');
  expect(result.current.data.pluginDetails[pluginId].icon).toBe('puzzle');
  expect(calls.filter((path) => path.startsWith(iconsPath))).toHaveLength(1);
  iconRead.resolve(
    Response.json({
      icons: [{ pluginId, packageDigest: plugin.packageDigest, src: inlineIcon('shared') }],
    }),
  );
  await waitFor(() => {
    expect(result.current.data.plugins?.plugins[0].icon).toEqual({ type: 'svg', src: inlineIcon('shared') });
    expect(result.current.data.pluginDetails[pluginId].icon).toEqual({ type: 'svg', src: inlineIcon('shared') });
  });
  expect(calls.filter((path) => path.endsWith('/icon'))).toHaveLength(0);
});

it('hydrates an install receipt through the same batch without a per-icon request', async () => {
  const plugin = installed('fixture.batch.receipt', 'digest-receipt');
  const iconRead = Promise.withResolvers<Response>();
  const calls: string[] = [];
  const body = JSON.stringify({
    source: { kind: 'catalog', catalogId: 'fixture.receipt' },
    expectedVersion: '1.0.0',
    expectedDigest: 'sha512-receipt',
  });
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    calls.push(String(path));
    if (path === '/api/plugin-manager/plugins/install') return Response.json({ ok: true });
    if (path === '/api/plugin-manager/plugins') return Response.json({ plugins: [plugin] });
    if (String(path).startsWith(iconsPath)) return iconRead.promise;
    throw new Error('Unexpected request ' + String(path));
  });
  const { result } = renderHook(useSettingsBindings);
  await act(() => result.current.action('settingsPluginInstall', { value: body }));
  // The receipt is usable immediately, and its installed artwork is read once in the background.
  expect(result.current.data.plugins?.plugins[0].icon).toBe('puzzle');
  expect(calls).toEqual([
    '/api/plugin-manager/plugins/install',
    '/api/plugin-manager/plugins',
    iconsPath + 'ids=' + plugin.pluginId,
  ]);
  iconRead.resolve(
    Response.json({
      icons: [{ pluginId: plugin.pluginId, packageDigest: plugin.packageDigest, src: inlineIcon('receipt') }],
    }),
  );
  await waitFor(() =>
    expect(result.current.data.plugins?.plugins[0].icon).toEqual({ type: 'svg', src: inlineIcon('receipt') }),
  );
  expect(calls.filter((path) => path.endsWith('/icon'))).toHaveLength(0);
  expect(calls.filter((path) => path.startsWith(iconsPath))).toHaveLength(1);
});

it('treats an unreadable batch as unavailable and retries it only on an explicit list read', async () => {
  const plugin = installed('fixture.batch.malformed', 'digest-malformed');
  const calls: string[] = [];
  let batches = 0;
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    calls.push(String(path));
    if (path === listPath) return Response.json({ plugins: [plugin] });
    if (String(path).startsWith(iconsPath)) {
      batches += 1;
      return batches === 1
        ? Response.json({})
        : Response.json({
            icons: [{ pluginId: plugin.pluginId, packageDigest: plugin.packageDigest, src: inlineIcon('retry') }],
          });
    }
    throw new Error('Unexpected request ' + String(path));
  });
  const { result } = renderHook(useSettingsBindings);
  await act(() => readInventory(result));
  expect(result.current.data.plugins?.plugins[0].icon).toBe('puzzle');
  expect(batches).toBe(1);
  await act(() => readInventory(result));
  await waitFor(() =>
    expect(result.current.data.plugins?.plugins[0].icon).toEqual({ type: 'svg', src: inlineIcon('retry') }),
  );
  expect(batches).toBe(2);
  expect(calls.filter((path) => path.endsWith('/icon'))).toHaveLength(0);
});
