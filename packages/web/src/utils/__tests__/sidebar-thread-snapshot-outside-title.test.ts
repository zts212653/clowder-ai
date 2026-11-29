import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { markApiGetGeneration } from '@/utils/api-get-generation';

const transport = vi.hoisted(() => ({
  base: '',
  generation: 0,
  fullScope: false,
  calls: [] as {
    path: string;
    actualPath: string;
    status: number;
    etag: string | null;
    rows?: number;
    includesOld?: boolean;
  }[],
  oldId: '',
}));
vi.mock('@/utils/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/api-client')>()),
  apiFetch: async (input: string, init?: RequestInit, opts?: { ifNoneMatch?: string }) => {
    const headers = new Headers(init?.headers);
    headers.set('x-cat-cafe-user', 'alice');
    if (opts?.ifNoneMatch) headers.set('if-none-match', opts.ifNoneMatch);
    const actualPath = transport.fullScope && input === '/api/threads?view=sidebar' ? input + '&scope=all' : input;
    const response = await fetch(transport.base + actualPath, { ...init, headers });
    markApiGetGeneration(response, ++transport.generation);
    const payload = response.status === 200 ? await response.clone().json() : null;
    transport.calls.push({
      path: input,
      actualPath,
      status: response.status,
      etag: response.headers.get('etag'),
      ...(Array.isArray(payload?.threads)
        ? {
            rows: payload.threads.length,
            includesOld: payload.threads.some((r: { id: string }) => r.id === transport.oldId),
          }
        : {}),
    });
    return response;
  },
}));
vi.mock('@/utils/offline-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/offline-store')>()),
  loadSidebarSnapshot: async () => null,
  saveSidebarSnapshot: async () => undefined,
}));

import { renameThreadTitleOptimistic } from '@/pdl/thread-rename';
import { useChatStore } from '@/stores/chatStore';
import { projectSidebarRows, useSidebarProjectionStore } from '@/stores/sidebarProjectionStore';
import { executeSidebarFieldCommand } from '@/utils/sidebar-commands';
import {
  __resetSidebarRefreshForTests,
  ensureSidebarThreadIdsLoaded,
  refreshSidebarThreadSnapshot,
} from '@/utils/sidebar-thread-snapshot';

let closeApi: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  await closeApi?.();
});

