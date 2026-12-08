import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

describe('HTTP authority before a physical Socket handshake', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('location', { hostname: 'localhost', port: '3001', protocol: 'http:' });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shares the existing session capability read and clears it when a reconnected Host omits it', async () => {
    let sessionCalls = 0;
    const fetch = vi.fn(async (url: string) =>
      url.endsWith('/api/session') && ++sessionCalls === 1
        ? Response.json({ capabilities: { memberRuntimeDiscovery: 'native' } })
        : Response.json({}),
    );
    vi.stubGlobal('fetch', fetch);
    const { apiFetch, readApiSessionCapability, refreshApiSession } = await import('../api-client');
    const [, discovery] = await Promise.all([
      apiFetch('/api/agent-providers'),
      readApiSessionCapability('memberRuntimeDiscovery'),
    ]);
    expect(discovery).toBe('native');
    expect(sessionCalls).toBe(1);

    await refreshApiSession();
    expect(await readApiSessionCapability('memberRuntimeDiscovery')).toBeUndefined();
    expect(sessionCalls).toBe(2);
  });

  it('coalesces concurrent reconnects and holds API reads behind the fresh cookie', async () => {
    const fresh = deferred<Response>();
    let sessionCalls = 0;
    const fetch = vi.fn((url: string) => {
      if (url.endsWith('/api/session'))
        return ++sessionCalls === 1 ? Promise.resolve(new Response('{}')) : fresh.promise;
      return Promise.resolve(new Response('{}'));
    });
    vi.stubGlobal('fetch', fetch);
    const { apiFetch, refreshApiSession } = await import('../api-client');
    await apiFetch('/api/first');
    const first = refreshApiSession();
    const second = refreshApiSession();
    const pending = apiFetch('/api/approval-hub/pending');
    expect(first).toBe(second);
    await vi.waitFor(() => expect(sessionCalls).toBe(2));
    expect(fetch.mock.calls.some(([url]) => url.endsWith('/api/approval-hub/pending'))).toBe(false);
    fresh.resolve(new Response('{}'));
    await Promise.all([first, second, pending]);
    expect(fetch.mock.calls.filter(([url]) => url.endsWith('/api/approval-hub/pending'))).toHaveLength(1);
  });

  it('finishes an older bootstrap before issuing the post-disconnect refresh', async () => {
    const old = deferred<Response>();
    const fresh = deferred<Response>();
    let sessionCalls = 0;
    const fetch = vi.fn((url: string) => {
      if (url.endsWith('/api/session')) return ++sessionCalls === 1 ? old.promise : fresh.promise;
      return Promise.resolve(new Response('{}'));
    });
    vi.stubGlobal('fetch', fetch);
    const { apiFetch, readApiSessionCapability, refreshApiSession } = await import('../api-client');
    const initial = apiFetch('/api/first');
    const observed = vi.fn();
    const capability = readApiSessionCapability('memberRuntimeDiscovery').then(observed);
    const reconnect = refreshApiSession();
    await Promise.resolve();
    expect(sessionCalls).toBe(1);
    old.resolve(new Response('{}'));
    await vi.waitFor(() => expect(sessionCalls).toBe(2));
    expect(observed).not.toHaveBeenCalled();
    fresh.resolve(Response.json({ capabilities: { memberRuntimeDiscovery: 'native' } }));
    await Promise.all([initial, reconnect, capability]);
    expect(observed).toHaveBeenCalledWith('native');
  });

  it('does not authorize a failed refresh and allows a later bounded retry', async () => {
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: ++calls === 1 ? 503 : 200 })),
    );
    const { refreshApiSession } = await import('../api-client');
    await expect(refreshApiSession()).rejects.toThrow('503');
    await expect(refreshApiSession()).resolves.toBeUndefined();
    expect(calls).toBe(2);
  });

  it('binds a waiting first-message mutation to the refreshed CSRF token and original retry ID', async () => {
    const fresh = deferred<Response>();
    let sessionCalls = 0;
    const mutations: RequestInit[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (url.endsWith('/api/session')) {
          return ++sessionCalls === 1 ? Promise.resolve(Response.json({ csrfToken: 'old-token' })) : fresh.promise;
        }
        if (init?.method === 'POST') mutations.push(init);
        return Promise.resolve(Response.json({ status: 'queued' }));
      }),
    );
    const { apiFetch, refreshApiSession } = await import('../api-client');
    await apiFetch('/api/first');
    const reconnect = refreshApiSession();
    const body = JSON.stringify({ idempotencyKey: 'first-message-key', content: 'hello' });
    const pending = apiFetch('/api/messages', { method: 'POST', body });
    await vi.waitFor(() => expect(sessionCalls).toBe(2));
    expect(mutations).toHaveLength(0);
    fresh.resolve(Response.json({ csrfToken: 'fresh-token' }));
    await Promise.all([reconnect, pending]);
    expect(mutations).toHaveLength(1);
    expect(new Headers(mutations[0].headers).get('x-csrf-token')).toBe('fresh-token');
    expect(mutations[0].body).toBe(body);
  });
});
