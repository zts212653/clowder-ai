import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { __resetSessionChainCacheForTest, SessionChainPanel } from '../SessionChainPanel';
import { SessionRowV2 } from '../workspace-status/SessionRowV2';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/utils/api-client', () => ({ apiFetch: (...args: unknown[]) => fetchMock(...args) }));
vi.mock('@/hooks/useCatData', () => ({
  useCatData: () => ({ getCatById: (id: string) => ({ id, displayName: id }) }),
  formatCatName: (cat: { displayName: string }) => cat.displayName,
}));
vi.mock('../CloudConversationLink', () => ({ CloudConversationLink: () => null }));
vi.mock('../BindNewSessionSection', () => ({ BindNewSessionSection: () => null }));

let root: Root;
let host: HTMLDivElement;
let catIds: string[];
let outcome: string;
let compressionCount: number;
let capabilityFailure: boolean;
let contextUsageStatus: string | undefined;
const record = () => ({
  id: 'mcode-session',
  cliSessionId: 'native-mcode-id',
  catId: 'mcode-m3',
  seq: 0,
  status: 'active',
  createdAt: 100,
  messageCount: 10,
  compressionCount,
});
const button = () => host.querySelector<HTMLButtonElement>('[data-testid="compact-native-session-mcode-session"]')!;
async function render(mode: 'classic' | 'v2', threadId = 'compact-thread') {
  await act(async () =>
    root.render(
      <SessionChainPanel
        threadId={threadId}
        catInvocations={{}}
        onViewSession={() => {}}
        renderProjection={
          mode === 'v2'
            ? (owner) => (
                <>
                  {owner.sessions.map((session) => (
                    <SessionRowV2
                      key={session.id}
                      session={session}
                      owner={owner}
                      threadId={threadId}
                      onView={() => {}}
                    />
                  ))}
                  {owner.actionError && <div>{owner.actionError}</div>}
                </>
              )
            : undefined
        }
      />,
    ),
  );
}
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  __resetSessionChainCacheForTest();
  catIds = ['mcode-m3'];
  outcome = 'not_needed';
  compressionCount = 0;
  capabilityFailure = false;
  contextUsageStatus = undefined;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/native-compaction-capabilities')) {
      if (capabilityFailure) throw new Error('capability unavailable');
      return { ok: true, json: async () => ({ catIds }) };
    }
    if (init?.method === 'POST') {
      if (outcome === 'observed') compressionCount++;
      return { ok: true, json: async () => ({ outcome, contextUsageStatus, cursorState: 'preserved' }) };
    }
    return { ok: true, json: async () => ({ sessions: [record()] }) };
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

for (const mode of ['classic', 'v2'] as const) {
  it(`${mode}: a CLI session ID does not enable an unsupported member`, async () => {
    catIds = [];
    await render(mode);
    expect(button().disabled).toBe(true);
    await act(async () => button().click());
    expect(fetchMock.mock.calls.some((call) => call[1]?.method === 'POST')).toBe(false);
  });
  it(`${mode}: a supported member reports no-op honestly and keeps the original session`, async () => {
    await render(mode);
    expect(button().disabled).toBe(false);
    await act(async () => button().click());
    expect(host.textContent).toContain('当前无需压缩');
    const post = fetchMock.mock.calls.find((call) => call[1]?.method === 'POST');
    expect(JSON.parse(post?.[1].body)).toEqual({ sessionId: 'native-mcode-id' });
    expect(button()).not.toBeNull();
  });
  it(`${mode}: successful compact with missing usage refreshes the original record and shows a separate hint`, async () => {
    outcome = 'observed';
    contextUsageStatus = 'unavailable';
    await render(mode);
    await act(async () => button().click());
    expect(host.textContent).toContain('上下文已压缩');
    expect(host.textContent).toContain('用量暂未更新');
    expect(host.textContent).toContain('压缩 1 次');
    expect(host.textContent).not.toContain('原生压缩请求失败');
    expect(button()).not.toBeNull();
  });
  it(`${mode}: observed compaction refreshes the original session and reports completion`, async () => {
    outcome = 'observed';
    await render(mode);
    await act(async () => button().click());
    expect(host.textContent).toContain('上下文已压缩');
    expect(host.textContent).toContain('压缩 1 次');
    expect(button()).not.toBeNull();
  });
}
it('a failed capability read leaves compaction unavailable', async () => {
  capabilityFailure = true;
  await render('classic');
  expect(button().disabled).toBe(true);
});
it('a new thread cannot borrow the previous thread capability while its read is pending', async () => {
  await render('classic');
  const original = fetchMock.getMockImplementation()!;
  let resolveCapability: ((value: unknown) => void) | undefined;
  fetchMock.mockImplementation((url: string, init?: RequestInit) =>
    url === '/api/threads/other-thread/native-compaction-capabilities'
      ? new Promise((resolve) => {
          resolveCapability = resolve;
        })
      : original(url, init),
  );
  await render('classic', 'other-thread');
  expect(button().disabled).toBe(true);
  await act(async () => resolveCapability?.({ ok: true, json: async () => ({ catIds: ['mcode-m3'] }) }));
  expect(button().disabled).toBe(false);
});
