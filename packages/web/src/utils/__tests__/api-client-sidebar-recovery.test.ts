// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sidebar = '/api/threads?view=sidebar&scope=startup';

describe('same-owner HTTP recovery for a scoped sidebar read', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('location', { hostname: 'localhost', port: '3001', protocol: 'http:' });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('confirms transport recovery after an owner-scoped routing preview POST', async () => {
    let sessions = 0;
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/api/session')) {
        sessions++;
        return Response.json({ userId: 'alice', csrfToken: 'token' });
      }
      if (url.endsWith('/api/routing/preview')) throw new TypeError('offline');
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetch);
    const { apiFetch, ensureApiSession } = await import('../api-client');
    const { apiSessionIdentity, API_HTTP_RECOVERED } = await import('../api-session-identity');
    await ensureApiSession();
    const sessionIdentity = apiSessionIdentity.getSnapshot();
    const recovered = vi.fn();
    window.addEventListener(API_HTTP_RECOVERED, recovered);
    try {
      await expect(apiFetch('/api/routing/preview', { method: 'POST' }, { sessionIdentity })).rejects.toThrow();
      await apiFetch('/api/cats');
      await vi.waitFor(() => expect(recovered).toHaveBeenCalledOnce());
      expect(sessions).toBe(2);
      expect(fetch.mock.calls.filter(([url]) => url.endsWith('/api/routing/preview'))).toHaveLength(1);
    } finally {
      window.removeEventListener(API_HTTP_RECOVERED, recovered);
    }
  });

  it.each([503, 'TimeoutError'])('confirms the current owner once after sidebar failure %s', async (failure) => {
    let sessions = 0;
    let confirm!: (value: Response) => void;
    const laterSession = new Promise<Response>((resolve) => {
      confirm = resolve;
    });
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/api/session')) return ++sessions === 1 ? Response.json({ userId: 'alice' }) : laterSession;
      if (url.endsWith(sidebar)) {
        if (typeof failure === 'number') return Response.json({}, { status: failure });
        throw Object.assign(new Error('sidebar timed out'), { name: failure });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetch);
    const { apiFetch, ensureApiSession } = await import('../api-client');
    const { API_HTTP_RECOVERED, apiSessionIdentity } = await import('../api-session-identity');
    const recovered = vi.fn();
    window.addEventListener(API_HTTP_RECOVERED, recovered);
    try {
      await ensureApiSession();
      const owner = apiSessionIdentity.getSnapshot();
      const failed = apiFetch(sidebar, undefined, { sessionIdentity: owner });
      if (typeof failure === 'number') await expect(failed).resolves.toMatchObject({ status: failure });
      else await expect(failed).rejects.toMatchObject({ name: failure });

      await apiFetch('/api/health');
      expect(sessions).toBe(1);
      expect(recovered).not.toHaveBeenCalled();

      await Promise.all([apiFetch('/api/cats'), apiFetch('/api/config/thread-attention')]);
      expect(sessions).toBe(2);
      expect(recovered).not.toHaveBeenCalled();
      confirm(Response.json({ userId: 'alice' }));
      await vi.waitFor(() => expect(recovered).toHaveBeenCalledOnce());
      expect(apiSessionIdentity.getSnapshot()).toBe(owner);
      expect(recovered).toHaveBeenCalledOnce();
      await apiFetch('/api/cats');
      expect(sessions).toBe(2);
      expect(recovered).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener(API_HTTP_RECOVERED, recovered);
    }
  });

  it('keeps existing owner and CSRF for unrelated requests during and after a failed recovery confirmation', async () => {
    let sessions = 0;
    let complete!: (response: Response) => void;
    let recover!: (response: Response) => void;
    const confirmation = new Promise<Response>((resolve) => {
      complete = resolve;
    });
    const nextConfirmation = new Promise<Response>((resolve) => {
      recover = resolve;
    });
    const csrfHeaders: Array<string | null> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/api/session')) {
          sessions += 1;
          if (sessions === 1) return Response.json({ userId: 'alice', csrfToken: 'alive-token' });
          return sessions === 2 ? confirmation : nextConfirmation;
        }
        if (url.endsWith(sidebar)) return Response.json({}, { status: 503 });
        csrfHeaders.push(new Headers(init?.headers).get('x-csrf-token'));
        return Response.json({});
      }),
    );
    const { apiFetch, ensureApiSession } = await import('../api-client');
    const { apiSessionIdentity, API_HTTP_RECOVERED } = await import('../api-session-identity');
    const recovered = vi.fn();
    window.addEventListener(API_HTTP_RECOVERED, recovered);
    try {
      await ensureApiSession();
      const owner = apiSessionIdentity.getSnapshot();
      await apiFetch(sidebar, undefined, { sessionIdentity: owner });
      await apiFetch('/api/cats');
      expect(sessions).toBe(2);
      await apiFetch('/api/config/thread-attention');
      await apiFetch('/api/preferences', { method: 'POST' });
      complete(Response.json({}, { status: 503 }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      await apiFetch('/api/preferences', { method: 'POST' });
      await Promise.all([apiFetch('/api/cats'), apiFetch('/api/config/thread-attention')]);
      expect(csrfHeaders).toEqual([null, null, 'alive-token', 'alive-token', null, null]);
      expect(apiSessionIdentity.getSnapshot()).toBe(owner);
      expect(recovered).not.toHaveBeenCalled();
      expect(sessions).toBe(3);
      recover(Response.json({ userId: 'alice' }));
      await vi.waitFor(() => expect(recovered).toHaveBeenCalledOnce());
      await apiFetch('/api/cats');
      expect(sessions).toBe(3);
    } finally {
      window.removeEventListener(API_HTTP_RECOVERED, recovered);
    }
  });

  it('lets a foreground refresh follow a pending confirmation and ignores the older recovery response', async () => {
    let sessions = 0;
    let complete!: (response: Response) => void;
    const confirmation = new Promise<Response>((resolve) => {
      complete = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/api/session')) {
          sessions += 1;
          if (sessions === 2) return confirmation;
          return Response.json({ userId: sessions === 1 ? 'alice' : 'bob' });
        }
        return Response.json({}, { status: url.endsWith(sidebar) ? 503 : 200 });
      }),
    );
    const { apiFetch, ensureApiSession, refreshApiSession } = await import('../api-client');
    const { apiSessionIdentity, API_HTTP_RECOVERED } = await import('../api-session-identity');
    const recovered = vi.fn();
    window.addEventListener(API_HTTP_RECOVERED, recovered);
    try {
      await ensureApiSession();
      await apiFetch(sidebar, undefined, { sessionIdentity: apiSessionIdentity.getSnapshot() });
      await apiFetch('/api/cats');
      expect(sessions).toBe(2);
      const refreshing = refreshApiSession();
      await Promise.resolve();
      expect(sessions).toBe(2);
      complete(Response.json({ userId: 'alice' }));
      await refreshing;
      expect(sessions).toBe(3);
      expect(apiSessionIdentity.getSnapshot().ownerUserId).toBe('bob');
      expect(recovered).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(API_HTTP_RECOVERED, recovered);
    }
  });

  it('only reports an interrupted sidebar recovery on a same-owner HTTP session refresh', async () => {
    let userId = 'alice';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => Response.json({ userId }, { status: url.endsWith(sidebar) ? 503 : 200 })),
    );
    const { apiFetch, ensureApiSession, refreshApiSession } = await import('../api-client');
    const { API_HTTP_RECOVERED, apiSessionIdentity } = await import('../api-session-identity');
    const recovered = vi.fn();
    window.addEventListener(API_HTTP_RECOVERED, recovered);
    try {
      await ensureApiSession();
      await refreshApiSession();
      expect(recovered).not.toHaveBeenCalled();
      const owner = apiSessionIdentity.getSnapshot();
      await apiFetch(sidebar, undefined, { sessionIdentity: owner });
      await refreshApiSession();
      expect(recovered).toHaveBeenCalledOnce();
      expect(apiSessionIdentity.getSnapshot()).toBe(owner);
      await refreshApiSession();
      expect(recovered).toHaveBeenCalledOnce();
      await apiFetch(sidebar, undefined, { sessionIdentity: owner });
      userId = 'bob';
      await refreshApiSession();
      expect(recovered).toHaveBeenCalledOnce();
      expect(apiSessionIdentity.getSnapshot().ownerUserId).toBe('bob');
    } finally {
      window.removeEventListener(API_HTTP_RECOVERED, recovered);
    }
  });

  it('does not repeat an expired owner-bound GET under the refreshed account', async () => {
    let userId = 'alice';
    const reads = vi.fn(() => new Response(null, { status: 401 }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => (url.endsWith('/api/session') ? Response.json({ userId }) : reads())),
    );
    const { apiFetch, ensureApiSession } = await import('../api-client');
    const { apiSessionIdentity } = await import('../api-session-identity');
    await ensureApiSession();
    const owner = apiSessionIdentity.getSnapshot();
    userId = 'bob';
    await expect(
      apiFetch(sidebar, undefined, { sessionIdentity: owner, ifNoneMatch: 'alice-etag' }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(reads).toHaveBeenCalledOnce();
    expect(apiSessionIdentity.getSnapshot().ownerUserId).toBe('bob');
  });

  it('does not join or invalidate a new account when an older physical GET finishes with 401', async () => {
    let oldResponse!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      oldResponse = resolve;
    });
    const reads = vi
      .fn()
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(Response.json({ threads: ['bob'] }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => (url.endsWith('/api/session') ? Response.json({ userId: 'alice' }) : reads())),
    );
    const { apiFetch, ensureApiSession } = await import('../api-client');
    const { apiSessionIdentity, observeApiSessionOwner } = await import('../api-session-identity');
    await ensureApiSession();
    const expired = apiFetch(sidebar, undefined, { sessionIdentity: apiSessionIdentity.getSnapshot() });
    await vi.waitFor(() => expect(reads).toHaveBeenCalledOnce());
    observeApiSessionOwner('bob');
    const current = await apiFetch(sidebar, undefined, { sessionIdentity: apiSessionIdentity.getSnapshot() });
    expect(await current.json()).toEqual({ threads: ['bob'] });
    oldResponse(new Response(null, { status: 401 }));
    await expect(expired).rejects.toMatchObject({ name: 'AbortError' });
    expect(apiSessionIdentity.getSnapshot().ownerUserId).toBe('bob');
    expect(reads).toHaveBeenCalledTimes(2);
  });
});
