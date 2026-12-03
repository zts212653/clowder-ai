// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sidebar = '/api/threads?view=sidebar&scope=startup';

describe('same-owner HTTP recovery for a scoped sidebar read', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('location', { hostname: 'localhost', port: '3001', protocol: 'http:' });
  });
  afterEach(() => vi.unstubAllGlobals());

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
    const { apiFetch, ensureApiSession, refreshApiSession } = await import('../api-client');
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
      await refreshApiSession();
      expect(apiSessionIdentity.getSnapshot()).toBe(owner);
      expect(recovered).toHaveBeenCalledOnce();
      await apiFetch('/api/cats');
      expect(sessions).toBe(2);
      expect(recovered).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener(API_HTTP_RECOVERED, recovered);
    }
  });

  it('uses a confirmed HTTP session refresh without socket success and never reports a different owner as recovery', async () => {
    let userId = 'alice';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ userId })),
    );
    const { ensureApiSession, refreshApiSession } = await import('../api-client');
    const { API_HTTP_RECOVERED, apiSessionIdentity } = await import('../api-session-identity');
    const recovered = vi.fn();
    window.addEventListener(API_HTTP_RECOVERED, recovered);
    try {
      await ensureApiSession();
      expect(recovered).not.toHaveBeenCalled();
      const owner = apiSessionIdentity.getSnapshot();
      await refreshApiSession();
      expect(recovered).toHaveBeenCalledOnce();
      expect(apiSessionIdentity.getSnapshot()).toBe(owner);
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
