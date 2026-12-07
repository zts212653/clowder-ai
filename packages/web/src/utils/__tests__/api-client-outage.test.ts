import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('API outage notification lifecycle (#1881)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.stubGlobal('location', { hostname: 'localhost', port: '5102', protocol: 'http:' });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    { request: '/api/plugin-manager/pdl', expires: '/api/plugin-manager/pdl', toastCount: 0 },
    { request: '/api/artifacts?limit=3&view=recent-works', expires: '/api/artifacts', toastCount: 0 },
    { request: '/api/memory/recall?days=0&threadId=fixture&limit=100', expires: '/api/memory/recall', toastCount: 0 },
    { request: '/api/artifacts?view=other', expires: '/api/artifacts', toastCount: 1 },
    { request: '/api/threads?view=sidebar&scope=startup', expires: '/api/threads', toastCount: 1 },
    { request: '/api/health', expires: '/api/health', toastCount: 1 },
    { request: '/api/plugin-manager/pdl', expires: '/api/session', toastCount: 1 },
  ])('scopes the $expires deadline notice when reading $request', async ({ request, expires, toastCount }) => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (url) => {
        if (new URL(String(url)).pathname === expires) return new Promise(() => {});
        return Response.json({ userId: 'default-user' });
      }),
    );
    const { apiFetch } = await import('../api-client');
    const { useToastStore } = await import('../../stores/toastStore');
    const rejected = expect(apiFetch(request)).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(expires === '/api/session' ? 10_000 : 30_000);
    await rejected;
    expect(useToastStore.getState().toasts.filter((toast) => toast.title === '后端连接异常')).toHaveLength(toastCount);
  });

  it('reports a real network failure on an independently handled read', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (url) => {
        if (String(url).endsWith('/api/session')) return Response.json({ userId: 'default-user' });
        throw new TypeError('offline');
      }),
    );
    const { apiFetch } = await import('../api-client');
    const { useToastStore } = await import('../../stores/toastStore');
    await expect(apiFetch('/api/artifacts?view=recent-works&limit=3')).rejects.toThrow('offline');
    expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ title: '后端连接异常' })]);
  });

  it('updates a read failure notice when a write response also goes missing', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith('/api/session')) return Response.json({ userId: 'default-user' });
      return new Promise(() => {});
    });
    vi.stubGlobal('fetch', fetchMock);
    const { apiFetch } = await import('../api-client');
    const { useToastStore } = await import('../../stores/toastStore');

    const read = expect(apiFetch('/api/threads?view=sidebar&scope=startup')).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await read;
    const first = useToastStore.getState().toasts[0];
    expect(first.message).toBe('暂时未能读取数据，请检查服务并重试。');

    const write = expect(apiFetch('/api/messages', { method: 'POST', body: '{}' })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await write;
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ id: first.id, message: '未能取得后端响应，请检查服务并刷新确认操作结果。' }),
    ]);
  });

  it('keeps one notice for a prolonged outage, including after the reader holds it open', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => {
        throw new TypeError('offline');
      }),
    );
    const { apiFetch } = await import('../api-client');
    const { useToastStore } = await import('../../stores/toastStore');

    await expect(apiFetch('/api/threads/t/active-pane')).rejects.toThrow('offline');
    const first = useToastStore.getState().toasts[0];
    useToastStore.getState().disableAutoDismiss(first.id);

    await Array.from({ length: 12 }).reduce(async (previous) => {
      await previous;
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(apiFetch('/api/concierge/desktop')).rejects.toThrow('offline');
    }, Promise.resolve());
    expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ id: first.id })]);
    expect(first.duration).toBe(0);
  });

  it.each([
    { method: 'POST', path: '/api/concierge/home/clients/11111111-1111-4111-8111-111111111111' },
    { method: 'PATCH', path: '/api/concierge/home/clients/11111111-1111-4111-8111-111111111111' },
    { method: 'DELETE', path: '/api/concierge/home/clients' },
    { method: 'DELETE', path: '/api/threads/11111111-1111-4111-8111-111111111111' },
  ])('still reports unknown write outcome for $method $path', async ({ method, path }) => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (url) => {
        if (String(url).endsWith('/api/session')) return Response.json({ userId: 'default-user' });
        throw new TypeError('offline');
      }),
    );
    const { apiFetch } = await import('../api-client');
    const { useToastStore } = await import('../../stores/toastStore');
    await expect(apiFetch(path, { method })).rejects.toThrow('offline');
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ message: '未能取得后端响应，请检查服务并刷新确认操作结果。' }),
    ]);
  });

  it('honors dismissal until a successful request ends the outage, then permits a new notice', async () => {
    let offline = true;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => {
        if (offline) throw new TypeError('offline');
        return Response.json({});
      }),
    );
    const { apiFetch } = await import('../api-client');
    const { useToastStore } = await import('../../stores/toastStore');

    await expect(apiFetch('/api/threads')).rejects.toThrow('offline');
    const first = useToastStore.getState().toasts[0];
    useToastStore.getState().removeToast(first.id);
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(apiFetch('/api/threads')).rejects.toThrow('offline');
    expect(useToastStore.getState().toasts).toEqual([]);

    offline = false;
    await expect(apiFetch('/api/threads')).resolves.toMatchObject({ status: 200 });
    offline = true;
    await expect(apiFetch('/api/threads')).rejects.toThrow('offline');
    expect(useToastStore.getState().toasts).toHaveLength(1);
    expect(useToastStore.getState().toasts[0].id).not.toBe(first.id);
  });

  it('retains an unread outage notice when ten unrelated notifications arrive', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => {
        throw new TypeError('offline');
      }),
    );
    const { apiFetch } = await import('../api-client');
    const { useToastStore } = await import('../../stores/toastStore');
    await expect(apiFetch('/api/threads')).rejects.toThrow('offline');
    const first = useToastStore.getState().toasts[0];
    Array.from({ length: 12 }, (_, index) =>
      useToastStore.getState().addToast({
        type: 'info',
        title: `Other ${index}`,
        message: 'Unrelated notification',
        duration: 5_000,
      }),
    );
    const notices = useToastStore.getState().toasts;
    expect(notices.find((toast) => toast.id === first.id)).toBeDefined();
    expect(notices.filter((toast) => toast.id !== first.id)).toHaveLength(10);
  });

  it('does not interrupt a connection notice that the user explicitly opened for reading', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new TypeError('offline');
    });
    vi.stubGlobal('fetch', fetchMock);
    const { apiFetch } = await import('../api-client');
    const { useToastStore } = await import('../../stores/toastStore');
    await expect(apiFetch('/api/threads')).rejects.toThrow('offline');
    const first = useToastStore.getState().toasts[0];
    useToastStore.getState().disableAutoDismiss(first.id);
    fetchMock.mockImplementation(async () => Response.json({}));
    await apiFetch('/api/threads');
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ id: first.id, manualDismissOnly: true, title: '后端连接已恢复', type: 'info' }),
    ]);
    fetchMock.mockImplementation(async () => {
      throw new TypeError('offline again');
    });
    await expect(apiFetch('/api/threads')).rejects.toThrow('offline again');
    const notices = useToastStore.getState().toasts;
    expect(notices).toHaveLength(2);
    expect(notices.filter((toast) => toast.title === '后端连接异常')).toHaveLength(1);
  });

  it('clears only the connection notice on successful recovery, preserving user-held notifications', async () => {
    let offline = true;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => {
        if (offline) throw new TypeError('offline');
        return Response.json({});
      }),
    );
    const { apiFetch } = await import('../api-client');
    const { useToastStore } = await import('../../stores/toastStore');
    const held = useToastStore.getState().addToast({ type: 'info', title: 'Reading', message: 'Keep me', duration: 0 });
    useToastStore.getState().disableAutoDismiss(held);
    await expect(apiFetch('/api/threads')).rejects.toThrow('offline');

    offline = false;
    await apiFetch('/api/threads');
    expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ id: held })]);
  });

  it('keeps caller aborts separate from connection recovery and clears the notice on an HTTP 503 response', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new TypeError('offline');
    });
    vi.stubGlobal('fetch', fetchMock);
    const { apiFetch } = await import('../api-client');
    const { useToastStore } = await import('../../stores/toastStore');
    await expect(apiFetch('/api/threads')).rejects.toThrow('offline');
    const first = useToastStore.getState().toasts[0];

    const controller = new AbortController();
    controller.abort();
    await expect(apiFetch('/api/threads', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ id: first.id })]);
    fetchMock.mockImplementation(async (url) =>
      Response.json({}, { status: String(url).endsWith('/api/session') ? 200 : 503 }),
    );
    await expect(apiFetch('/api/threads')).resolves.toMatchObject({ status: 503 });
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('keeps diagnostics-only success separate from recovery, and accepts a successful conditional GET', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new TypeError('offline');
    });
    vi.stubGlobal('fetch', fetchMock);
    const { apiFetch, sendMemberSaveDiagnostics } = await import('../api-client');
    const { useToastStore } = await import('../../stores/toastStore');
    await expect(apiFetch('/api/threads')).rejects.toThrow('offline');
    const first = useToastStore.getState().toasts[0];
    fetchMock.mockImplementation(async () => Response.json({}));
    await sendMemberSaveDiagnostics({ method: 'POST' });
    expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ id: first.id })]);

    fetchMock.mockImplementation(async () => new Response(null, { status: 304 }));
    await apiFetch('/api/threads', undefined, { ifNoneMatch: 'fixture' });
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('suppresses the connection notice for reads and mutations that opt out', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => {
        throw new TypeError('offline');
      }),
    );
    const { apiFetch } = await import('../api-client');
    const { useToastStore } = await import('../../stores/toastStore');

    await expect(
      apiFetch(
        '/api/plugins/official.quick-phrases/phrases',
        { method: 'POST', body: '{"id":"saved"}' },
        { notifyFailure: false },
      ),
    ).rejects.toThrow('offline');
    expect(useToastStore.getState().toasts).toEqual([]);

    await expect(
      apiFetch('/api/plugin-manager/pdl/official.quick-phrases/index', undefined, { notifyFailure: false }),
    ).rejects.toThrow('offline');
    expect(useToastStore.getState().toasts).toEqual([]);

    await expect(apiFetch('/api/threads', { method: 'POST', body: '{}' })).rejects.toThrow('offline');
    expect(useToastStore.getState().toasts).toHaveLength(1);
  });
});
