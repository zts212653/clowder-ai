/**
 * LegacyData epoch migration — sidebar archive card + `数据与迁移` panel (Task 4 Web loop).
 * Same test convention as LegacyMigrationBanner.test.tsx: createRoot + act + data-testid, plain fetch mocked for
 * `/api/boot/status`, apiFetch mocked for `/api/legacy-migration/*`.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));

const { apiFetch } = await import('@/utils/api-client');
const { LegacyMigrationBanner } = await import('../legacy-migration/LegacyMigrationBanner');
const { LegacyArchiveCard } = await import('../legacy-migration/LegacyArchiveCard');
const { resetLegacyMigrationForTests } = await import('../legacy-migration/legacy-migration-store');

const SOURCE_A = {
  id: 'legacy-a',
  epoch: '1',
  dismissed: false,
  roleCount: 3,
  threadCount: 5,
  lastModifiedAt: 1_700_000_000_000,
};

const SCAN_PAYLOAD = {
  generatedAt: 1_700_000_200_000,
  activeEpoch: '2',
  availableModels: ['claude-sonnet', 'gpt-4o'],
  sources: [
    {
      id: 'legacy-a',
      epoch: '1',
      roles: [
        {
          legacyId: 'old-1',
          name: '橘猫',
          legacyModel: 'claude-2.1',
          recommendedModel: 'claude-sonnet',
          mappingReason: '旧模型已下线',
          modelAvailable: false,
        },
        { legacyId: 'old-2', name: '布偶', legacyModel: 'gpt-4o', recommendedModel: 'gpt-4o', modelAvailable: true },
      ],
      threads: [
        { id: 'legacy-thread-1', title: '旧版聊天一', messageCount: 4 },
        { id: 'legacy-thread-2', title: '旧版聊天二', messageCount: 2 },
      ],
      diagnostics: {
        warnings: ['有一条草稿无法解析'],
        skippedRecords: [{ kind: 'message', id: 'm-broken', reason: 'bad json' }],
      },
      excluded: ['旧插件库存', '运行态锁', '旧日志'],
    },
  ],
};

let container: HTMLDivElement;
let root: Root;
let rootMounted = false;
let bootResponse: unknown;
let sourcesPayload: unknown;
let startPayload: unknown;
let startOk: boolean;
let dismissOk: boolean;
let scanPayload: unknown;
let scanOk: boolean;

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
  if (path === '/api/legacy-migration/sources' && method === 'GET') return jsonResponse(sourcesPayload);
  if (path === '/api/legacy-migration/start-session' && method === 'POST') {
    return jsonResponse(startPayload, { ok: startOk });
  }
  if (path === '/api/legacy-migration/dismiss' && method === 'POST') {
    return jsonResponse(dismissOk ? { ok: true, sourceId: 'legacy-a', dismissed: true } : { error: '暂时无法记录' }, {
      ok: dismissOk,
      status: dismissOk ? 200 : 500,
    });
  }
  if (path === '/api/legacy-migration/scan' && method === 'POST') {
    return jsonResponse(scanPayload, { ok: scanOk, status: scanOk ? 200 : 500 });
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

function renderBoth() {
  act(() => {
    root.render(
      <>
        <LegacyMigrationBanner />
        <LegacyArchiveCard />
      </>,
    );
  });
}

async function click(element: HTMLElement) {
  await act(async () => {
    element.click();
    for (let index = 0; index < 16; index += 1) await Promise.resolve();
  });
}

async function openPanel() {
  renderBoth();
  await settle(() => query('legacy-archive-card') !== null, 'archive card');
  await click(get('legacy-archive-card'));
  await settle(() => query('legacy-migration-panel') !== null, 'migration panel');
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetLegacyMigrationForTests();
  vi.clearAllMocks();
  window.history.replaceState({}, '', '/');

  bootResponse = {
    status: 'ok',
    timestamp: 1,
    legacyStorage: { activeEpoch: '2', detected: true, sources: [SOURCE_A] },
  };
  sourcesPayload = { activeEpoch: '2', detected: true, sources: [SOURCE_A] };
  startPayload = {
    threadId: 'thread-abc',
    title: '旧版数据迁移助手',
    catId: 'cat-1',
    sourceId: 'legacy-a',
    prompt: '请帮我迁移旧数据',
    dispatched: true,
  };
  startOk = true;
  dismissOk = true;
  scanPayload = SCAN_PAYLOAD;
  scanOk = true;

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === '/api/boot/status') return jsonResponse(bootResponse);
      throw new Error(`Unexpected plain fetch: ${url}`);
    }),
  );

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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetLegacyMigrationForTests();
  window.history.replaceState({}, '', '/');
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

describe('LegacyArchiveCard + 数据与迁移 panel', () => {
  it('shows neither the card nor the panel when there is no legacyStorage', async () => {
    bootResponse = { status: 'ok', timestamp: 1 };
    renderBoth();
    await drain(20);
    expect(query('legacy-archive-card')).toBeNull();
    expect(query('legacy-migration-panel')).toBeNull();
    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it('shows the low-distraction card and opens the 数据与迁移 dialog with source details', async () => {
    await openPanel();
    expect(get('legacy-archive-card').textContent).toContain('已封存的旧版数据 · 只读');
    expect(get('legacy-archive-card').textContent).toContain('设置 · 数据与迁移');
    expect(get('legacy-archive-card').getAttribute('aria-haspopup')).toBe('dialog');
    expect(get('legacy-archive-card').getAttribute('aria-expanded')).toBe('true');

    const panel = get('legacy-migration-panel');
    expect(panel.getAttribute('role')).toBe('dialog');
    expect(panel.getAttribute('aria-modal')).toBe('true');
    const labelledBy = panel.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy ?? '')?.textContent).toBe('数据与迁移');

    const source = get('legacy-source-legacy-a');
    expect(source.textContent).toContain('Epoch v1');
    expect(source.textContent).toContain('旧版角色 3 个 · 旧版对话 5 条');
    expect(source.textContent).toContain('上次修改 2023-11-');
    expect(source.textContent).toContain('只读封存');
    expect(panel.textContent).toContain('旧版数据保持只读封存');
    expect(panel.textContent).toContain('旧版数据不会被修改或删除');
    expect(source.querySelector('button')?.textContent).toBe('让默认助手帮我迁移旧数据');
    expect(get('legacy-source-scan-legacy-a').textContent).toBe('重新扫描');
    expect(get('legacy-source-dismiss-legacy-a').textContent).toBe('稍后处理');
  });

  it('closes the dialog from the close button, restores focus and leaves the always-available card', async () => {
    renderBoth();
    await settle(() => query('legacy-archive-card') !== null, 'archive card');
    const card = get<HTMLButtonElement>('legacy-archive-card');
    card.focus();
    await click(card);
    await settle(() => query('legacy-migration-panel') !== null, 'migration panel');

    await click(get('legacy-panel-close'));
    expect(query('legacy-migration-panel')).toBeNull();
    expect(query('legacy-archive-card')).not.toBeNull();
    expect(document.activeElement).toBe(card);
  });

  it('closes the dialog on Escape and on backdrop click', async () => {
    await openPanel();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(query('legacy-migration-panel')).toBeNull();

    await click(get('legacy-archive-card'));
    await settle(() => query('legacy-migration-panel') !== null, 'migration panel reopened');
    await click(get('legacy-migration-panel-backdrop'));
    expect(query('legacy-migration-panel')).toBeNull();
  });

  it('keeps the card when dismissed so the settings entry can be reopened, while the banner stays hidden', async () => {
    const dismissed = [{ ...SOURCE_A, dismissed: true }];
    bootResponse = {
      status: 'ok',
      timestamp: 1,
      legacyStorage: { activeEpoch: '2', detected: true, sources: dismissed },
    };
    sourcesPayload = { activeEpoch: '2', detected: true, sources: dismissed };
    renderBoth();
    await settle(() => query('legacy-archive-card') !== null, 'archive card');
    await drain(10);
    expect(query('legacy-migration-banner')).toBeNull();
    expect(query('legacy-archive-card')).not.toBeNull();

    await click(get('legacy-archive-card'));
    await settle(() => query('legacy-migration-panel') !== null, 'migration panel');
    const source = get('legacy-source-legacy-a');
    expect(source.textContent).toContain('已稍后处理');
    expect(query('legacy-source-dismiss-legacy-a')).toBeNull();
    expect(query('legacy-source-migrate-legacy-a')).not.toBeNull();
  });

  it('re-scans a source and shows the read-only role/mapping/thread summary', async () => {
    await openPanel();
    await click(get('legacy-source-scan-legacy-a'));
    await settle(() => query('legacy-scan-legacy-a') !== null, 'scan summary');

    const calls = callsTo('/api/legacy-migration/scan', 'POST');
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ sourceId: 'legacy-a' });

    const summary = get('legacy-scan-legacy-a');
    expect(summary.textContent).toContain('扫描摘要（只读）：角色 2 个 · 对话 2 条');
    expect(summary.textContent).toContain('橘猫');
    expect(summary.textContent).toContain('claude-2.1 → claude-sonnet（原模型不可用）');
    expect(summary.textContent).toContain('旧模型已下线');
    expect(summary.textContent).toContain('布偶');
    expect(summary.textContent).toContain('gpt-4o → gpt-4o');
    expect(summary.textContent).toContain('旧版聊天一');
    expect(summary.textContent).toContain('4 条消息');
    expect(summary.textContent).toContain('未读取（保持原样）：旧插件库存、运行态锁、旧日志');
    expect(summary.textContent).toContain('有一条草稿无法解析');
    expect(summary.textContent).toContain('已跳过 1 条无法读取的旧记录');
  });

  it('shows an inline alert when a re-scan fails', async () => {
    scanOk = false;
    scanPayload = { error: '扫描暂时不可用' };
    await openPanel();
    await click(get('legacy-source-scan-legacy-a'));
    await settle(() => get('legacy-source-legacy-a').querySelector('[role="alert"]') !== null, 'scan error alert');
    expect(get('legacy-source-legacy-a').textContent).toContain('扫描暂时不可用');
    expect(query('legacy-scan-legacy-a')).toBeNull();
  });

  it('dismisses a source from the panel, hides the banner and marks it 已稍后处理', async () => {
    await openPanel();
    expect(query('legacy-migration-banner')).not.toBeNull();

    await click(get('legacy-source-dismiss-legacy-a'));
    await settle(() => query('legacy-migration-banner') === null, 'banner hidden after panel dismiss');

    const calls = callsTo('/api/legacy-migration/dismiss', 'POST');
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ sourceId: 'legacy-a' });
    expect(query('legacy-source-dismiss-legacy-a')).toBeNull();
    expect(get('legacy-source-legacy-a').textContent).toContain('已稍后处理');
    expect(query('legacy-migration-panel')).not.toBeNull();
    expect(query('legacy-archive-card')).not.toBeNull();
  });

  it('starts the assistant from the panel, navigates to the created thread and closes the dialog', async () => {
    await openPanel();
    await click(get('legacy-source-migrate-legacy-a'));
    await settle(() => window.location.pathname === '/thread/thread-abc', 'thread navigation from panel');

    const calls = callsTo('/api/legacy-migration/start-session', 'POST');
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ sourceId: 'legacy-a' });
    expect(query('legacy-migration-panel')).toBeNull();
    expect(query('legacy-archive-card')).not.toBeNull();
  });

  it('shows the 已迁入 state in the panel for a source with import counters', async () => {
    const imported = {
      ...SOURCE_A,
      importedCount: 3,
      imported: { roles: 1, threads: 2, messages: 0, memories: 0, phrases: 0, attachments: 0, total: 3 },
      lastImportAt: 1_700_000_100_000,
    };
    bootResponse = {
      status: 'ok',
      timestamp: 1,
      legacyStorage: { activeEpoch: '2', detected: true, sources: [imported] },
    };
    sourcesPayload = { activeEpoch: '2', detected: true, sources: [imported] };
    await openPanel();
    expect(get('legacy-source-legacy-a').textContent).toContain('已迁入');
    expect(get('legacy-source-imported-legacy-a').textContent).toContain(
      '已迁入 1 个角色、2 条对话，旧版封存仍然保留。',
    );
  });
});
