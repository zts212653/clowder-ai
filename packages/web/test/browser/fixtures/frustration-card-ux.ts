// Real backend card builder + real PDL chat host, rendered in a browser without an API server.
// The fixture exists so the frustration card's visual contract (width, hierarchy, hover toolbar,
// button bar, light/dark tokens) is checked against the same code path the product uses.
import { createCatId, type FrustrationIssue } from '@cat-cafe/shared';
import { buildFrustrationIssueCard } from '../../../../api/src/domains/cats/services/frustration/frustration-card-builder';
import { fixtureData, fixtureInput, fixtureSidebar, fixtureUi } from '../../../src/pdl/__tests__/chat-fixture';
import { chatModels } from '../../../src/pdl/chat-models';

// Classic PDL scripts share the page's global lexical scope.
declare const S: Record<string, Record<string, unknown>>;
declare function pdlRegister(fragment: unknown, pluginId: string, plugin: unknown, changed: () => void): void;

type FixturePort = {
  threadId: string;
  data: unknown;
  state: unknown;
  sidebarData: unknown;
  models: unknown;
  exportReady: Promise<void>;
  needed: () => void;
  attach: () => void;
  live: () => string;
  file: (path: string) => string;
  terminal: () => Promise<Record<string, () => void>>;
  richRender: () => Promise<string>;
  navResize: { width: () => number; min: number; max: () => number };
  get: (path: string, params?: Record<string, string>, options?: unknown) => Promise<unknown>;
  post: (path: string, params: Record<string, unknown>, body: unknown) => Promise<unknown>;
  action: (name: string, args: Record<string, string>) => Promise<unknown>;
};

