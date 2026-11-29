import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeShellPresentation } from '@/components/shell/shell-presentation';
import { useLabelStore } from '@/stores/label-store';
import {
  createThreadSidebarHarness,
  defaultSidebarApiMock,
  installThreadSidebarGlobals,
  jsonOk,
  mockApiFetch,
  mockStore,
  resetThreadSidebarGlobals,
  resetThreadSidebarMocks,
  type ThreadSidebarHarness,
} from './thread-sidebar-test-helpers';

const NOW = 1_795_600_000_000;

function makeRow(id: string, title: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title,
    projectPath: '/projects/cat-cafe',
    participants: [],
    pinned: false,
    favorited: false,
    labels: [],
    preferredCats: [],
    lastActiveAt: NOW,
    systemKind: null,
    isHubThread: false,
    unreadCount: 0,
    hasUserMention: false,
    presence: { status: 'idle' },
    ...overrides,
  };
}

describe('ThreadSidebar pagination, server search, and on-demand full load', () => {
  let harness: ThreadSidebarHarness;

  beforeEach(() => {
    installThreadSidebarGlobals();
    resetThreadSidebarMocks();
    writeShellPresentation('classic');
    useLabelStore.setState({ labels: [], isLoading: false });
    Object.assign(mockStore, {
      threads: [],
      currentThreadId: 'recent-1',
      threadStates: {},
      isLoadingThreads: false,
    });
    harness = createThreadSidebarHarness();
  });

  afterEach(() => {
    harness.cleanup();
    resetThreadSidebarGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('shows full counts, loads more pages on click, searches deferred threads on server, and expands scope=all on project tab', async () => {
    const initialRows = [
      makeRow('recent-1', 'Newest conversation', { lastActiveAt: NOW }),
      makeRow('recent-2', 'Second conversation', { lastActiveAt: NOW - 1_000 }),
    ];
    const page2Rows = [makeRow('older-3', 'Older loaded page thread', { lastActiveAt: NOW - 2_000 })];
    const searchHit = makeRow('ancient-f311', 'Ancient F311 archived thread', { lastActiveAt: NOW - 90_000 });
    const allRows = [...initialRows, ...page2Rows, searchHit];

    const initialMeta = {
      totalCount: 4,
      returnedCount: 2,
      hasMore: true,
      nextOffset: 2,
      tabCounts: { pinned: 0, recent: 4, project: 4, system: 0, favorites: 0 },
      uncategorizedCount: 4,
      projectPaths: ['/projects/cat-cafe', '/projects/other'],
    };

    mockApiFetch.mockImplementation((path: string) => {
      if (path === '/api/threads?view=sidebar') {
        return jsonOk({ threads: initialRows, sidebarMeta: initialMeta });
      }
      if (path === '/api/threads?view=sidebar&offset=2&limit=100') {
        return jsonOk({
          threads: page2Rows,
          sidebarMeta: { ...initialMeta, returnedCount: 1, hasMore: true, nextOffset: 3 },
        });
      }
      if (path === '/api/threads?view=sidebar&q=f311') {
        return jsonOk({ threads: [searchHit] });
      }
      if (path === '/api/threads?view=sidebar&scope=all') {
        return jsonOk({
          threads: allRows,
          sidebarMeta: { ...initialMeta, returnedCount: 4, hasMore: false, nextOffset: 4 },
        });
      }
      return defaultSidebarApiMock(path);
    });

    await harness.render({ routeThreadId: 'recent-1' });

    // Toolbar displays full authoritative count (4) while only 2 rows are initially loaded
    expect(harness.container.querySelector('[data-testid="flat-toolbar"]')?.textContent).toContain('4 个对话');
    const loadMoreBtn = harness.container.querySelector(
      '[data-testid="sidebar-load-more-btn"]',
    ) as HTMLButtonElement | null;
    expect(loadMoreBtn).not.toBeNull();
    expect(loadMoreBtn?.textContent).toContain('加载更多');

    // Clicking Load more appends page 2
    await act(async () => {
      loadMoreBtn?.click();
    });
    await harness.flush();
    expect(harness.container.querySelector('[data-thread-id="older-3"]')).not.toBeNull();

    // Searching triggers server-side search and reveals deferred match
    vi.useFakeTimers();
    const searchInput = harness.container.querySelector(
      'input[placeholder="搜索对话、项目或 ID..."]',
    ) as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(searchInput, 'F311');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    vi.useRealTimers();
    await harness.flush();

    expect(harness.container.querySelector('[data-thread-id="ancient-f311"]')).not.toBeNull();

    // Clear search and switch to Project tab -> triggers scope=all full load
    await act(async () => {
      setter?.call(searchInput, '');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await harness.flush();

    const projectTab = harness.container.querySelector('[data-testid="sidebar-tab-project"]') as HTMLButtonElement;
    await act(async () => {
      projectTab.click();
    });
    await harness.flush();

    expect(mockApiFetch).toHaveBeenCalledWith('/api/threads?view=sidebar&scope=all', undefined, {
      afterCurrentGet: false,
    });
    expect(harness.container.querySelector('[data-testid="sidebar-load-more-btn"]')).toBeNull();
  });
});
