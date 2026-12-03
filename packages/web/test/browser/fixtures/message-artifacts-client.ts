// Isolated synthetic conversation through the production host and built-in themes.
import { createElement, useLayoutEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { HubSocketContext } from '../../../src/components/thread-chat/hub-socket-context';
import type { useWorkspace } from '../../../src/hooks/useWorkspace';
import { fixtureData, fixtureInput, fixtureSidebar, fixtureUi } from '../../../src/pdl/__tests__/chat-fixture';
import { messageQuoteSelection } from '../../../src/pdl/message-selection';
import { mountChat } from '../../../src/pdl/runtime';
import type { FileSelection } from '../../../src/pdl/types';
import { useWorkbenchBindings } from '../../../src/pdl/useWorkbenchBindings';
import { useChatStore } from '../../../src/stores/chatStore';

declare global {
  interface Window {
    artifactFixtureReady: boolean;
    artifactOpenedPath: string;
    artifactOpenedFiles: Array<{ worktreeId: string; path: string; content: string }>;
    artifactReadSelection: (id?: string) => ReturnType<typeof messageQuoteSelection>;
    artifactAdmitQuote: (quote: ReturnType<typeof messageQuoteSelection>) => Promise<unknown>;
  }
}

const data = fixtureData(),
  state = fixtureUi();
const sha = 'f4212a2d84adf58e18fdd04968e988bdab586b02';
const report =
  '已针对 #2128 与 #2130 提交宿主全局修复 [PR #2131](https://github.com/acme/app/pull/2131#issuecomment-42)（HEAD `' +
  sha +
  '`），验证说明见 `docs/SOP.md`。当前等待 CI 与独立审查。';
data.threads[0].title = '交付物引用与持球通知';
data.threads.push({ ...data.threads[0], id: 'other-thread', title: 'Conversation B' });
const quoteCases: Record<string, string> = {
  files: '`docs/SOP.md` and `docs/Latest.md`',
  paths: '`docs/api/index.md` and `docs/web/index.md`',
  paragraphs: 'First paragraph\n\nSecond paragraph PR #12',
  repeated: '`docs/api/index.md` and `docs/api/index.md`',
};
data.messages[1].content = quoteCases[new URLSearchParams(location.search).get('quote-case') || ''] || report;
data.messages.push({
  ...data.messages[1],
  id: 'hold-notice',
  catId: undefined,
  from: { kind: 'system', service: 'hold-ball' },
  content: '等待中：' + report,
  source: { connector: 'hold-ball', label: '持球通知', icon: 'clock' },
});
const conversationMessages = structuredClone(data.messages);
state.draft = { 'chat-input': '草稿保持原样' };
state.workspace = {
  workbench: { fileMode: 'render', wt: 'other-fixture', pane: 'mine', wk: {} },
  preview: {},
  reviews: { works: {}, text: { mode: 'render' } },
};
const workspace = {
  worktrees: [
    { id: 'thread-fixture', name: 'Conversation A' },
    { id: 'other-fixture', name: 'Workbench B' },
  ],
  tree: [],
  loading: false,
  error: null,
  fetchTree: async () => {},
  fetchSubtree: async () => {},
};
let workbench: Record<string, unknown> = {};
let binding: ReturnType<typeof useWorkbenchBindings>, refreshOwners: () => void;
useChatStore.setState({ workspaceWorktreeId: 'other-fixture' });
function WorkbenchOwner() {
  const [, refresh] = useState(0);
  refreshOwners = () => refresh((n) => n + 1);
  const worktreeId = useChatStore((state) => state.workspaceWorktreeId);
  binding = useWorkbenchBindings(
    data,
    {
      ...workspace,
      worktreeId,
    } as unknown as ReturnType<typeof useWorkspace>,
    { git: false, native: false, execution: false, recall: false, file: true },
  );
  useLayoutEffect(() => {
    workbench = binding.data;
    state.workspace!.workbench = binding.state;
    const next = fixtureInput(data);
    port.data = { ...next, project: { ...next.project, workbench } };
    if (window.artifactFixtureReady) window.clowderChat.update(port as never);
  });
  useLayoutEffect(() => {
    const opened = binding.opened;
    if (!opened) return;
    window.artifactOpenedPath = opened.file.path;
    window.artifactOpenedFiles.push({
      worktreeId: opened.worktreeId,
      path: opened.file.path,
      content: opened.file.content,
    });
  }, [binding.opened]);
  return null;
}
const input = fixtureInput(data);
const port = {
  threadId: data.threadId,
  state,
  data: { ...input, project: { ...input.project, workbench } },
  sidebarData: fixtureSidebar(data),
  needed() {},
  attach() {},
  live: () => '',
  file: (s: string) => s,
  navResize: { width: () => 240, min: 160, max: () => 400 },
  richRender: async () => '<math><mi>x</mi></math>',
  async get(path: string) {
    if (path === '/api/workspace/chat-repository')
      return { repository: new URLSearchParams(location.search).get('repo') === 'none' ? null : 'acme/app' };
    if (path === '/api/config/console-themes')
      return { themes: { active: new URLSearchParams(location.search).get('theme') || 'sys:1', customs: [] } };
    if (path.startsWith('/api/console-themes/packages')) return fetch(path).then((r) => r.json());
    if (path === '/api/concierge/work/decisions')
      return {
        identity: { ownerUserId: 'fixture-owner' },
        status: 'available',
        attentionCount: 0,
        page: { offset: 0, limit: 20, hasMore: false },
        items: [],
      };
    if (path === '/api/concierge/confirmations') return { confirmations: [] };
    if (path === '/api/concierge/thread') return { threadId: null };
    if (path === '/api/concierge/work/mentions/last-handling') return { receipt: null };
    if (path === '/api/config/chat-background') return { threads: {} };
    if (path === '/api/config/chat-background/images') return { images: [] };
    if (path === '/api/accounts') return { providers: [] };
    if (path.startsWith('/api/accounts/')) return { selection: { members: [] } };
    if (path === '/api/plugin-manager/plugins') return { plugins: [] };
    if (path === '/api/plugin-manager/pdl') return { fragments: {} };
    return {};
  },
  async post(path: string, _params: unknown, body: unknown) {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Fixture request failed: ' + response.status);
    return response.json();
  },
  async action(
    name: string,
    args: Record<string, string>,
    element?: HTMLElement,
    isCurrent?: () => boolean,
    selectFile?: FileSelection,
  ) {
    if (name === 'thread') {
      data.threadId = args.id;
      data.messages =
        args.id === 'other-thread'
          ? [{ ...conversationMessages[1], content: 'Conversation B current body' }]
          : conversationMessages;
      port.threadId = data.threadId;
      const next = fixtureInput(data);
      port.data = { ...next, project: { ...next.project, workbench: structuredClone(workbench) } };
      port.sidebarData = fixtureSidebar(data);
      window.clowderChat.update(port as never);
      refreshOwners();
      return true;
    }
    if (name === 'fileOpen' || name === 'fileOpenPath')
      return binding.action(name, args, element, isCurrent, selectFile);
  },
};
window.artifactOpenedFiles = [];
const ownerRoot = createRoot(document.body.appendChild(document.createElement('div')));
ownerRoot.render(
  createElement(
    HubSocketContext.Provider,
    {
      value: {
        on: () => () => {},
        emit: () => true,
        retainRoom: () => () => {},
        onConnected: () => () => {},
        connectedSocketId: () => null,
      },
    },
    createElement(WorkbenchOwner),
  ),
);
await new Promise<void>((resolve) => {
  const ready = () => (binding ? resolve() : requestAnimationFrame(ready));
  ready();
});
await mountChat(port as never);
window.artifactFixtureReady = true;
window.artifactReadSelection = (id = 'hold-notice') => {
  const row = document.querySelector<HTMLElement>('[data-stream] > [data-mid="' + id + '"]')!;
  return messageQuoteSelection(data.messages.find((message) => message.id === id)!, row, window.getSelection()!);
};
window.artifactAdmitQuote = (quote) => port.post('/fixture-quote', {}, { content: data.messages[1].content, quote });
