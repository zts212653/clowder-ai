// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

const fetcher = vi.fn();
vi.mock('@/utils/api-client', () => ({ apiFetch: (...args: unknown[]) => fetcher(...args) }));

import { WatcherSealingSettings } from '../WatcherSealingSettings';

const roots: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of roots.splice(0)) cleanup();
  vi.unstubAllGlobals();
  fetcher.mockReset();
});
async function render(watcherEnabled = true) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  await act(async () => root.render(<WatcherSealingSettings watcherEnabled={watcherEnabled} />));
  return container;
}
const snapshot = (enabled = true) => ({
  revision: 3,
  enabled,
  effectiveEnabled: enabled,
  expired: false,
  thresholdTokens: 150000,
  endsAt: 2000000000000,
  assignments: { t: { group: 'sealing' } },
  seed: 'frozen',
});
it('defaults off while watcher is paused, with a visible threshold and no write', async () => {
  fetcher.mockResolvedValue({ ok: true, json: async () => ({ study: null, available: true }) });
  const c = await render(false);
  expect(c.textContent).toContain('会话封存对照：关');
  expect(c.querySelector<HTMLButtonElement>('[role=switch]')?.disabled).toBe(true);
  expect(c.querySelector<HTMLInputElement>('input')?.value).toBe('150000');
  expect(fetcher.mock.calls.every(([, options]) => !options?.method)).toBe(true);
});
it('closing this arm while household watching is paused preserves the cohort and only writes its own API', async () => {
  let study = snapshot();
  const writes: unknown[] = [];
  fetcher.mockImplementation(async (path: string, options?: RequestInit) => {
    if (options?.method === 'PUT') {
      const body = JSON.parse(String(options.body));
      writes.push({ path, body });
      study = { ...study, revision: 4, enabled: false, effectiveEnabled: false };
    }
    return { ok: true, json: async () => ({ study, available: true }) };
  });
  const c = await render(false);
  const button = c.querySelector<HTMLButtonElement>('[role=switch]');
  expect(button?.disabled).toBe(false);
  await act(async () => button?.click());
  expect(button?.getAttribute('aria-checked')).toBe('false');
  expect(writes).toEqual([
    { path: '/api/watcher/session-sealing', body: { expectedRevision: 3, enabled: false, thresholdTokens: 150000 } },
  ]);
  expect(study.assignments).toEqual({ t: { group: 'sealing' } });
  expect(study.seed).toBe('frozen');
});
it('a lost response reads back the actual committed setting rather than claiming it stayed off', async () => {
  let study = snapshot(false);
  fetcher.mockImplementation(async (_path: string, options?: RequestInit) => {
    if (options?.method === 'PUT') {
      study = snapshot();
      throw new Error('response lost');
    }
    return { ok: true, json: async () => ({ study }) };
  });
  const c = await render();
  const control = c.querySelector<HTMLButtonElement>('[role=switch]');
  if (!control) throw new Error('Missing sealing settings control');
  await act(async () => control.click());
  expect(c.querySelector('[role=switch]')?.getAttribute('aria-checked')).toBe('true');
  expect(c.querySelector('[role=alert]')?.textContent).toContain('response lost');
});
it('expired and nonpersistent trials cannot be started by the settings control', async () => {
  for (const result of [
    { study: { ...snapshot(), expired: true, effectiveEnabled: false } },
    { study: null, available: false },
  ]) {
    fetcher.mockResolvedValue({ ok: true, json: async () => result });
    const c = await render();
    expect(c.querySelector<HTMLButtonElement>('[role=switch]')?.disabled).toBe(true);
  }
});
