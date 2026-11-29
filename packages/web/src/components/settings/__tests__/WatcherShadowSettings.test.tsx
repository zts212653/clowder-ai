// @vitest-environment jsdom
import { parseWatcherConfig } from '@cat-cafe/shared';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

const fetcher = vi.fn();
vi.mock('@/utils/api-client', () => ({ apiFetch: (...args: unknown[]) => fetcher(...args) }));

import { WatcherSettings } from '../WatcherSettings';

it('settings can turn the experiment off without touching household watching or losing assignments', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let study = {
    revision: 4,
    enabled: true,
    assignments: { held: { group: 'shadow', first: { caseId: 'kept' } }, normal: { group: 'normal' } },
  };
  const original = structuredClone(study.assignments);
  const writes: Array<{ path: string; body: Record<string, unknown> }> = [];
  fetcher.mockImplementation(async (path: string, options?: RequestInit) => {
    if (path === '/api/watcher/shadow-study') {
      if (options?.method === 'PUT') {
        const body = JSON.parse(String(options.body));
        writes.push({ path, body });
        study = { ...study, enabled: body.enabled, revision: study.revision + 1 };
      }
      return { ok: true, json: async () => ({ study }) };
    }
    if (path.startsWith('/api/watcher/daily')) return { ok: true, json: async () => ({ rows: [], hasMore: false }) };
    return {
      ok: true,
      json: async () => ({
        config: { ...parseWatcherConfig(undefined), enabled: true },
        quietLabels: [],
        availableLabels: [],
        members: [],
        rolloutEnabled: true,
      }),
    };
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<WatcherSettings />));
    const control = container.querySelector<HTMLButtonElement>('button[aria-label="收网实验"]');
    expect(control, container.innerHTML).not.toBeNull();
    expect(control?.getAttribute('aria-checked')).toBe('true');
    await act(async () => control?.click());
    expect(control?.getAttribute('aria-checked')).toBe('false');
    expect(writes).toEqual([{ path: '/api/watcher/shadow-study', body: { expectedRevision: 4, enabled: false } }]);
    expect(study.assignments).toEqual(original);
    expect(container.querySelector('[aria-label="守望猫总开关"]')?.getAttribute('aria-checked')).toBe('true');
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
