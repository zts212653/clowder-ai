/**
 * LegacyData epoch migration — top guidance banner (Task 4 Web loop).
 *
 * The repo does not ship @testing-library/react; component tests follow the existing createRoot + act +
 * data-testid convention (see anchored-menu.test.tsx / AppTooltip.test.tsx). `/api/boot/status` is read through
 * plain same-origin fetch (like BootStatusBanner), so that is mocked on globalThis.fetch; every
 * `/api/legacy-migration/*` request goes through apiFetch and is mocked via `@/utils/api-client`.
 */
import { readFileSync } from 'node:fs';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));

const { apiFetch } = await import('@/utils/api-client');
const { LegacyMigrationBanner } = await import('../legacy-migration/LegacyMigrationBanner');
const { resetLegacyMigrationForTests } = await import('../legacy-migration/legacy-migration-store');

const SOURCE_A = {
  id: 'legacy-a',
  epoch: '1',
  dismissed: false,
  roleCount: 3,
  threadCount: 5,
  lastModifiedAt: 1_700_000_000_000,
};
const IMPORTED_SOURCE = {
  ...SOURCE_A,
  importedCount: 4,
  imported: { roles: 2, threads: 2, messages: 0, memories: 0, phrases: 0, attachments: 0, total: 4 },
  lastImportAt: 1_700_000_100_000,
};

let container: HTMLDivElement;
let root: Root;
let rootMounted = false;
let fetchMock: ReturnType<typeof vi.fn>;
let bootResponse: unknown;
let bootFails: boolean;
let sourcesPayload: unknown;
let sourcesOk: boolean;
let startPayload: unknown;
let startOk: boolean;
let dismissPayload: unknown;
let dismissOk: boolean;

const apiFetchMock = vi.mocked(apiFetch);

function jsonResponse(payload: unknown, options: { ok?: boolean; status?: number } = {}): Response {
  const ok = options.ok ?? true;
  return {
    ok,
    status: options.status ?? (ok ? 200 : 500),
    json: async () => payload,
  } as unknown as Response;
}

function routeApi(path: string, init?: RequestInit): Response {
  const method = (init?.method ?? 'GET').toUpperCase();
  if (path === '/api/legacy-migration/sources' && method === 'GET') {
    return jsonResponse(sourcesPayload, { ok: sourcesOk });
  }
  if (path === '/api/legacy-migration/start-session' && method === 'POST') {
    return jsonResponse(startPayload, { ok: startOk });
  }
  if (path === '/api/legacy-migration/dismiss' && method === 'POST') {
    return jsonResponse(dismissPayload, { ok: dismissOk, status: dismissOk ? 200 : 500 });
  }
  return jsonResponse({ error: 'not found' }, { ok: false, status: 404 });
}

function callsTo(path: string, method = 'GET') {
  return apiFetchMock.mock.calls
    .map((call) => ({ path: call[0] as string, init: call[1] as RequestInit | undefined }))
    .filter((call) => call.path === path && (call.init?.method ?? 'GET').toUpperCase() === method);
}

function query<T extends HTMLElement = HTMLElement>(testId: string): T | null {
  return container.querySelector<T>(`[data-testid="${testId}"]`);
}

function get<T extends HTMLElement = HTMLElement>(testId: string): T {
  const element = query<T>(testId);
  if (element === null) throw new Error(`Missing [data-testid="${testId}"]`);
  return element;
}

async function drain(rounds = 10) {
  await act(async () => {
    for (let index = 0; index < rounds; index += 1) await Promise.resolve();
  });
}

async function settle(predicate: () => boolean, label: string) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (predicate()) return;
    await drain(6);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function renderBanner() {
  act(() => {
    root.render(<LegacyMigrationBanner />);
  });
}

async function click(element: HTMLElement) {
  await act(async () => {
    element.click();
    for (let index = 0; index < 16; index += 1) await Promise.resolve();
  });
}

