import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { CatHueInjector } from '@/components/CatHueInjector';
import { ChatMessage } from '@/components/ChatMessage';
import { CoCreatorHueInjector } from '@/components/CoCreatorHueInjector';
import { MessageActions } from '@/components/MessageActions';
import { MessageViewportBoundary } from '@/components/MessageViewportBoundary';
import { ProcessTalkSettings } from '@/components/settings/ProcessTalkSettings';
import { ThemeApplier } from '@/components/ThemeApplier';
import { ThemeProvider } from '@/components/ThemeProvider';
import { useCatData } from '@/hooks/useCatData';
import { primeCoCreatorConfigCache } from '@/hooks/useCoCreatorConfig';
import type { ChatMessage as Message } from '@/stores/chat-types';
import { useChatStore } from '@/stores/chatStore';
import '@/app/globals.css';
import '@/app/theme-tokens.css';
import '@/app/console-tokens.css';
import '@/app/shell-v2.css';

// Controlled transport only: data is produced by the real serial route, Queue
// Append, Claude parser and ContextEpochOwner in f322-reply-output-route.test.js.
const sample = await fetch('/api/controlled-process-source').then((response) => response.json());
primeCoCreatorConfigCache({
  name: '受控样例用户',
  aliases: [],
  mentionPatterns: ['@owner'],
  color: { primary: '#555555', secondary: '#eeeeee' },
});
const formatIndex = new URLSearchParams(location.search).get('format');
const selected = formatIndex === null ? sample.stored : sample.formatting[Number(formatIndex)].stored;
const finalMessage: Message = { ...selected, type: 'assistant' };
const appended: Message = { ...sample.appended, type: 'user' };
const lastText = sample.live.filter((event: { type: string }) => event.type === 'text').at(-1);
const liveMessage: Message = {
  ...finalMessage,
  isStreaming: true,
  content: sample.live
    .filter((event: { type: string }) => event.type === 'text')
    .map((event: { content?: string }) => event.content ?? '')
    .join(''),
  extra: { ...finalMessage.extra, outputLayout: lastText.extra.outputLayout },
  lifecycle: { ...sample.stored.lifecycle, status: 'processing', completedAt: undefined },
};
useChatStore.setState({ currentThreadId: 'thread', messages: [appended, finalMessage] });
function App() {
  const [settled, setSettled] = useState(!new URLSearchParams(location.search).has('live'));
  const { getCatById } = useCatData();
  const message = settled ? finalMessage : liveMessage;
  return (
    <main style={{ maxWidth: 760, margin: '24px auto', padding: 16 }}>
      <p>受控样例 · 真实发布链产物 · 不连接正式用户或服务</p>
      <ProcessTalkSettings />
      {!settled && (
        <button data-testid="publish-result" onClick={() => setSettled(true)}>
          接收正式结果
        </button>
      )}
      <section data-testid="published-message">
        <MessageViewportBoundary>
          <MessageActions message={message} threadId="thread">
            <ChatMessage
              message={message}
              threadId="thread"
              timelineMessages={formatIndex === null ? [appended, message] : [message]}
              getCatById={getCatById}
              onEditCat={() => undefined}
            />
          </MessageActions>
        </MessageViewportBoundary>
      </section>
      {formatIndex === null && (
        <section data-testid="original-input" style={{ marginTop: 40 }}>
          <ChatMessage
            message={appended}
            threadId="thread"
            timelineMessages={formatIndex === null ? [appended, message] : [message]}
            getCatById={getCatById}
            onEditCat={() => undefined}
          />
        </section>
      )}
    </main>
  );
}
createRoot(document.getElementById('root')!).render(
  <ThemeProvider>
    <CatHueInjector />
    <CoCreatorHueInjector />
    <ThemeApplier />
    <App />
  </ThemeProvider>,
);
