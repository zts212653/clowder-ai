import { WATCHER_CONFIG_DEFAULTS } from '@cat-cafe/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WatcherSnapshot } from '@/hooks/useWatcher';
import { useSidebarProjectionStore } from '@/stores/sidebarProjectionStore';
import { SHELL_PRESENTATION_STORAGE_KEY, writeShellPresentation } from '../shell/shell-presentation';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  watcherState: null as WatcherSnapshot | null,
}));
vi.mock('@/utils/api-client', () => ({ apiFetch: mocks.apiFetch }));
vi.mock('@/hooks/useWatcher', () => ({
  useWatcher: () => ({ state: mocks.watcherState, error: null, saving: false, update: vi.fn() }),
}));
vi.mock('@/hooks/useCatData', () => ({
  useCatData: () => ({
    getCatById: (id: string) => ({
      id,
      nickname: id === 'codex-astra' ? '砚砚' : id === 'opus55' ? '宪宪' : '烁烁',
      displayName: id,
      avatar: `/avatars/family/${id}.png`,
      color: { primary: 'var(--cafe-accent)', secondary: 'var(--cafe-surface)' },
    }),
  }),
}));
vi.mock('@/hooks/useThreadDisplayInfo', () => ({
  useThreadDisplayInfo: (id: string) => ({
    currentThread: {
      id,
      title: '「指挥」「记忆」家里的记忆系统：四条线和它带出来的事',
      projectPath: '/work/cat-cafe',
      preferredCats: [],
      labels: [],
    },
  }),
}));

import { ChatContainerHeader } from '../ChatContainerHeader';
import { ThreadSettingsProvider } from '../ThreadSidebar/ThreadSettingsProvider';

const THREAD = 'thread-header-overlap';

describe('ChatContainerHeader overlap & compact contract', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });
  afterAll(() => {
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });
  beforeEach(() => {
    window.localStorage.removeItem(SHELL_PRESENTATION_STORAGE_KEY);
    writeShellPresentation('v2');
    mocks.watcherState = {
      control: { revision: 1 },
      config: {
        ...WATCHER_CONFIG_DEFAULTS,
        enabled: true,
        panel: {
          enabled: true,
          maxConcurrentRuns: 6,
          members: [{ catId: 'opus55' }, { catId: 'codex-astra' }, { catId: 'gemini-carbon' }],
        },
      },
      enabled: true,
      maySpeak: true,
      labelMuted: false,
      rolloutEnabled: true,
      reviewing: true,
      reviewingCatIds: ['opus55', 'codex-astra', 'gemini-carbon'],
      memberName: '砚砚',
      capability: {
        supported: true,
        mechanism: 'native_revert',
        maxWorkingContextTokens: 30000,
        toolPolicy: 'watcher',
      },
    };
    mocks.apiFetch.mockReset();
    mocks.apiFetch.mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () =>
        url.includes('/conversation-view')
          ? { stored: null, effective: { mode: 'group' }, source: 'product' }
          : url.includes('/artifacts')
            ? { view: 'works', artifacts: [], total: 3, complete: true, workLineage: 'resolved' }
            : { active: false },
    }));
    useSidebarProjectionStore.setState({
      appliedGeneration: 1,
      hasCanonicalSnapshot: true,
      rows: [
        {
          id: THREAD,
          title: '「指挥」「记忆」家里的记忆系统：四条线和它带出来的事',
          participants: ['opus55', 'codex-astra', 'gemini-carbon'],
          pinned: false,
          favorited: false,
          labels: [],
          preferredCats: [],
          projectPath: '/work/cat-cafe',
          lastActiveAt: 1,
          systemKind: null,
          isHubThread: false,
          unreadCount: 0,
          hasUserMention: false,
          presence: { status: 'idle' },
        },
      ],
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    window.localStorage.removeItem(SHELL_PRESENTATION_STORAGE_KEY);
  });

  it('exposes complete watcher status via aria-label without native title in v2 and keeps avatars rendered in view switcher', async () => {
    await act(async () => {
      root.render(
        <ThreadSettingsProvider routeThreadId={THREAD}>
          <ChatContainerHeader
            sidebarOpen
            onToggleSidebar={vi.fn()}
            threadId={THREAD}
            viewMode="single"
            onToggleViewMode={vi.fn()}
            statusPanelOpen={false}
            onToggleStatusPanel={vi.fn()}
          />
        </ThreadSettingsProvider>,
      );
    });

    const title = container.querySelector('[data-testid="thread-indicator"]');
    const watcher = container.querySelector('[data-testid="watcher-chip"]');
    const dot = container.querySelector('[data-testid="watcher-status-dot"]');
    const viewToggle = container.querySelector('[data-testid="conversation-view-menu-toggle"]');

    expect(title?.textContent).toContain('家里的记忆系统');
    expect(watcher).not.toBeNull();
    expect(watcher?.getAttribute('title')).toBeNull();
    expect(watcher?.getAttribute('tabindex')).toBe('0');
    expect(watcher?.className).toContain('shell-focusable');
    expect(watcher?.getAttribute('aria-label')).toBe('守望猫 · 3 只（宪宪、砚砚、烁烁） · 查看中');
    expect(dot?.className).toContain('is-reviewing');

    expect(viewToggle).not.toBeNull();
    expect(viewToggle?.getAttribute('title')).toBeNull();
    const avatarStrip = viewToggle?.querySelector('.shell-conversation-view-avatars');
    expect(avatarStrip?.className).not.toContain('hidden');
  });
});
