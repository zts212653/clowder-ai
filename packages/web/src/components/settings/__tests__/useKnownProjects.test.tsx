import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mockApiFetch = vi.hoisted(() => vi.fn());
vi.mock('@/utils/api-client', () => ({ apiFetch: (...args: unknown[]) => mockApiFetch(...args) }));

const mockChatThreads = vi.hoisted(() => ({ value: [] as Array<{ projectPath: string; lastActiveAt: number }> }));
vi.mock('@/stores/chatStore', () => ({
  useChatStore: (selector: (s: { threads: Array<{ projectPath: string; lastActiveAt: number }> }) => unknown) =>
    selector({ threads: mockChatThreads.value }),
}));

const { useKnownProjects } = await import('../useKnownProjects');

function Probe({ serverPaths }: { serverPaths: string[] }) {
  const projects = useKnownProjects(serverPaths);
  return <div data-testid="known-projects">{JSON.stringify(projects)}</div>;
}

describe('useKnownProjects', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(() => {
    (globalThis as { React?: typeof React }).React = React;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mockApiFetch.mockReset();
    mockChatThreads.value = [];
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  afterAll(() => {
    delete (globalThis as { React?: typeof React }).React;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it('fetches lightweight /api/threads/projects instead of full /api/threads and merges deduplicated paths', async () => {
    mockChatThreads.value = [{ projectPath: '/projects/store-one/', lastActiveAt: 100 }];
    mockApiFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ projectPaths: ['/projects/from-api', '/projects/store-one'] }),
    });

    await act(async () => {
      root.render(<Probe serverPaths={['/projects/from-server', '/projects/from-api/']} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockApiFetch).toHaveBeenCalledTimes(1);
    expect(mockApiFetch).toHaveBeenCalledWith('/api/threads/projects');
    expect(JSON.parse(container.querySelector('[data-testid="known-projects"]')?.textContent ?? '[]')).toEqual([
      '/projects/store-one/',
      '/projects/from-api',
      '/projects/from-server',
    ]);
  });
});
