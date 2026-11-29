import { Suspense, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { CatHueInjector } from '@/components/CatHueInjector';
import { ChatContainerHeader } from '@/components/ChatContainerHeader';
import { ChatInput } from '@/components/ChatInput';
import { ChatMessage } from '@/components/ChatMessage';
import { CoCreatorHueInjector } from '@/components/CoCreatorHueInjector';
import { scopedQueue } from '@/components/execution-row/thread-queue';
import { writeShellLanguage } from '@/components/shell/shell-language';
import {
  ShellPresentationContext,
  useShellPresentation,
  writeShellPresentation,
} from '@/components/shell/shell-presentation';
import { WorldRail } from '@/components/shell/WorldRail';
import { ThemeApplier } from '@/components/ThemeApplier';
import { ThemeProvider } from '@/components/ThemeProvider';
import { ThreadComposerContext } from '@/components/ThreadComposerContext';
import { ThreadSettingsProvider } from '@/components/ThreadSidebar/ThreadSettingsProvider';
import { ThreadSidebar } from '@/components/ThreadSidebar/ThreadSidebar';
import { ToastContainer } from '@/components/ToastContainer';
import { VoiceInputProvider } from '@/components/VoiceInputProvider';
import { useCatData } from '@/hooks/useCatData';
import { primeCoCreatorConfigCache } from '@/hooks/useCoCreatorConfig';
import { useConversationViewPreference } from '@/hooks/useConversationViewPreference';
import { useThreadMessages } from '@/hooks/useThreadScopedSelectors';
import { useActiveExecutionStore } from '@/stores/activeExecutionStore';
import type { ChatMessage as ChatMessageData } from '@/stores/chat-types';
import { useChatStore } from '@/stores/chatStore';
import { withQueuedInputPreviews } from '@/stores/queued-input-preview';
import { useSidebarProjectionStore } from '@/stores/sidebarProjectionStore';
import { useTaskStore } from '@/stores/taskStore';
import { useThemeStore } from '@/stores/themeStore';
import { refreshSidebarThreadSnapshot } from '@/utils/sidebar-thread-snapshot';
import { CURRENT_THREAD } from './f322-chat-real-page-data.mjs';
import { ActualProbe, themeApplied } from './f322-theme-applied';
import '@/app/cat-persona-tokens.css';
import '@/app/globals.css';
import '@/app/theme-tokens.css';
import '@/app/console-tokens.css';
import '@/app/shell-v2.css';
import '@/app/watcher.css';
import '@/components/suggestions/suggestions.css';

primeCoCreatorConfigCache({
  name: 'You',
  aliases: [],
  mentionPatterns: ['@co-creator'],
  color: { primary: '#6B5443', secondary: '#E9DCCF' },
});
useChatStore.setState({ currentThreadId: CURRENT_THREAD, currentProjectPath: '/work/cat-cafe' });
useTaskStore.setState({ tasks: [], loadedThreadId: CURRENT_THREAD });
void refreshSidebarThreadSnapshot();

const params = new URLSearchParams(location.search);
const initialSidebar = params.get('sidebar') !== '0';
const initialRail = params.get('rail') !== '0';
const initialWorkspaceWidth = Number(params.get('workspace') ?? '0');

const sampleMessages: ChatMessageData[] = [
  {
    from: { kind: 'user', userId: 'owner-proof' },
    id: 'msg-user-1',
    type: 'user' as const,
    content: '现在啥情况了 你们的脑表去验证过了吗',
    timestamp: Date.now() - 180_000,
  },
  {
    from: { kind: 'agent', catId: 'codex-astra' },
    id: 'msg-cat-1',
    type: 'assistant' as const,
    catId: 'codex-astra',
    content: '收到。我们先把四条记忆线的真实现场核对清楚，再把缺口逐条收口。',
    timestamp: Date.now() - 120_000,
  },
];
const EMPTY_QUEUE = [] as const;

function HeaderOverlapProofPage() {
  const presentation = useShellPresentation();
  const [sidebarOpen, setSidebarOpen] = useState(initialSidebar);
  const [workspaceWidth, setWorkspaceWidth] = useState(initialWorkspaceWidth);
  const [explicitPaneWidth, setExplicitPaneWidth] = useState<number | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const { getCatById } = useCatData();
  const threadMessages = useThreadMessages(CURRENT_THREAD);
  const queue = useChatStore((state) => scopedQueue(state, CURRENT_THREAD)) ?? EMPTY_QUEUE;
  const conversationMessages = useMemo(
    () => withQueuedInputPreviews(threadMessages.length > 0 ? threadMessages : sampleMessages, queue, CURRENT_THREAD),
    [queue, threadMessages],
  );
  const conversationViewController = useConversationViewPreference(CURRENT_THREAD, presentation === 'v2');
  const ready = useSidebarProjectionStore((state) => state.hasCanonicalSnapshot);

  useEffect(() => {
    if (presentation === 'v2') document.documentElement.setAttribute('data-shell', 'v2');
    else document.documentElement.removeAttribute('data-shell');
  }, [presentation]);

  useEffect(() => {
    window.__f335Header = {
      setPaneWidth: (width: number | null) => setExplicitPaneWidth(width),
      setSidebarOpen,
      setWorkspaceWidth,
      setRunning: (running: boolean) => {
        const store = useActiveExecutionStore.getState();
        store.reset();
        if (!running) return;
        const version = store.beginHydration(CURRENT_THREAD, '/work/cat-cafe');
        useActiveExecutionStore.getState().applySnapshot(CURRENT_THREAD, version, {
          projectPath: '/work/cat-cafe',
          executions: [
            {
              executionId: 'exec-f335',
              threadId: CURRENT_THREAD,
              threadTitle: '「指挥」「记忆」家里的记忆系统：四条线和它带出来的事',
              catId: 'codex-astra',
              kind: 'live_invocation',
              startedAt: Date.now() - 5_000,
              cancelability: {
                state: 'cancelable',
                target: {
                  kind: 'live_invocation',
                  threadId: CURRENT_THREAD,
                  catId: 'codex-astra',
                  executionId: 'exec-f335',
                },
              },
            },
          ],
        });
      },
      language: writeShellLanguage,
      presentation: writeShellPresentation,
      theme: (base: 'light' | 'dark') => useThemeStore.getState().setActive(base),
      applied: themeApplied,
    };
  }, []);

  return (
    <ShellPresentationContext.Provider value={presentation}>
      <ThreadSettingsProvider routeThreadId={CURRENT_THREAD}>
        <div
          data-testid="f335-header-proof-shell"
          style={{
            display: 'flex',
            height: '100dvh',
            width: '100%',
            overflow: 'hidden',
            background: 'var(--cafe-surface-canvas)',
          }}
        >
          {initialRail && presentation === 'v2' && (
            <Suspense fallback={<div style={{ width: 52, flexShrink: 0 }} />}>
              <WorldRail />
            </Suspense>
          )}
          {sidebarOpen && (
            <div style={{ width: 300, flexShrink: 0, minWidth: 0, height: '100%' }}>
              <ThreadSidebar routeThreadId={CURRENT_THREAD} className="w-full h-full min-w-0" />
            </div>
          )}
          <main
            data-testid="f335-chat-pane"
            style={{
              display: 'flex',
              flex: explicitPaneWidth === null ? 1 : '0 0 auto',
              width: explicitPaneWidth === null ? undefined : explicitPaneWidth,
              minWidth: 0,
              flexDirection: 'column',
              background: 'var(--shell-work, var(--console-shell-bg))',
            }}
          >
            <ChatContainerHeader
              threadId={CURRENT_THREAD}
              sidebarOpen={sidebarOpen}
              onToggleSidebar={() => setSidebarOpen((open) => !open)}
              viewMode="single"
              onToggleViewMode={() => undefined}
              statusPanelOpen={workspaceWidth > 0}
              onToggleStatusPanel={() => setWorkspaceWidth((w) => (w > 0 ? 0 : 360))}
              onOpenMessageSearch={() => setSearchOpen((open) => !open)}
              messageSearchOpen={searchOpen}
              conversationViewController={conversationViewController}
              conversationViewMessages={conversationMessages}
              conversationViewQueue={queue}
            />
            <div
              style={{
                flex: 1,
                minHeight: 0,
                overflow: 'auto',
                width: '100%',
                maxWidth: 752,
                padding: 16,
                alignSelf: 'center',
              }}
            >
              {sampleMessages.map((message) => (
                <ChatMessage
                  key={message.id}
                  message={message}
                  threadId={CURRENT_THREAD}
                  getCatById={getCatById}
                  onEditCat={() => undefined}
                />
              ))}
            </div>
            <div style={{ width: '100%', maxWidth: 752, alignSelf: 'center' }}>
              <ChatInput
                threadId={CURRENT_THREAD}
                presentation={presentation}
                composerContext={<ThreadComposerContext threadId={CURRENT_THREAD} />}
                onSend={async () => true}
              />
            </div>
          </main>
          {workspaceWidth > 0 && (
            <aside
              data-testid="f335-workspace-mock"
              style={{
                width: workspaceWidth,
                flexShrink: 0,
                borderLeft: '1px solid var(--shell-hairline)',
                background: 'var(--shell-frame, var(--cafe-surface))',
                padding: 16,
                color: 'var(--shell-muted)',
                fontSize: 13,
              }}
            >
              Workspace · 记忆
            </aside>
          )}
          {ready && <span hidden data-testid="f335-proof-ready" />}
        </div>
      </ThreadSettingsProvider>
    </ShellPresentationContext.Provider>
  );
}

declare global {
  interface Window {
    __f335Header: {
      setPaneWidth: (width: number | null) => void;
      setSidebarOpen: (open: boolean) => void;
      setWorkspaceWidth: (width: number) => void;
      setRunning: (running: boolean) => void;
      language: typeof writeShellLanguage;
      presentation: typeof writeShellPresentation;
      theme: (base: 'light' | 'dark') => void;
      applied: typeof themeApplied;
    };
  }
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing f335 header proof root');
createRoot(root).render(
  <ThemeProvider>
    <CatHueInjector />
    <CoCreatorHueInjector />
    <ThemeApplier />
    <ActualProbe />
    <VoiceInputProvider>
      <HeaderOverlapProofPage />
      <ToastContainer />
    </VoiceInputProvider>
  </ThemeProvider>,
);