async function runProbe(fullScope: boolean) {
  transport.fullScope = fullScope;
  const { createApiServer } = await import('../../../../api/dist/infrastructure/api-server.js');
  const { threadsRoutes } = await import('../../../../api/dist/routes/threads.js');
  const { ThreadStore } = await import('../../../../api/dist/domains/cats/services/stores/ports/ThreadStore.js');
  const threadStore = new ThreadStore({ maxThreads: 500 });
  const old = threadStore.create('alice', 'Old outside title', 'default');
  old.lastActiveAt = 1;
  transport.oldId = old.id;
  for (let i = 0; i < 90; i++) {
    const recent = threadStore.create('alice', `Recent ${i}`, 'default');
    recent.lastActiveAt = 10_000 + i;
  }
  const app = createApiServer();
  closeApi = () => app.close();
  await app.register(threadsRoutes, { threadStore, presenceSource: { getPresence: async () => new Map() } });
  transport.base = await app.listen({ port: 0, host: '127.0.0.1' });
  transport.calls = [];
  transport.generation = 0;
  __resetSidebarRefreshForTests();
  useChatStore.setState({ threads: [], currentThreadId: old.id });
  useSidebarProjectionStore.setState({
    rows: [],
    appliedGeneration: 0,
    hasCanonicalSnapshot: false,
    pendingThreadCommands: {},
    refreshing: false,
  });
  expect(await refreshSidebarThreadSnapshot()).toBe(true);
  expect(transport.calls[0].includesOld).toBe(fullScope);
  expect(await ensureSidebarThreadIdsLoaded([old.id])).toBe(true);
  expect(useChatStore.getState().threads.find((r) => r.id === old.id)?.title).toBe('Old outside title');
  let patchStatus = 0;
  await renameThreadTitleOptimistic(old.id, 'New acknowledged title', async (id, title) => {
    const response = await fetch(transport.base + '/api/threads/' + id, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-cat-cafe-user': 'alice' },
      body: JSON.stringify({ title }),
    });
    patchStatus = response.status;
    expect(response.status).toBe(200);
    return response.json();
  });
  await vi.waitFor(() => expect(transport.calls.length).toBeGreaterThanOrEqual(fullScope ? 2 : 3));
  await vi.waitFor(() => expect(useSidebarProjectionStore.getState().refreshing).toBe(false));
  const titleAfter304 = useChatStore.getState().threads.find((r) => r.id === old.id)?.title;
  const commandsAfter304 = Object.values(useSidebarProjectionStore.getState().pendingThreadCommands);
  expect(await refreshSidebarThreadSnapshot()).toBe(true);
  const titleAfterLaterRefresh = useChatStore.getState().threads.find((r) => r.id === old.id)?.title;
  const proof = {
    fullScopeControl: fullScope,
    transport: 'private loopback TCP; actual home API and integrated client helpers',
    patchStatus,
    serverTitle: (await threadStore.get(old.id))?.title,
    titleAfter304,
    titleAfterLaterRefresh,
    commandsAfter304,
    requests: transport.calls,
  };
  if (process.env.INTAKE_TITLE_PROOF_DIR) {
    await mkdir(process.env.INTAKE_TITLE_PROOF_DIR, { recursive: true });
    await writeFile(
      path.join(process.env.INTAKE_TITLE_PROOF_DIR, fullScope ? 'full-scope-control.json' : 'outside-page.json'),
      JSON.stringify(proof, null, 2) + '\n',
    );
  }
  if (!fullScope) {
    expect(transport.calls.some((call) => call.path === '/api/threads?view=sidebar' && call.status === 304)).toBe(true);
    expect(transport.calls.some((call) => call.path.includes('&ids=') && call.includesOld)).toBe(true);
    expect(transport.calls.every((call) => !call.actualPath.includes('scope=all'))).toBe(true);
  }
  expect(titleAfter304).toBe('New acknowledged title');
  expect(titleAfterLaterRefresh).toBe('New acknowledged title');
}

it('windowed first-page304 keeps an acknowledged ID-only old-link title', () => runProbe(false));
it('full-scope control keeps the acknowledged old-link title through refresh', () => runProbe(true));

for (const actor of ['pdl', 'classic'] as const) {
  it(`${actor}: a later remote rename of the active ID-only thread is visible after page304`, async () => {
    await runProbe(false);
    const id = transport.oldId;
    if (actor === 'classic') {
      expect(
        await executeSidebarFieldCommand({
          threadId: id,
          field: 'title',
          value: 'Classic local title',
          request: (signal) =>
            fetch(transport.base + '/api/threads/' + id, {
              method: 'PATCH',
              signal,
              headers: { 'content-type': 'application/json', 'x-cat-cafe-user': 'alice' },
              body: JSON.stringify({ title: 'Classic local title' }),
            }),
        }),
      ).toBe(true);
      useChatStore.getState().updateThreadTitle(id, 'Classic local title');
    }
    const response = await fetch(transport.base + '/api/threads/' + id, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-cat-cafe-user': 'alice' },
      body: JSON.stringify({ title: 'Newer title from the other client' }),
    });
    expect(response.status).toBe(200);
    expect(await refreshSidebarThreadSnapshot()).toBe(true);
    expect(useChatStore.getState().threads.find((row) => row.id === id)?.title).toBe(
      'Newer title from the other client',
    );
    expect(projectSidebarRows(useSidebarProjectionStore.getState()).find((row) => row.id === id)?.title).toBe(
      'Newer title from the other client',
    );
    expect(transport.calls.every((call) => !call.actualPath.includes('scope=all'))).toBe(true);
  });
}
