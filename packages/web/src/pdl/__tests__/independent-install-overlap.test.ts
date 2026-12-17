import { afterEach, expect, it, vi } from 'vitest';
import * as transport from '@/utils/api-client';
import { useSettingsBindings } from '../useSettingsBindings';
import { cleanup, renderHook } from './hook-host';

afterEach(async () => {
  await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function inventoryFixture() {
  const oldList = Promise.withResolvers<Response>();
  const old = { pluginId: 'fixture.old', intent: 'enabled', artifact: 'installed', live: 'running' };
  const disabled = { ...old, intent: 'disabled', live: 'stopped' };
  const current = { pluginId: 'fixture.installed', intent: 'enabled', artifact: 'installed', live: 'running' };
  const hits: string[] = [];
  let physicalLists = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const pathname = new URL(url, 'http://fixture.local').pathname;
      if (pathname === '/api/session') return Response.json({});
      hits.push(pathname);
      if (pathname === '/api/plugin-manager/plugins') {
        physicalLists += 1;
        return physicalLists === 1 ? oldList.promise : Response.json({ plugins: [disabled, current] });
      }
      if (pathname === '/api/plugin-manager/plugins/install') return Response.json({});
      if (pathname === '/api/plugin-manager/pdl') return Response.json({ fragments: {} });
      throw new Error('Unexpected fixture request ' + pathname);
    }),
  );
  return {
    oldList,
    old,
    current,
    hits,
    get physicalLists() {
      return physicalLists;
    },
  };
}

it('publishes a post-mutation inventory instead of sharing the startup GET', async () => {
  const fixture = inventoryFixture();
  const calls = vi.spyOn(transport, 'apiFetch');
  const { result } = renderHook(useSettingsBindings);
  const startup = result.current.action('settingsPluginsRead', {});
  let install: Promise<unknown> | undefined;
  try {
    await vi.waitFor(() => expect(fixture.physicalLists).toBe(1));
    install = result.current.action('settingsPluginInstall', {
      value: JSON.stringify({ source: { kind: 'catalog', catalogId: fixture.current.pluginId } }),
    });
    await vi.waitFor(() =>
      expect(calls.mock.calls.filter(([name]) => name === '/api/plugin-manager/plugins')).toHaveLength(2),
    );
  } finally {
    fixture.oldList.resolve(Response.json({ plugins: [fixture.old] }));
    await Promise.allSettled([startup, install]);
  }
  expect(result.current.data.plugins?.plugins.map(({ pluginId, intent }) => [pluginId, intent])).toEqual([
    [fixture.old.pluginId, 'disabled'],
    [fixture.current.pluginId, 'enabled'],
  ]);
  expect(fixture.physicalLists).toBe(2);
});

it('refreshes the PDL with the post-mutation inventory', async () => {
  const oldList = Promise.withResolvers<Response>();
  const oldPdl = Promise.withResolvers<Response>();
  const old = { pluginId: 'fixture.old', intent: 'enabled', artifact: 'installed', live: 'running' };
  const disabled = { ...old, intent: 'disabled', live: 'stopped' };
  const current = { pluginId: 'fixture.installed', intent: 'enabled', artifact: 'installed', live: 'running' };
  const fragment = {
    id: 'fixture.installed/entry',
    inserts: [
      {
        id: 'entry',
        anchor: 'panel.tools',
        at: 'inside',
        node: { title: 'fixture.installed', open: { node: 'fixture.installed' } },
      },
    ],
  };
  let physicalLists = 0;
  let physicalPdl = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const pathname = new URL(url, 'http://fixture.local').pathname;
      if (pathname === '/api/session') return Response.json({});
      if (pathname === '/api/plugin-manager/plugins') {
        physicalLists += 1;
        return physicalLists === 1 ? oldList.promise : Response.json({ plugins: [disabled, current] });
      }
      if (pathname === '/api/plugin-manager/pdl') {
        physicalPdl += 1;
        return physicalPdl === 1 ? oldPdl.promise : Response.json({ fragments: { [current.pluginId]: fragment } });
      }
      if (pathname === '/api/plugin-manager/plugins/install') return Response.json({});
      throw new Error('Unexpected fixture request ' + pathname);
    }),
  );
  const calls = vi.spyOn(transport, 'apiFetch');
  const { result } = renderHook(useSettingsBindings);
  const startup = result.current.action('settingsPluginsRead', {});
  let event: Promise<unknown> | undefined;
  try {
    await vi.waitFor(() => expect([physicalLists, physicalPdl]).toEqual([1, 1]));
    event = result.current.action('settingsPluginsRead', {});
    await vi.waitFor(() => {
      expect(calls.mock.calls.filter(([name]) => name === '/api/plugin-manager/plugins')).toHaveLength(2);
      expect(calls.mock.calls.filter(([name]) => name === '/api/plugin-manager/pdl')).toHaveLength(2);
    });
  } finally {
    oldList.resolve(Response.json({ plugins: [old] }));
    oldPdl.resolve(Response.json({ fragments: {} }));
    await Promise.allSettled([startup, event]);
  }
  expect(result.current.data.pluginFragments).toEqual({ [current.pluginId]: fragment });
  expect([physicalLists, physicalPdl]).toEqual([2, 2]);
});

it('publishes a newer event inventory instead of sharing the startup GET', async () => {
  const fixture = inventoryFixture();
  const calls = vi.spyOn(transport, 'apiFetch');
  const { result } = renderHook(useSettingsBindings);
  const startup = result.current.action('settingsPluginsRead', {});
  let event: Promise<unknown> | undefined;
  try {
    await vi.waitFor(() => expect(fixture.physicalLists).toBe(1));
    event = result.current.action('settingsPluginsRead', {});
    await vi.waitFor(() =>
      expect(calls.mock.calls.filter(([name]) => name === '/api/plugin-manager/plugins')).toHaveLength(2),
    );
  } finally {
    fixture.oldList.resolve(Response.json({ plugins: [fixture.old] }));
    await Promise.allSettled([startup, event]);
  }
  expect(result.current.data.plugins?.plugins.map(({ pluginId, intent }) => [pluginId, intent])).toEqual([
    [fixture.old.pluginId, 'disabled'],
    [fixture.current.pluginId, 'enabled'],
  ]);
  expect(fixture.physicalLists).toBe(2);
});