(async () => {
  const w = window as unknown as Record<string, unknown>;
  // Optional real plugin panel used by the external evidence run; the committed
  // fixture falls back to a tiny placeholder frame.
  const intentVariant = new URLSearchParams(location.search).get('intentVariant');
  const injectedPanels = w.__intentPluginPanelPanels as Record<string, string> | undefined;
  const injectedPanel = injectedPanels?.[intentVariant ?? ''] ?? w.__intentPluginPanelHtml;
  const data = fixtureData();
  const issue: FrustrationIssue = {
    issueId: 'fi_card_ux',
    status: 'draft',
    threadId: data.threadId,
    userId: 'fixture-owner',
    catId: createCatId('codex'),
    invocationId: 'inv-fixture',
    signalType: 'cli_error',
    signalDetail: {
      reasonCode: 'quota_exceeded',
      publicSummary: 'API 配额已用尽，本次回复没有生成。',
      publicHint: '额度会在下一次窗口重置；想马上继续，可以在 设置 › 账户 里切换到其它账号。',
    },
    context: {
      recentMessages: [
        { role: 'user', content: '把刚才那份方案改成三页。', timestamp: 1793664000000 },
        { role: 'cat', content: '   ', timestamp: 1793664001000 },
        { role: 'cat', content: '', timestamp: 1793664002000 },
        { role: 'user', content: '怎么没反应？', timestamp: 1793664003000 },
      ],
      errorLogs:
        'Error: 429 quota exceeded\n  at provider.request (cli-runtime:118)\n  at runTurn (cli-runtime:64)\n' +
        `${'detail: upstream quota window exhausted\n'.repeat(8)}`,
    },
    createdAt: Date.now(),
  };
  const card = buildFrustrationIssueCard(issue);
  data.messages = [
    {
      id: 'user-before',
      type: 'user',
      content: '把刚才那份方案改成三页。',
      timestamp: 1793664000000,
    },
    {
      id: 'frustration-1',
      type: 'connector',
      from: { kind: 'system', service: 'frustration-detector' },
      content: '[自动检测] 检测到可能的问题，已自动整理上下文。',
      timestamp: 1793664004000,
      source: {
        connector: 'frustration-auto-issue',
        label: '自动诊断',
        icon: 'search',
      },
      extra: { rich: { v: 1, blocks: [card] } },
    },
  ];
  const input = fixtureInput(data);
  const project = input.project as Record<string, unknown>;
  project.chatOwners = {
    vote: { threadId: data.threadId, value: null },
    proposals: { 'frustration-1': { load: '', value: { issue } } },
    bundles: {},
    queueTargets: {},
    delivery: {},
    repeatReceipts: {},
    deliveryErrors: {},
    proposalErrors: {},
  };
  const state = fixtureUi();
  state.draft = { 'chat-input': '' };
  const port: FixturePort = {
    threadId: data.threadId,
    data: input,
    state,
    sidebarData: fixtureSidebar(data),
    models: chatModels,
    exportReady: Promise.resolve(),
    needed() {},
    attach() {},
    live() {
      return '';
    },
    file: (path: string) => path,
    terminal: async () => ({
      write() {},
      reset() {},
      set() {},
      fit() {},
      dispose() {},
      onData() {},
      onResize() {},
    }),
    richRender: async () => '',
    navResize: { width: () => 240, min: 160, max: () => 400 },
    async get(path: string, params?: Record<string, string>) {
      if (/^\/api\/plugins\/[^/]+\/panel$/u.test(path))
        return { html: typeof injectedPanel === 'string' ? injectedPanel : '<p>反馈面板</p>' };
      if (path.startsWith('/api/console-themes/packages')) {
        const url = new URL(path, location.origin);
        if (params && Object.keys(params).length) url.search = new URLSearchParams(params).toString();
        const response = await fetch(url);
        if (!response.ok) throw new Error(`Theme fixture HTTP ${response.status}`);
        return response.json();
      }
      if (path === '/api/config/console-themes') return { themes: null };
      if (path === '/api/config/chat-background/images') return { images: [] };
      if (path === '/api/config/chat-background') return { threads: {} };
      if (path === '/api/accounts') return { providers: [] };
      if (path.endsWith('/members')) return { selection: { members: [] } };
      if (path === '/api/concierge/work/decisions')
        return { status: 'available', items: [], page: { offset: 0, limit: 20, hasMore: false } };
      if (path === '/api/concierge/confirmations') return { confirmations: [] };
      if (path === '/api/concierge/thread') return { threadId: null };
      if (path === '/api/concierge/work/mentions/last-handling') return { receipt: null };
      return {};
    },
    async post(path: string, _params: Record<string, unknown>, _body: unknown) {
      if (/^\/api\/plugins\/[^/]+\/.+$/u.test(path))
        return {
          result: {
            targets: [{ id: 'github', label: 'GitHub', configured: true }],
            clients: [],
            items: [],
            journal: null,
            // The intern variant's bootstrap shape; both variants are satisfied by one stub.
            settings: { project: 'fixture/project', issueCreateUrl: 'https://example.test/issues/new' },
            draft: null,
          },
        };
      return {};
    },
    async action(name: string) {
      if (name === 'proposalOwnerDecide') return { ok: true };
      return true;
    },
  };
  const chat = w.clowderChat as {
    start: (port: FixturePort, models: unknown) => Promise<void>;
  };
  await chat.start(port, chatModels);
  // Host intent dispatch fixtures: one installed declarer per mutually-exclusive
  // variant, so the card's neutral issueReport handoff can be exercised without
  // any Host source naming a plugin id.
  const variant = new URLSearchParams(location.search).get('intentVariant');
  if (variant === 'public' || variant === 'intern') {
    const pk = variant === 'public' ? 'official.feedback' : 'official.feedback-intern';
    const node = variant === 'public' ? 'feedback.panel' : 'feedbackIntern.panel';
    const popup = variant === 'public' ? 'feedback' : 'feedbackIntern';
    S.plugins = { ...S.plugins, [pk]: { installed: true, on: true } };
    pdlRegister(
      {
        ns: variant === 'public' ? 'feedback' : 'feedbackIntern',
        intents: { issueReport: { open: { node, as: 'float' } } },
        popups: { [popup]: { at: 'center' } },
        views: {
          [node]: {
            type: 'frame',
            popup,
            ...(typeof injectedPanel === 'string' ? { html: { request: 'panel' } } : { html: '<p>反馈面板</p>' }),
            title: '反馈',
          },
        },
        ...(typeof injectedPanel === 'string' ? { requests: { panel: { path: 'panel' } } } : {}),
      },
      pk,
      { pluginId: pk },
      () => {},
    );
  }
  w.themeReady = true;
})().catch((error) => {
  (window as unknown as Record<string, unknown>).themeError = String(
    (error as Error)?.stack || (error as Error)?.message || error,
  );
  console.error(error);
});