async function unmount() {
  await act(async () => {
    root.unmount();
  });
  rootMounted = false;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetLegacyMigrationForTests();
  vi.clearAllMocks();
  window.history.replaceState({}, '', '/');

  bootFails = false;
  bootResponse = {
    status: 'ok',
    timestamp: 1,
    legacyStorage: { activeEpoch: '2', detected: true, sources: [SOURCE_A] },
  };
  sourcesPayload = { activeEpoch: '2', detected: true, sources: [SOURCE_A] };
  sourcesOk = true;
  startPayload = {
    threadId: 'thread-abc',
    title: '旧版数据迁移助手',
    catId: 'cat-1',
    sourceId: 'legacy-a',
    prompt: '请帮我迁移旧数据',
    dispatched: true,
  };
  startOk = true;
  dismissPayload = { ok: true, sourceId: 'legacy-a', dismissed: true };
  dismissOk = true;

  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === '/api/boot/status') {
      if (bootFails) throw new Error('offline');
      return jsonResponse(bootResponse);
    }
    throw new Error(`Unexpected plain fetch: ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);

  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => routeApi(path, init));

  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  rootMounted = true;
});

afterEach(() => {
  if (rootMounted) {
    act(() => root.unmount());
    rootMounted = false;
  }
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetLegacyMigrationForTests();
  window.history.replaceState({}, '', '/');
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

describe('LegacyMigrationBanner', () => {
  it('stays hidden when /api/boot/status has no legacyStorage block', async () => {
    bootResponse = { status: 'ok', timestamp: 1 };
    renderBanner();
    await drain(20);
    expect(query('legacy-migration-banner')).toBeNull();
    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it('stays hidden when legacyStorage.detected is false', async () => {
    bootResponse = { status: 'ok', timestamp: 1, legacyStorage: { activeEpoch: '2', detected: false, sources: [] } };
    renderBanner();
    await drain(20);
    expect(query('legacy-migration-banner')).toBeNull();
    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it('stays hidden when every legacy source was dismissed', async () => {
    const dismissed = [{ ...SOURCE_A, dismissed: true }];
    bootResponse = {
      status: 'ok',
      timestamp: 1,
      legacyStorage: { activeEpoch: '2', detected: true, sources: dismissed },
    };
    sourcesPayload = { activeEpoch: '2', detected: true, sources: dismissed };
    renderBanner();
    await settle(() => callsTo('/api/legacy-migration/sources').length >= 1, 'sources refresh');
    await drain(10);
    expect(query('legacy-migration-banner')).toBeNull();
  });

  it('hides gracefully when the boot status API is unavailable', async () => {
    bootFails = true;
    renderBanner();
    await drain(20);
    expect(query('legacy-migration-banner')).toBeNull();
    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it('shows warm guidance with the active Epoch, role/thread summary and accessible roles', async () => {
    renderBanner();
    await settle(() => query('legacy-migration-banner') !== null, 'guidance banner');

    const banner = get('legacy-migration-banner');
    expect(banner.getAttribute('role')).toBe('region');
    expect(banner.getAttribute('aria-label')).toBe('旧版数据迁移');
    expect(banner.dataset.mode).toBe('guidance');
    expect(banner.querySelector('[role="status"]')?.textContent).toContain(
      '已启用全新数据空间（Epoch v2），原有历史数据已安全封存（0 改动）',
    );
    expect(banner.textContent).toContain('旧版数据共 3 个角色、5 条对话，只读封存，迁移前不会改动。');
    expect(get('legacy-migration-primary').textContent).toBe('让默认助手帮我迁移旧数据');
    expect(get('legacy-migration-dismiss').textContent).toBe('稍后处理');
    expect(fetchMock).toHaveBeenCalledWith('/api/boot/status', expect.objectContaining({ method: 'GET' }));
  });

  it('falls back to the boot-status source summary when the sources endpoint is unavailable', async () => {
    sourcesOk = false;
    sourcesPayload = { error: 'not found' };
    renderBanner();
    await settle(() => query('legacy-migration-banner') !== null, 'guidance banner from boot status');
    await drain(10);
    expect(query('legacy-migration-banner')?.textContent).toContain('Epoch v2');
    expect(query('legacy-migration-banner')?.textContent).toContain('3 个角色、5 条对话');
  });

  it('posts start-session for the open source and navigates to the created thread via the app thread route', async () => {
    const routeChanges = vi.fn();
    window.addEventListener('catcafe:thread-route-change', routeChanges);
    try {
      renderBanner();
      await settle(() => query('legacy-migration-primary') !== null, 'guidance banner');
      await click(get('legacy-migration-primary'));
      await settle(() => window.location.pathname === '/thread/thread-abc', 'thread navigation');

      const calls = callsTo('/api/legacy-migration/start-session', 'POST');
      expect(calls).toHaveLength(1);
      expect(JSON.parse(String(calls[0].init?.body))).toEqual({ sourceId: 'legacy-a' });
      expect(window.location.pathname).toBe('/thread/thread-abc');
      expect(routeChanges).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('catcafe:thread-route-change', routeChanges);
    }
  });

  it('posts dismiss for the source and hides the bar after success', async () => {
    renderBanner();
    await settle(() => query('legacy-migration-dismiss') !== null, 'guidance banner');
    await click(get('legacy-migration-dismiss'));
    await settle(() => query('legacy-migration-banner') === null, 'banner hidden after dismiss');

    const calls = callsTo('/api/legacy-migration/dismiss', 'POST');
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ sourceId: 'legacy-a' });
  });

  it('keeps the bar and shows an inline alert when start-session fails', async () => {
    startOk = false;
    startPayload = { error: '迁移助手暂时不可用，请稍后再试。' };
    renderBanner();
    await settle(() => query('legacy-migration-primary') !== null, 'guidance banner');
    await click(get('legacy-migration-primary'));
    await settle(() => Boolean(query('legacy-migration-banner')?.querySelector('[role="alert"]')), 'inline alert');
    expect(query('legacy-migration-banner')?.textContent).toContain('迁移助手暂时不可用，请稍后再试。');
    expect(window.location.pathname).toBe('/');
  });

  it('polls sources every 5s and switches to the soft success state once imported counts appear', async () => {
    vi.useFakeTimers();
    renderBanner();
    await settle(() => query('legacy-migration-banner')?.dataset.mode === 'guidance', 'guidance banner');
    const initialSourceReads = callsTo('/api/legacy-migration/sources').length;
    expect(initialSourceReads).toBeGreaterThanOrEqual(1);

    sourcesPayload = {
      activeEpoch: '2',
      detected: true,
      sources: [IMPORTED_SOURCE],
    };
    await act(async () => {
      vi.advanceTimersByTime(5000);
      for (let index = 0; index < 16; index += 1) await Promise.resolve();
    });
    await settle(() => query('legacy-migration-banner')?.dataset.mode === 'success', 'success banner');

    expect(callsTo('/api/legacy-migration/sources').length).toBeGreaterThan(initialSourceReads);
    const banner = get('legacy-migration-banner');
    expect(banner.textContent).toContain('旧版数据已迁入新数据空间');
    expect(banner.textContent).toContain('已迁入 2 个角色、2 条对话；旧版封存仍然保留。');
    expect(query('legacy-migration-primary')).toBeNull();
    expect(get('legacy-migration-continue').textContent).toBe('继续补充迁移');
    expect(get('legacy-migration-success-close').getAttribute('aria-label')).toBe('关闭迁移成功提示');

    // 继续补充迁移 opens another migration session in the new thread.
    await click(get('legacy-migration-continue'));
    await settle(() => window.location.pathname === '/thread/thread-abc', 'thread navigation from continue');
    expect(callsTo('/api/legacy-migration/start-session', 'POST')).toHaveLength(1);
  });

  it('lets the success state be closed locally without dismissing the source', async () => {
    vi.useFakeTimers();
    sourcesPayload = { activeEpoch: '2', detected: true, sources: [IMPORTED_SOURCE] };
    renderBanner();
    await settle(() => query('legacy-migration-banner')?.dataset.mode === 'success', 'success banner');

    await click(get('legacy-migration-success-close'));
    expect(query('legacy-migration-banner')).toBeNull();
    expect(callsTo('/api/legacy-migration/dismiss', 'POST')).toHaveLength(0);
    // No further imports/polls reopen it once closed for this page session.
    await act(async () => {
      vi.advanceTimersByTime(5000);
      for (let index = 0; index < 16; index += 1) await Promise.resolve();
    });
    expect(query('legacy-migration-banner')).toBeNull();
  });

  it('is mounted in PdlAppHost around #app together with the archive card (one import + two JSX lines)', () => {
    const source = readFileSync('src/pdl/PdlAppHost.tsx', 'utf8');
    expect(source).toContain(
      "import { LegacyArchiveCard, LegacyMigrationBanner } from '@/components/legacy-migration';",
    );
    expect(source).toMatch(
      /<LegacyMigrationBanner \/>\s*<div id="app" hidden=\{startup === 'failed'\} \/>\s*<LegacyArchiveCard \/>/,
    );
  });

  it('clears the polling timer on unmount', async () => {
    vi.useFakeTimers();
    renderBanner();
    await settle(() => query('legacy-migration-banner') !== null, 'guidance banner');
    const readsBeforeUnmount = callsTo('/api/legacy-migration/sources').length;
    await unmount();
    await act(async () => {
      vi.advanceTimersByTime(15_000);
      for (let index = 0; index < 16; index += 1) await Promise.resolve();
    });
    expect(callsTo('/api/legacy-migration/sources').length).toBe(readsBeforeUnmount);
  });
});
