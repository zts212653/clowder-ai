// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { runInContext } from 'node:vm';
import {
  type ApprovalHubItem,
  type ArtifactReviewView,
  type RuntimeInteractionRecord,
  videoProjectDocumentSchema,
  workspaceContentReviewSchema,
} from '@cat-cafe/shared';
import { describe, expect, it, vi } from 'vitest';
import { initial as artworkReviewFixture } from '@/components/content-review/__tests__/review-command.fixture';
import { artifactRoundRequestSource } from '@/components/content-review/artifact-modification-source';
import { CLIENT_OPTIONS, carrierOptionsForClient, initialState } from '@/components/hub-cat-editor.model';
import { model as teamModel } from '@/components/routing-context/__tests__/team-panel-fixtures';
import { type RuntimeChoice, runtimeDefaults } from '@/components/settings/members/member-runtime-draft';
import {
  CHAT_THREAD_ROUTE_EVENT,
  getThreadIdFromPathname,
  pushThreadRouteWithHistory,
  subscribeBrowserThreadRoute,
} from '@/components/ThreadSidebar/thread-navigation';
import { apiFetch } from '@/utils/api-client';
import type { ApiSessionIdentity } from '@/utils/api-session-identity';
import { parseThemeManifest } from '../../../../api/src/domains/console-themes/packages';
import { readZip } from '../../../../api/src/domains/console-themes/zip';
import { digest as filmDigest, project as filmDocument } from '../../../../shared/src/__tests__/video-project.fixtures';
import { screening as filmScreening } from '../../../../shared/src/__tests__/video-project-screening.fixtures';
import { chatModels, composerTrigger } from '../chat-models';
import { detectNativeMembers } from '../member-actions';
import { request } from '../owner-api';
import { scriptSources } from '../runtime';
import type { useChatOwnerBindings } from '../useChatOwnerBindings';
import { opinionComparison } from '../useFilmBindings';
import { recallSourceRecords } from '../useRecallBindings';
import type { SidebarOwner, SidebarSource } from '../useSidebarBindings';
import { builtinThemes, defaultThemePdl } from './builtin-theme';
import { fixtureData, fixtureInput, fixtureSidebar, fixtureUi } from './chat-fixture';
import {
  consoleValue,
  fixtureHomeSource,
  fixtureTerminalSource,
  fixtureWorkbenchSource,
  fixtureWorkspace,
  ownerFunctions,
} from './owner-console';
import { environmentSummaryFixture, ownerData, settingsInput, systemSummaryFixture } from './owner-fixtures';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the jsdom window is loaded untyped
function declaredMenu(w: any, action: string, scope = '') {
  const nodes = Array.from(w.document.querySelectorAll(scope + '[data-menu]')) as HTMLElement[];
  const trigger = nodes.find((el) => {
    const items = w.eval('menuItems(' + JSON.stringify(el.dataset.menu) + ',' + JSON.stringify(el.dataset) + ')');
    return items.some((item: { act: string }) => item.act === action);
  })!;
  expect(trigger).toBeDefined();
  w.menuTrigger = trigger;
  w.eval('A.menu(actionArgs(window.menuTrigger),window.menuTrigger)');
  return w.eval('S.menu.items');
}
const { JSDOM } = createRequire(import.meta.url)('jsdom');
vi.mock('@/utils/api-client', () => ({
  apiFetch: vi.fn(),
  API_URL: 'https://api.test',
}));
type EngineData = Window['clowderChat'];
type FixtureApi = {
  themeReadScope?: Parameters<EngineData['start']>[0]['themeReadScope'];
  readDefaultTheme?: () => Promise<unknown>;
  get: (path: string, params?: Record<string, string>) => Promise<unknown>;
  post: (path: string, params: Record<string, string>, body: unknown) => Promise<unknown>;
  action: (name: string, args: Record<string, string>, element?: HTMLElement) => unknown;
};

function contentRuntimeFilm(contentRef = 'project', screeningId = 'old') {
  const nextDigest = `sha256:${'b'.repeat(64)}`;
  const original = filmScreening();
  const first = {
    ...original,
    id: screeningId,
    title: 'Old input',
    input: { contentRef, ownerRevision: 1, blobDigest: filmDigest },
    mapping: { ...original.mapping, segments: [{ ...original.mapping.segments[0], mediaStartPts: 7680 }] },
  };
  const second = {
    ...original,
    id: 'new',
    title: 'New input',
    operationId: 'register-new',
    input: { contentRef, ownerRevision: 2, blobDigest: nextDigest },
    mapping: { ...original.mapping, segments: [{ ...original.mapping.segments[0], mediaStartPts: 38400 }] },
  };
  const document = videoProjectDocumentSchema.parse({
    ...filmDocument(),
    title: 'Owner film',
    screenings: [first, second],
    timeline: { ...filmDocument().timeline, scenes: [{ id: 'scene-1', label: 'Common scene' }] },
  });
  const head = { contentRef, ownerRevision: 3, blobDigest: filmDigest, document };
  const review = workspaceContentReviewSchema.parse({
    version: 1,
    reviewId: 'review-film',
    ownerUserId: 'owner',
    contentRef,
    revision: 1,
    source: {
      kind: 'video-project',
      contentRef,
      ownerRevision: 3,
      revision: filmDigest,
      mime: 'application/vnd.cat-cafe.video-project+json',
    },
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    annotations: [first, second].map((screen, index) => ({
      id: index ? 'opinion-new' : 'opinion-old',
      body: index ? 'New opinion' : 'Old opinion',
      state: 'open',
      author: { kind: 'human', actorId: 'owner' },
      anchor: {
        kind: 'video-project',
        baseRevision: screen.input.blobDigest,
        baseOwnerRevision: screen.input.ownerRevision,
        target: { kind: 'project' },
      },
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      replies: [],
      projectHistory: index
        ? undefined
        : [
            {
              kind: 'addressed',
              actor: { kind: 'cat', actorId: 'codex' },
              at: new Date(1).toISOString(),
              operationId: 'addressed',
              result: { contentRef, ownerRevision: 2, blobDigest: nextDigest, operationId: 'render-new' },
            },
          ],
    })),
  });
  const facts = (at: number) => ({
    scenePositions: { 'scene-1': at },
    segmentPositions: { 0: at },
    annotationTimes: {},
  });
  return {
    projects: [head],
    load: '',
    selected: {
      head,
      input: { ...head, ownerRevision: 1 },
      descriptor: { screening: first, mediaUrl: `https://api.test/${screeningId}.mp4` },
      review: {
        ...review,
        annotations: review.annotations.map((annotation) => ({
          ...annotation,
          sourceComparison: opinionComparison(annotation, head),
        })),
      },
      sync: null,
      facts: facts(0.5),
    },
    reference: {
      input: { ...head, ownerRevision: 2, blobDigest: nextDigest },
      descriptor: { screening: second, mediaUrl: 'https://api.test/new.mp4' },
      facts: facts(2.5),
    },
  };
}

function contentRuntimeReviews(view: ArtifactReviewView | null = null) {
  const work = {
    type: 'image',
    name: 'Frozen work',
    catId: 'codex',
    createdAt: 1,
    sourceMessageId: 'source-reply',
    threadId: 'source-thread',
    threadTitle: 'Source owner thread',
    navigationId: 'work-one',
    ref: 'content:work-one',
    url: '/uploads/owner.png',
    work: {
      contentRef: view?.review.contentRef ?? 'work-one',
      ownerRevision: view?.review.rounds.at(-1)!.asset.ownerRevision ?? 3,
      currentOwnerRevision: view?.review.rounds.at(-1)!.asset.ownerRevision ?? 3,
    },
    sourceFacts: {
      content: { kind: 'image' },
      fileSource: { kind: 'url', url: '/uploads/owner.png' },
      fileUrl: 'https://api.test/uploads/owner.png',
      mediaUrl: 'https://api.test/uploads/owner.png',
    },
  };
  return {
    artifacts: { works: [work], complete: true, loading: false, error: false },
    global: { works: [work], artifacts: [work], complete: true, loading: false, error: false },
    recentOwners: [],
    globalEnabled: true,
    widgets: {},
    openedWork: { artifact: work },
    workMetadata: null,
    text: { content: null, loading: false, error: false },
    contexts: [],
    load: '',
    history: { entries: [], nextCursor: null },
    historyLoad: '',
    error: '',
    reviewId: view?.review.reviewId ?? null,
    round: view?.review.rounds.at(-1)?.number ?? null,
    review: view && {
      view,
      round: view.review.rounds.at(-1)!.number,
      src: 'https://api.test/review.png',
      download: 'https://api.test/review.png',
    },
    requestSources: Object.fromEntries(
      (view?.review.rounds ?? []).map((round) => [round.number, artifactRoundRequestSource(view!, round)]),
    ),
    modification: null,
  };
}

async function boot(
  exportMids?: string[],
  prepare?: (data: ReturnType<typeof fixtureData>, ui: ReturnType<typeof fixtureUi>) => void,
  richRenderer?: () => Promise<string>,
  project: Record<string, unknown> | ((engine: EngineData) => Record<string, unknown>) = {},
  setupApi?: (port: FixtureApi, w: Window & typeof globalThis) => void,
  local: Record<string, unknown> = {},
  projectSource: Record<string, unknown> = {},
  address = '',
) {
  const dom = new JSDOM('<!doctype html><div id="app"></div>', {
    url:
      exportMids === undefined ? 'https://pdl.test/' + address : 'https://pdl.test/?messageId=reply-1#export-pdl-test',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  for (const [key, value] of Object.entries(local))
    w.localStorage.setItem('clowder-proto3:' + key, JSON.stringify(value));
  const errors = vi.spyOn(w.console, 'error').mockImplementation(() => {});
  w.document.documentElement.style.setProperty('--hold-toast', defaultThemePdl().tokens.base['--hold-toast']);
  await new Promise<void>((resolve) => w.document.addEventListener('DOMContentLoaded', resolve, { once: true }));
  // jsdom lacks browser rendering APIs; this test verifies DOM/actions, never visual layout.
  w.document.timeline = { currentTime: 0 };
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  w.CSS = { escape: (s: string) => s, supports: () => true };
  w.HTMLElement.prototype.getAnimations = () => [];
  w.HTMLElement.prototype.showPopover = () => {};
  w.HTMLElement.prototype.hidePopover = () => {};
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  w.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  w.document.getAnimations = () => [];
  w.document.fonts = { ready: Promise.resolve() };
  const context = dom.getInternalVMContext();
  const appendToHead = w.document.head.appendChild.bind(w.document.head);
  w.document.head.appendChild = (node: Node) => {
    if (node.nodeName === 'STYLE') return node; // jsdom cannot parse the theme's browser CSS.
    const appended = appendToHead(node);
    if (node.nodeName === 'SCRIPT' && node.textContent) runInContext(node.textContent, context);
    return appended;
  };
  for (const source of scriptSources)
    runInContext(readFileSync(path.join(process.cwd(), 'public', source), 'utf8'), context, {
      filename: source,
    });
  const terminals = new Map<
    string,
    {
      write: ReturnType<typeof vi.fn>;
      data?: (data: string) => void;
      resize?: (size: { cols: number; rows: number }) => void;
    }
  >();
  w.testTerminal = async (el: HTMLElement) => {
    const terminal = {
      write: vi.fn(),
      data: undefined as ((value: string) => void) | undefined,
      resize: undefined as ((size: { cols: number; rows: number }) => void) | undefined,
    };
    terminals.set(el.dataset.terminal!, terminal);
    return {
      write: terminal.write,
      reset: vi.fn(),
      set: vi.fn(),
      fit: vi.fn(),
      dispose: vi.fn(),
      onData: (fn: (value: string) => void) => {
        terminal.data = fn;
      },
      onResize: (fn: (size: { cols: number; rows: number }) => void) => {
        terminal.resize = fn;
      },
    };
  };
  w.eval('platformProvide({terminal:window.testTerminal})');
  const data = fixtureData(),
    ui = fixtureUi();
  data.forwardingBlocked = false;
  prepare?.(data, ui);
  ui.draft = { 'chat-input': data.input };
  const initial = typeof project === 'function' ? project(w.clowderChat) : project;
  const workspace = (initial.workbenchState ?? {}) as Record<string, unknown>;
  const defaults = fixtureWorkspace();
  for (const [key, value] of Object.entries(defaults)) if (!(key in workspace)) workspace[key] = value;
  const works = initial.worksState ?? workspace.wk;
  workspace.wk = works;
  ui.workspace = {
    workbench: workspace,
    preview: initial.previewState ?? {},
    reviews: { works, text: initial.workTextState ?? { mode: 'render' } },
  };
  const pushClient = { isSupported: false, permission: 'unsupported', isSubscribed: false, worker: 'unsupported' };
  const action = vi.fn<FixtureApi['action']>((name) => (name === 'pushClientRead' ? pushClient : undefined));
  const buildModels = vi.fn(() => {
    throw new Error('VMs must read held data, never the host model builder');
  });
  const sidebarOwner = (typeof project === 'function' ? project(w.clowderChat) : project).sidebarOwner as
    | (SidebarOwner & { classification?: SidebarSource['classification'] })
    | undefined;
  // These renderer cases supply contract VMs; owner-console tests exercise raw receipts and projection.
  const viewFixture = () => (typeof project === 'function' ? project(w.clowderChat) : project);
  Object.assign(ui.voice, viewFixture().voiceState);
  Object.assign(ui.m, viewFixture().memoryState);
  const fixtureVM: Record<string, string> = {
    team: 'cafeWsTeam',
    signals: 'cafeWsSignals',
    ops: 'cafeWsOps',
    voice: 'voice',
    desktop: 'desktopSystem',
    sources: 'evidenceCards',
    general: 'systemGeneral',
    memory: 'cafeMemory',
    trash: 'cafeTrash',
  };
  for (const [owner, suffix] of Object.entries(ownerFunctions)) {
    if (['memoryExplore', 'sources'].includes(owner)) continue;
    const original = w['project' + suffix];
    w['project' + suffix] = (raw?: object, ...args: unknown[]) => {
      if (raw) return original(raw, ...args);
      const views = w.eval('chatDataCopy(chatDataSnapshot.testOwnerViews)');
      return Object.assign(fixtureVM[owner] in views ? {} : original(raw, ...args), views);
    };
  }
  let input: Record<string, unknown> = {
    ...fixtureInput(data),
    project: { ...fixtureInput(data).project, workbench: fixtureWorkbenchSource(data), ...projectSource },
  };
  const port = {
    readDefaultTheme: undefined as FixtureApi['readDefaultTheme'],
    needed: vi.fn(),
    threadId: data.threadId,
    exportMids,
    exportReady: Promise.resolve(),
    state: ui,
    get data(): Record<string, unknown> {
      input.testOwnerViews = viewFixture();
      return input;
    },
    set data(value: Record<string, unknown>) {
      const project = value.project as Record<string, object>;
      input = {
        ...value,
        project: {
          ...project,
          ...('settings' in project ? { settings: { ...settingsInput(), ...project.settings } } : {}),
        },
      };
    },
    sidebarData: fixtureSidebar(data, {
      owner: sidebarOwner ?? null,
      ...(sidebarOwner?.classification ? { classification: sidebarOwner.classification } : {}),
    }),
    models: buildModels,
    action: action as FixtureApi['action'],
    get: vi.fn<FixtureApi['get']>(async (path: string) => {
      if (path === '/api/agent-providers') return { libraries: [] };
      if (path === '/api/accounts') return { providers: [] };
      if (/^\/api\/accounts\/(codex|claude|agy)\/members$/.test(path)) return { selection: { members: [] } };
      return path === '/api/config/env-summary?surface=system'
        ? systemSummaryFixture()
        : path === '/api/config/env-summary'
          ? environmentSummaryFixture()
          : path === '/api/concierge/work/decisions'
            ? {
                status: 'available',
                identity: { ownerUserId: 'owner' },
                items: [],
                page: { offset: 0, limit: 20, hasMore: false },
              }
            : path === '/api/concierge/confirmations'
              ? { confirmations: [] }
              : path === '/api/concierge/thread'
                ? { threadId: null }
                : path === '/api/concierge/work/mentions/last-handling'
                  ? { receipt: null }
                  : path === '/api/config/console-themes'
                    ? { themes: { active: 'sys:1', customs: [] } }
                    : path === '/api/console-themes/packages'
                      ? builtinThemes.list().then((packages) => ({ packages }))
                      : path.startsWith('/api/console-themes/packages/')
                        ? builtinThemes.read(path.slice('/api/console-themes/packages/'.length))
                        : path === '/api/config/chat-background'
                          ? { threads: {} }
                          : path === '/api/config/chat-background/images'
                            ? { images: [] }
                            : path === '/api/plugin-manager/plugins'
                              ? { plugins: [] }
                              : path === '/api/plugin-manager/pdl'
                                ? { fragments: {} }
                                : path.startsWith('/api/plugin-manager/pdl/') && path.endsWith('/index')
                                  ? { fragment: null }
                                  : path.startsWith('/api/plugin-manager/pdl/')
                                    ? {}
                                    : path === '/api/push/status'
                                      ? {
                                          capability: {
                                            enabled: false,
                                            vapidPublicKeyConfigured: false,
                                            pushServiceConfigured: false,
                                          },
                                          subscription: { count: 0, targets: [] },
                                          delivery: {
                                            lastResult: 'not_attempted',
                                            lastAttemptAt: null,
                                            lastHttpStatus: null,
                                            lastError: null,
                                          },
                                          errorHints: [],
                                        }
                                      : undefined;
    }),
    post: vi.fn(async () => undefined),
    file: (s: string) => (s ? new URL(s, 'https://api.test').href : ''),
    richRender: vi.fn(richRenderer ?? (async () => '<math><mi>x</mi></math>')),
    terminal: w.testTerminal,
    navResize: { width: () => 240, min: 160, max: () => 400 },
    attach: vi.fn(),
    live: () => '',
  };
  function push() {
    if (ui.draft!['chat-input'] !== data.input) {
      ui.draft!['chat-input'] = data.input;
      w.clowderChat.emit('composer:changed', undefined);
    }
    port.data = { ...port.data, chat: fixtureInput(data).chat };
    port.sidebarData = { ...port.sidebarData, ...fixtureSidebar(data, { owner: port.sidebarData.owner }) };
    w.clowderChat.update(port);
  }
  setupApi?.(port, w);
  const command = port.action;
  port.action = async (...args) => {
    try {
      if (args[0] === 'settingsEnvRead') {
        const env = await port.get('/api/config/env-summary'),
          project = port.data.project as Record<string, object>;
        port.data = { ...port.data, project: { ...project, settings: { ...project.settings, env } } };
        return true;
      }
      if (args[0] === 'settingsSystemRead') {
        const system = await port.get('/api/config/env-summary?surface=system'),
          project = port.data.project as Record<string, object>;
        port.data = { ...port.data, project: { ...project, settings: { ...project.settings, system } } };
        return true;
      }
      if (args[0] === 'settingsPluginsRead') {
        const plugins = (await port.get('/api/plugin-manager/plugins')) as { plugins: unknown[] };
        const project = port.data.project as Record<string, object>;
        port.data = {
          ...port.data,
          project: { ...project, settings: { ...project.settings, plugins } },
        };
        // The settings binding returns the rows for an inventory-only read, exactly as the host does.
        return plugins.plugins;
      }
      if (args[0] === 'settingsPluginDetailRead') {
        const id = args[1].id,
          response = (await port.get('/api/plugin-manager/plugins/' + encodeURIComponent(id))) as { plugin: object };
        const project = port.data.project as Record<string, object>,
          settings = project.settings as ReturnType<typeof settingsInput>;
        port.data = {
          ...port.data,
          project: {
            ...project,
            settings: {
              ...settings,
              pluginDetails: { ...settings.pluginDetails, [id]: response.plugin },
              pluginLibraries: { ...settings.pluginLibraries, [id]: [] },
            },
          },
        };
        return true;
      }
      return await command(...args);
    } finally {
      push();
    }
  };
  await w.clowderChat.start(port, chatModels, port.readDefaultTheme).catch((error: unknown) => {
    dom.window.close();
    throw error;
  });
  if ('desktopUpdateState' in viewFixture())
    w.eval('S.desktopUpdate = chatDataCopy(chatDataSnapshot.testOwnerViews.desktopUpdateState)');
  if (!richRenderer) await w.__settled();
  return { dom, w, data, ui, action, port, errors, buildModels, push, terminals };
}

it('binds to the current chat root when the engine loads before the host mounts', async () => {
  const { dom, w } = await boot(undefined, undefined, undefined, {}, (_, win) => {
    const mount = win.document.createElement('div');
    mount.id = 'app';
    win.document.getElementById('app')?.replaceWith(mount);
  });
  try {
    expect(w.document.getElementById('app').childElementCount).toBeGreaterThan(0);
  } finally {
    dom.window.close();
  }
});

it.each(['sys:1', 'pkg:test-overlay'])('keeps a normal sidebar refresh quiet in %s', async (active) => {
  const { dom, w, action, port } = await boot(undefined, undefined, undefined, {}, (fixture) => {
    const get = fixture.get;
    fixture.get = (path, params) =>
      path === '/api/config/console-themes' ? Promise.resolve({ themes: { active, customs: [] } }) : get(path, params);
  });
  const original = port.sidebarData;
  try {
    w.clowderChat.pushSidebar({ ...original, threads: [], load: 'loading', readState: 'loading' });
    expect(w.eval("pdlView('nav.threads')")).toContain('加载中');
    w.clowderChat.pushSidebar({ ...original, threads: [], load: 'error', readState: 'error' });
    await w.__settled();
    expect(w.eval("pdlView('nav.threads')")).toContain('会话列表加载失败。');
    const retry = w.document.querySelector('[data-act="sidebarRetry"]');
    expect(retry?.textContent).toBe('重试');
    retry.click();
    await w.__settled();
    expect(action).toHaveBeenCalledWith('sidebarRetry', {}, undefined);

    w.clowderChat.pushSidebar({ ...original, load: '', readState: 'refreshing' });
    const updating = w.eval("pdlView('nav.threads')");
    expect(updating).toContain('对话绑定验收');
    expect(updating).not.toContain('正在更新会话列表…');
    expect(updating).not.toContain('sidebarRetry');
    w.clowderChat.pushSidebar({ ...original, load: '', readState: 'stale' });
    expect(w.eval("pdlView('nav.threads')")).toContain('会话列表更新失败，显示上次结果。');
    expect(w.eval("pdlView('nav.threads')")).toContain('对话绑定验收');
    expect(w.eval("pdlView('nav.threads')")).toContain('sidebarRetry');
    w.clowderChat.pushSidebar({ ...original, threads: [], load: '', readState: 'empty' });
    expect(w.eval("pdlView('nav.threads')")).toContain('暂无会话。');
    expect(w.eval("pdlView('nav.threads')")).not.toContain('sidebarRetry');
  } finally {
    dom.window.close();
  }
});

it.each([
  { active: 'sys:1', view: 'works.recent' },
  { active: 'pkg:test-overlay', view: 'works.recent' },
])('offers All Works without retry for an incomplete recent read in $active', async ({ active, view }) => {
  const { dom, w } = await boot(
    undefined,
    (data) => {
      data.threadId = 'default';
    },
    undefined,
    {},
    (fixture) => {
      const get = fixture.get;
      fixture.get = (path, params) =>
        path === '/api/config/console-themes'
          ? Promise.resolve({ themes: { active, customs: [] } })
          : get(path, params);
    },
    {},
    { recentWorks: { projectId: null, load: 'partial', artifacts: [] } },
  );
  try {
    const section = w.document.createElement('div');
    section.innerHTML = w.eval('pdlView(' + JSON.stringify(view) + ')');
    expect(section.textContent).toContain('暂未确认近期作品，可到全部作品查看更多记录。');
    expect(section.querySelector('[data-act="wsTool"][data-k="works-t"]')?.textContent).toContain('全部');
    expect(section.querySelector('[data-act="cafeRwRetry"]')).toBeNull();
  } finally {
    dom.window.close();
  }
});

it('renders per-message usage only when the completed assistant response recorded it', async () => {
  const { dom, w, data, push } = await boot();
  try {
    const reply = () => w.document.querySelector('[data-mid="reply-1"], [data-run="reply-1"]');
    const metadata = {
      provider: 'native-cli',
      model: 'fixture-model',
      usage: {
        inputTokens: 0,
        outputTokens: 22,
        totalTokens: 22,
        cacheReadTokens: 14,
        costUsd: 0.0004,
        costEstimated: true,
        durationMs: 0,
      },
    };
    expect(reply()?.textContent).not.toContain('输出 22 tokens');

    data.messages[1] = { ...data.messages[1], isStreaming: true, metadata };
    push();
    await w.__settled();
    expect(reply()?.textContent).not.toContain('输出 22 tokens');

    data.messages[1] = { ...data.messages[1], isStreaming: false };
    push();
    await w.__settled();
    expect(reply()?.textContent).toContain(
      '输入 0 tokens · 输出 22 tokens · 缓存读取 14 tokens · 估算费用 $0.0004 · 耗时 0ms',
    );

    for (const usage of [
      { outputTokens: 2, totalTokens: 9 },
      { inputTokens: 1, outputTokens: 2, totalTokens: 9 },
    ]) {
      data.messages[1] = { ...data.messages[1], metadata: { ...metadata, usage } };
      push();
      await w.__settled();
      expect(reply()?.textContent).toContain('输出 2 tokens · 合计 9 tokens');
    }

    data.messages[1] = { ...data.messages[1], metadata: { ...metadata, usage: {} } };
    push();
    await w.__settled();
    expect(reply()?.textContent).not.toContain('输出 2 tokens');
  } finally {
    dom.window.close();
  }
});

it.each([
  { label: 'missing from the catalog', status: 404, catalogMissing: true, missing: true },
  { label: 'removed between listing and loading', status: 404, catalogMissing: false, missing: true },
  { label: 'temporarily unreadable', status: 503, catalogMissing: false, missing: false },
])('starts with the built-in theme when the active package is $label', async ({ status, catalogMissing, missing }) => {
  const preferencesPath = '/api/config/console-themes';
  const packagesPath = '/api/console-themes/packages';
  const id = 'test-overlay';
  let readStatus: number | null = status;
  const selected = 'pkg:' + id;
  const customs = [{ id: 'saved-custom', name: 'Saved custom', full: {}, base: { v: 4, views: {}, slots: {} } }];
  let saved = { active: selected, customs };
  const writes = vi.fn();
  const setup = (port: FixtureApi) => {
    const { get, post } = port;
    port.get = async (pathname, params) => {
      if (pathname === preferencesPath) return { themes: saved };
      if (pathname === packagesPath && catalogMissing) {
        return { packages: (await builtinThemes.list()).filter((pkg) => pkg.id !== id) };
      }
      if (pathname === packagesPath + '/' + id && readStatus !== null) {
        throw Object.assign(new Error('Theme package unavailable'), { status: readStatus });
      }
      return get(pathname, params);
    };
    port.post = async (pathname, params, body) => {
      if (pathname !== preferencesPath) return post(pathname, params, body);
      saved = (body as { themes: typeof saved }).themes;
      writes(saved);
      return { themes: saved };
    };
  };

  const open = () => boot(undefined, undefined, undefined, {}, setup);
  const first = await open();
  try {
    const reload = vi.fn();
    first.dom.virtualConsole.on('jsdomError', reload);
    first.w.eval('pdlThemeSync()');
    await first.w.eval('THEMES_WRITE');
    await Promise.resolve();
    expect(reload).not.toHaveBeenCalled();
    expect(first.w.eval('PACK_LOADED')).toBeNull();
    expect(first.w.eval('PDL_THEME.id')).toBe('default');
    expect(first.w.eval('PACK_LIST.map((pkg) => pkg.id)').includes(id)).toBe(!missing);
    expect(first.w.eval('pdlThemes().active')).toBe(missing ? 'sys:1' : selected);
    expect(saved).toEqual({ active: missing ? 'sys:1' : selected, customs });
    expect(writes).toHaveBeenCalledTimes(missing ? 1 : 0);
  } finally {
    first.dom.window.close();
  }

  readStatus = null;
  const restarted = await open();
  try {
    expect(restarted.w.eval('pdlThemes().active')).toBe(missing ? 'sys:1' : selected);
    expect(restarted.w.eval('PDL_THEME.id')).toBe(missing ? 'default' : id);
    expect(writes).toHaveBeenCalledTimes(missing ? 1 : 0);
  } finally {
    restarted.dom.window.close();
  }
});

it('dismisses the update notice for this document while keeping the chat read-only', async () => {
  const { dom, w, data, action, push } = await boot();
  const document: Document = w.document;
  const reload = () => document.querySelector<HTMLButtonElement>('button[data-act="runtimeReload"]');
  try {
    expect(reload()).toBeNull();
    data.updateRequired = true;
    data.readonly = true;
    data.forwardingBlocked = true;
    push();
    await w.__settled();
    const notice = reload()?.closest('.notice');
    expect(notice?.textContent).toContain('页面需要更新');
    const close = notice?.querySelector<HTMLButtonElement>('button[aria-label="关闭版本更新提示"]');
    expect(close).toBeInstanceOf(w.HTMLButtonElement);
    reload()?.click();
    await vi.waitFor(() =>
      expect(action).toHaveBeenCalledWith(
        'runtimeReload',
        expect.objectContaining({ act: 'runtimeReload' }),
        undefined,
      ),
    );

    action.mockClear();
    close?.click();
    await w.__settled();
    expect(reload()).toBeNull();
    expect(action).not.toHaveBeenCalledWith('runtimeReload', expect.anything(), undefined);
    expect(w.eval('VM.runtimeConnection()')).toMatchObject({
      updateRequired: true,
      canReload: true,
      isReadonly: true,
      forwardingBlocked: true,
    });
    expect(w.eval('VM.chatComposer().send')).toMatchObject({ disabled: true, reason: 'readonly' });

    w.eval("go('members'); go('chat')");
    push();
    await w.__settled();
    expect(document.querySelector('#stream')).toBeTruthy();
    expect(reload()).toBeNull();
  } finally {
    dom.window.close();
  }
});

it('keeps the workspace interactive and restores its selected theme when startup reads finish late', async () => {
  const preferences = Promise.withResolvers<unknown>();
  const catalog = Promise.withResolvers<unknown>();
  const background = new Promise(() => {});
  const requests = vi.fn();
  const writes = vi.fn();
  const { dom, w } = await boot(undefined, undefined, undefined, {}, (port) => {
    port.readDefaultTheme = () => builtinThemes.read('default');
    const { get, post } = port;
    port.get = async (path, params) => {
      requests(path);
      if (path === '/api/config/console-themes') return preferences.promise;
      if (path === '/api/console-themes/packages') return catalog.promise;
      if (path === '/api/config/chat-background/images') return background;
      return get(path, params);
    };
    port.post = async (path, params, body) => {
      if (path === '/api/config/console-themes') writes(body);
      return post(path, params, body);
    };
  });
  try {
    expect(w.document.getElementById('app').childElementCount).toBeGreaterThan(0);
    expect(requests).toHaveBeenCalledWith('/api/config/chat-background/images');
    expect(requests).not.toHaveBeenCalledWith('/api/console-themes/packages/default');
    expect(w.eval('PDL_THEME.id')).toBe('default');
    const reload = vi.fn();
    dom.virtualConsole.on('jsdomError', reload);
    w.eval("CS.draft['chat-input'] = 'typing while the theme loads'");
    preferences.resolve({ themes: { active: 'pkg:test-overlay', customs: [] } });
    catalog.resolve({ packages: [{ id: 'test-overlay' }] });
    await vi.waitFor(() => expect(w.eval('PDL_THEME.id')).toBe('test-overlay'), { timeout: 5000 });
    expect(requests).toHaveBeenCalledWith('/api/console-themes/packages/test-overlay');
    expect(w.document.getElementById('chat-input')).not.toBeNull();
    expect(w.eval("CS.draft['chat-input']")).toBe('typing while the theme loads');
    expect(writes).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  } finally {
    dom.window.close();
  }
});

it.each([
  { initialOwner: null, nextOwner: 'alice' },
  { initialOwner: 'alice', nextOwner: 'bob' },
  { initialOwner: 'alice', nextOwner: 'alice' },
])('restores the current theme after an owner confirmation ($initialOwner → $nextOwner)', async ({
  initialOwner,
  nextOwner,
}) => {
  let identity: ApiSessionIdentity = { ownerUserId: initialOwner, generation: 1 };
  const listeners = new Set<() => void>();
  const observe = (ownerUserId: string | null) => {
    identity = { ownerUserId, generation: identity.generation + 1 };
    listeners.forEach((listener) => listener());
  };
  const ensure = async () => {
    if (!identity.ownerUserId) throw new DOMException('Session bootstrap timed out', 'TimeoutError');
  };
  const previous = Promise.withResolvers<unknown>();
  const reads = vi.fn();
  const { dom, w } = await boot(undefined, undefined, undefined, {}, (port) => {
    port.readDefaultTheme = () => builtinThemes.read('default');
    port.themeReadScope = {
      ensure,
      snapshot: () => identity,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const get = port.get;
    port.get = async (route, params) => {
      reads(route);
      if (route === '/api/config/console-themes') {
        return identity.generation === 1 ? previous.promise : { themes: { active: 'pkg:owner-dsh', customs: [] } };
      }
      if (route === '/api/console-themes/packages') return { packages: [{ id: 'old-dsh' }, { id: 'owner-dsh' }] };
      if (route === '/api/console-themes/packages/owner-dsh') {
        const pack = (await get('/api/console-themes/packages/test-overlay')) as {
          components: Record<string, { css: string[]; js: string[] }>;
        };
        return {
          ...pack,
          id: 'owner-dsh',
          components: {
            ...pack.components,
            ownerThemeWitness: {
              css: [],
              js: ["onStart('boot', () => { window.ownerThemeBoots = (window.ownerThemeBoots || 0) + 1; });"],
            },
          },
        };
      }
      return get(route, params);
    };
  });
  try {
    expect(w.eval('PDL_THEME.id')).toBe('default');
    expect(w.document.getElementById('chat-input')).not.toBeNull();
    w.eval("CS.draft['chat-input'] = 'typing while confirming the owner'");
    if (initialOwner === nextOwner) observe(null);
    observe(nextOwner);
    previous.resolve({ themes: { active: 'pkg:old-dsh', customs: [] } });
    await vi.waitFor(() => expect(w.eval('window.ownerThemeBoots')).toBe(1), { timeout: 5000 });
    expect(w.eval('PDL_THEME.id')).toBe('owner-dsh');
    expect(w.eval("CS.draft['chat-input']")).toBe('typing while confirming the owner');
    expect(w.document.getElementById('chat-input')).not.toBeNull();
    w.document.querySelector('[data-pop="plus"]').click();
    await vi.waitFor(() => expect(w.document.querySelector('[data-pop="chat.pop"]')).not.toBeNull());
    w.dispatchEvent(new w.Event('cat-cafe:api-http-recovered'));
    expect(reads.mock.calls.filter(([route]) => route === '/api/console-themes/packages/owner-dsh')).toHaveLength(1);
    expect(reads).not.toHaveBeenCalledWith('/api/console-themes/packages/old-dsh');
  } finally {
    dom.window.close();
  }
});

it.each([
  true,
  false,
])('retries a failed theme read on HTTP recovery only for a confirmed session (known session %s)', async (knownSession) => {
  let identity: ApiSessionIdentity = { ownerUserId: 'alice', generation: 1 };
  const readPack = vi.fn();
  const { dom, w } = await boot(undefined, undefined, undefined, {}, (port) => {
    port.readDefaultTheme = () => builtinThemes.read('default');
    port.themeReadScope = {
      ensure: async () => {},
      snapshot: () => identity,
      subscribe: () => () => {},
    };
    const original = port.get;
    let attempts = 0;
    port.get = async (path, params) => {
      if (path === '/api/config/console-themes') {
        if (++attempts === 1) throw Error('temporary outage');
        return { themes: { active: 'pkg:test-overlay', customs: [] } };
      }
      if (path === '/api/console-themes/packages') return { packages: [{ id: 'test-overlay' }] };
      if (path === '/api/console-themes/packages/test-overlay') readPack();
      return original(path, params);
    };
  });
  try {
    if (!knownSession) identity = { ownerUserId: null, generation: 2 };
    w.dispatchEvent(new w.Event('cat-cafe:api-http-recovered'));
    if (knownSession) await vi.waitFor(() => expect(w.eval('PDL_THEME.id')).toBe('test-overlay'), { timeout: 5000 });
    else {
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(w.eval('PDL_THEME.id')).toBe('default');
    }
    expect(readPack).toHaveBeenCalledTimes(knownSession ? 1 : 0);
  } finally {
    dom.window.close();
  }
});

it('remembers same-owner HTTP recovery before the workspace boots', async () => {
  const base = Promise.withResolvers<unknown>();
  const identity = { ownerUserId: 'alice', generation: 1 };
  let attempts = 0;
  const { dom, w } = await boot(undefined, undefined, undefined, {}, (port, window) => {
    port.readDefaultTheme = () => base.promise;
    port.themeReadScope = {
      ensure: async () => {},
      snapshot: () => identity,
      subscribe: () => () => {},
    };
    const get = port.get;
    port.get = async (route, params) => {
      if (route === '/api/config/console-themes') {
        if (++attempts === 1) {
          window.setTimeout(() => {
            window.dispatchEvent(new window.Event('cat-cafe:api-http-recovered'));
            base.resolve(builtinThemes.read('default'));
          }, 0);
          throw Error('temporary outage');
        }
        return { themes: { active: 'pkg:test-overlay', customs: [] } };
      }
      if (route === '/api/console-themes/packages') return { packages: [{ id: 'test-overlay' }] };
      return get(route, params);
    };
  });
  try {
    await vi.waitFor(() => expect(w.eval('PDL_THEME.id')).toBe('test-overlay'), { timeout: 5000 });
    expect(attempts).toBe(2);
  } finally {
    dom.window.close();
  }
});

it('uses a successful late theme even when HTTP recovery was seen before boot', async () => {
  const base = Promise.withResolvers<unknown>();
  const preferences = Promise.withResolvers<unknown>();
  const identity = { ownerUserId: 'alice', generation: 1 };
  let attempts = 0;
  const { dom, w } = await boot(undefined, undefined, undefined, {}, (port, window) => {
    port.readDefaultTheme = () => base.promise;
    port.themeReadScope = {
      ensure: async () => {},
      snapshot: () => identity,
      subscribe: () => () => {},
    };
    const get = port.get;
    port.get = async (route, params) => {
      if (route === '/api/config/console-themes') {
        if (++attempts !== 1) throw Error('a redundant read lost the successful theme');
        window.setTimeout(() => {
          window.dispatchEvent(new window.Event('cat-cafe:api-http-recovered'));
          preferences.resolve({ themes: { active: 'pkg:test-overlay', customs: [] } });
        }, 1600);
        return preferences.promise;
      }
      if (route === '/api/console-themes/packages') return { packages: [{ id: 'test-overlay' }] };
      if (route === '/api/console-themes/packages/test-overlay') {
        const pack = await get(route, params);
        window.setTimeout(() => base.resolve(builtinThemes.read('default')), 0);
        return pack;
      }
      return get(route, params);
    };
  });
  try {
    await vi.waitFor(() => expect(attempts > 1 || w.eval('PDL_THEME.id') === 'test-overlay').toBe(true), {
      timeout: 3000,
    });
    expect(attempts).toBe(1);
    expect(w.eval('PDL_THEME.id')).toBe('test-overlay');
  } finally {
    dom.window.close();
  }
});

it('rejects startup when the required built-in theme cannot be loaded', async () => {
  await expect(
    boot(undefined, undefined, undefined, {}, (port) => {
      port.readDefaultTheme = () => Promise.reject(new Error('built-in theme unavailable'));
    }),
  ).rejects.toThrow('built-in theme unavailable');
});

it('rejects startup when the first workspace draw throws', async () => {
  await expect(
    boot(undefined, undefined, undefined, {}, (port) => {
      port.readDefaultTheme = async () => ({
        ...((await builtinThemes.read('default')) as Record<string, unknown>),
        components: { fault: { css: [], js: ["go = function () { throw new Error('first draw failed'); };"] } },
      });
    }),
  ).rejects.toThrow('first draw failed');
});

it.each([
  { active: 'sys:1', view: 'works.recent', historyPending: false },
  { active: 'sys:1', view: 'works.recent', historyPending: true },
  { active: 'pkg:test-overlay', view: 'works.recent', historyPending: false },
  { active: 'pkg:test-overlay', view: 'works.recent', historyPending: true },
])('offers All Works and shows retry only for pending history ($active, pending=$historyPending)', async ({
  active,
  view,
  historyPending,
}) => {
  const { dom, w } = await boot(
    undefined,
    (data) => {
      data.threadId = 'default';
    },
    undefined,
    {},
    (fixture) => {
      const get = fixture.get;
      fixture.get = (path, params) =>
        path === '/api/config/console-themes'
          ? Promise.resolve({ themes: { active, customs: [] } })
          : get(path, params);
    },
    {},
    { recentWorks: { projectId: null, load: 'partial', historyPending, artifacts: [] } },
  );
  try {
    const section = w.document.createElement('div');
    section.innerHTML = w.eval('pdlView(' + JSON.stringify(view) + ')');
    expect(section.textContent).toContain('暂未确认近期作品，可到全部作品查看更多记录。');
    expect(section.querySelector('[data-act="wsTool"][data-k="works-t"]')?.textContent).toContain('全部');
    expect(Boolean(section.querySelector('[data-act="cafeRwRetry"]'))).toBe(historyPending);
  } finally {
    dom.window.close();
  }
});

describe('unmodified runtime and project chat bindings', () => {
  it('locates a deferred person proposal by its exact producer and original card across history pages', async () => {
    const source = {
      sourceFeatureId: 'F276',
      proposalId: 'person-proposal',
      navigation: { state: 'anchored', approvalCardRef: { threadId: 'pdl-test', messageId: 'reply-1' } },
    };
    const reads: unknown[] = [];
    const { dom, w, action, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
      const original = port.get;
      port.get = async (path, params) => {
        if (path === '/api/approval-hub/pending') return { items: [source] };
        if (path === '/api/approval-hub/settled/page') {
          reads.push(params);
          return params?.cursor
            ? { items: [source], page: { nextCursor: null } }
            : { items: [], page: { nextCursor: 'older-person-proposals' } };
        }
        return original(path, params);
      };
    });
    try {
      await w.eval("A.personDeferredProposal({id:'person-proposal',section:'pending'})");
      expect(action).toHaveBeenLastCalledWith('jump', { t: 'pdl-test', thread: 'pdl-test', mid: 'reply-1' }, undefined);
      await w.eval("A.personDeferredProposal({id:'person-proposal',section:'history'})");
      expect(reads).toEqual([
        { producer: 'F276', limit: 60 },
        { producer: 'F276', limit: 60, cursor: 'older-person-proposals' },
      ]);
      expect(action).toHaveBeenLastCalledWith('jump', { t: 'pdl-test', thread: 'pdl-test', mid: 'reply-1' }, undefined);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });

  it('renders canonical Memory health records and keeps loading and unavailable metrics readable', async () => {
    const { memory } = ownerData();
    const read = <T>(data: T) => ({ data, loading: false, error: false });
    const { dom, w, port, push, errors } = await boot(undefined, undefined, undefined, {}, undefined, {}, { memory });
    try {
      w.eval(
        "pdlNodeSet('memory',{open:{page:'memory',node:'mem',anchor:'main',as:'cover'}});CS.m.hubTab='feed';CS.m.view='status';go('memory');render(true)",
      );
      const health = () => {
        const page = w.document.querySelector('[data-view="cafe.memory"]') as HTMLElement;
        expect(page).not.toBeNull();
        expect(page.textContent).not.toMatch(/undefined|\[object Object\]/);
        const elements = Array.from(page.querySelectorAll<HTMLElement>('*'));
        expect(elements.some((element) => element.textContent?.trim() === '/')).toBe(false);
        return page;
      };
      const publish = (reads: Record<string, ReturnType<typeof read>>) => {
        port.data = {
          ...port.data,
          project: { ...(port.data.project as object), memory: { ...memory, explore: { ...memory.explore, reads } } },
        };
        push();
      };
      const { reads } = memory.explore;
      publish({
        ...reads,
        maintenance: { ...reads.maintenance, loading: true },
        healthReport: { ...reads.healthReport, loading: true },
        toolUsage: { ...reads.toolUsage, loading: true },
      });
      await w.__settled();
      expect(w.eval('VM.cafeMemory().load')).toBe('loading');
      health();

      const generatedAt = '2026-12-10T00:00:00.000Z';
      const maintenance = read({
        checks: [
          { key: 'constitutional', label: 'Constitutional', count: 0 },
          { key: 'contradictions', label: 'Contradictions', count: 2 },
          { key: 'overdue', label: 'Overdue', count: 3 },
          { key: 'unverified', label: 'Unverified', count: 4 },
          { key: 'stale', label: 'Stale source files', count: 7 },
          { key: 'orphan', label: 'Orphan links', count: 0 },
        ],
        pendingChecks: 4,
        passedChecks: 2,
        generatedAt,
      });
      const report = read({
        totalDocs: 1012,
        byKind: { feature: 1012 },
        byAuthority: { rule: 1012 },
        contradictions: { total: 8, unresolved: 2 },
        staleReview: { warning: 10, overdue: 3 },
        unverified: 4,
        backstopRatio: 0.25,
        compressionRatio: 0.5,
        generatedAt,
        staleAnchors: { count: 7, items: [] },
        orphanEdges: { count: 0 },
        verificationDebt: { needsReviewCount: 4, escalatedCount: 0, trustedLegacyCount: 0 },
        searchQuality: {
          totalSearches: 20,
          observedSearches: 18,
          zeroHitCount: 2,
          lowHitCount: 3,
          identifierProbeZeroHitCount: 2,
          recentMisses: [],
        },
        replayDrift: { available: true, sampleCount: 12, avgSimilarity: 0.925 },
        knowledgeFeed: { pendingCount: 0, needsReviewCount: 0 },
      });
      const ratio = { value: 25, unit: '%', sampleN: 40, sufficient: true, threshold: 20 };
      const usage = read({
        generatedAt,
        threadCount: 8,
        distribution: { searchEvidence: ratio, graphResolve: ratio, listRecent: ratio },
        grepAfterSearchRate: ratio,
        candidateSelectionDistribution: ratio,
        listRecentAdoptionRate: ratio,
        nudgeFailureRate: ratio,
        expansionFollowupRate: ratio,
        recallEventStats: { total: 17, consumed: 8, reformulated: 2, abandoned: 4, fellBackToGrep: 3 },
      });
      const index = read({
        backend: 'sqlite',
        healthy: true,
        docs_count: 1012,
        threads_count: 3,
        passages_count: 9,
        vectors_count: 9,
        edges_count: 4,
        configWarnings: [],
      });
      publish({ ...reads, index, maintenance, healthReport: report, toolUsage: usage });
      await w.__settled();
      expect(w.eval('VM.cafeMemory().status')).toMatchObject({
        totalDocs: 1012,
        maintenance: { contradictions: 2, stale: 3, unverified: 4, staleAnchors: 7 },
        staleAnchors: 7,
        hitRate: '87.5%',
        replayDrift: '92.5%',
        searches: '20',
        reflections: '—',
        recallCount: '17',
        windowDays: 1,
      });
      expect(health().textContent).toContain('3 / 4');

      publish({ ...reads, maintenance: { ...maintenance, data: null }, healthReport: report, toolUsage: usage });
      await w.__settled();
      expect(w.eval('VM.cafeMemory().status.maintenance')).toEqual({
        contradictions: 2,
        stale: 3,
        unverified: 4,
        staleAnchors: 7,
      });
      health();

      const metrics = { docs_count: 2, passages_count: 3, edges_count: 0 };
      publish({ ...reads, maintenance, index: read({ ...metrics, last_document_updated_at: null }) });
      w.eval("CS.m.view='library';render(true)");
      await w.__settled();
      expect(w.eval('VM.cafeMemory().library.maintenance.staleAnchors')).toBe(7);
      expect(w.document.querySelector('[data-view="cafe.memory"]')?.textContent).toContain(
        w.eval("tc('memoryOwners.libraries.maintenanceCount', 7)"),
      );
      const updated = () =>
        (Array.from(w.document.querySelectorAll('[data-view="cafe.memory"] .kv span')) as Element[]).find(
          (label) => label.textContent === w.eval("tc('memory.updatedAt')"),
        )?.previousElementSibling?.textContent;
      expect(updated()).toBe('—');
      publish({ ...reads, maintenance, index: read({ ...metrics, last_document_updated_at: generatedAt }) });
      await w.__settled();
      expect(updated()).toBe(w.eval(`ENGINE_PARTS.format('ago', '${generatedAt}')`));

      publish(reads);
      w.eval("CS.m.view='status';render(true)");
      await w.__settled();
      expect(w.eval('VM.cafeMemory().status.maintenance')).toEqual({
        contradictions: 0,
        stale: 0,
        unverified: 0,
        staleAnchors: 0,
      });
      health();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });

  it('provides the v2 memory environment from the existing projected settings owner', async () => {
    const { dom, w, port, errors } = await boot();
    try {
      w.eval("CS.m.hubTab='feed';CS.m.view='status';go('memory');render(true)");
      await w.__settled();
      expect(port.get).toHaveBeenCalledWith('/api/config/env-summary');
      expect(w.eval('VM.cafeMemory().status.environment.variables')).toEqual(environmentSummaryFixture().variables);
      expect(w.eval('VM.cafeMemory().hubTab')).toBe('feed');
      const count = port.get.mock.calls.length;
      for (let i = 0; i < 5; i++) w.eval('VM.cafeMemory()');
      expect(port.get).toHaveBeenCalledTimes(count);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });

  it('a valid @ is anyone in the one @-mentionable list (members, you, plugins), recognised by any of their handles', async () => {
    const { dom, w } = await boot();
    try {
      const cat = w.eval('chatDataSnapshot.chat.cats[0]');
      const me = w.eval('chatDataSnapshot.chat.me');
      for (const handle of cat.mentionPatterns)
        expect(w.eval(`WHO_DATA.handleWho(${JSON.stringify(handle.toUpperCase())})`)).toEqual({
          kind: 'agent',
          catId: cat.id,
        });
      if (me.mentionPatterns[0])
        expect(w.eval(`WHO_DATA.handleWho(${JSON.stringify(me.mentionPatterns[0])})`)).toEqual({ kind: 'user' });
      expect(w.eval("WHO_DATA.handleWho('@nobody-here')")).toBeNull();
    } finally {
      dom.window.close();
    }
  });

  it('plugin requests read host sources, writes run every returned public action, plugSet writes also', async () => {
    const { dom, w, port } = await boot();
    try {
      w.eval(
        `PDL_PLUGIN_REQ['t-p']={save:{path:'save',method:'POST',query:{thread:'host:currentThread.id',pick:'state.pick',tab:'state.tab'}}};`,
      );
      const thread = w.eval('VM.chatHeader().id');
      expect(thread).toBeTruthy();
      w.eval("S.plug['t-p']={tab:'cards'}");
      await w.eval("A.plugSet({plugin:'t-p',k:'pick',v:'obj:a',also:{tab:'version'}})");
      expect(w.eval("S.plug['t-p']")).toEqual({ pick: 'obj:a', tab: 'version' });
      port.post.mockResolvedValueOnce({
        acts: [
          { act: 'toast', args: { msg: 'one' } },
          { act: 'notPublic', args: {} },
          { act: 'toast', args: { msg: 'two' } },
        ],
      } as never);
      await w.eval("A.plugin({plugin:'t-p',request:'save'})");
      const [path, query] = port.post.mock.calls.at(-1) as unknown[];
      expect(path).toBe('/api/plugins/t-p/save');
      expect(query).toMatchObject({ thread, pick: 'obj:a', tab: 'version' });
      expect(w.eval('TOAST_LOG.slice(-2)')).toEqual(['one', 'two']);
      // a { t, args } in returned data is text in the plugin's packs, like one written in PDL; other objects stay data
      expect(w.eval("pv('$.x', {}, { x: { t: 'common.viewError' } })")).toBe(w.eval("tc('common.viewError')"));
      expect(w.eval("pv('$.x', {}, { x: { t: 'a', v: 1 } })")).toEqual({ t: 'a', v: 1 });
    } finally {
      dom.window.close();
    }
  });

  it('replies to frame clipboard writes only after completion and permits bounded text downloads', async () => {
    const { dom, w } = await boot();
    try {
      const download = vi.fn();
      const reply = vi.fn();
      w.testDownload = download;
      w.testReply = reply;
      w.TextEncoder = TextEncoder;
      w.eval(`
        PDL_VIEWS['test.download'] = {plugin:'test-download', type:'frame'};
        S.plugins['test-download'] = {installed:true, on:true};
        PDL_PLUGIN_REQ['test-download'] = {frame:{path:'frame'}};
        pushProjectData({'plugin:test-download/frame/test.download':{load:'',value:{html:'<p>Export</p>'}}});
        const downloadFrame = document.createElement('iframe');
        downloadFrame.dataset.frameKey = 'test.download';
        downloadFrame.srcdoc = '<p>Export</p>';
        document.body.append(downloadFrame);
        const downloadNonce = VM.pluginFrame('test-download',{request:'frame'},{},'test.download').name;
        PLATFORM.download = window.testDownload;
        window.sendTestCopy = () => A.pluginFrameMessage(
          { channel:'clowder-plugin-ui/v1', nonce:downloadNonce, type:'clipboard.text', value:'https://example.invalid/thread', requestId:2 },
          downloadFrame, { origin:'null', source:{postMessage:window.testReply} },
        );
        window.sendTestDownload = value => A.pluginFrameMessage(
          { channel:'clowder-plugin-ui/v1', nonce:downloadNonce, type:'download', value, requestId:1 },
          downloadFrame, { origin:'null', source:{postMessage:window.testReply} },
        );
      `);
      const copy = vi.fn().mockRejectedValueOnce(new Error('clipboard denied')).mockResolvedValue(undefined);
      w.eval('PLATFORM').clipboard = copy;
      w.eval('sendTestCopy()');
      await vi.waitFor(() =>
        expect(reply).toHaveBeenCalledWith(expect.objectContaining({ error: 'clipboard denied' }), '*'),
      );
      expect(copy).toHaveBeenCalledWith('https://example.invalid/thread');
      expect(reply).toHaveBeenCalledTimes(1);
      reply.mockClear();
      w.eval('sendTestCopy()');
      await vi.waitFor(() => expect(reply).toHaveBeenCalledWith(expect.objectContaining({ result: true }), '*'));
      reply.mockClear();
      w.eval("sendTestDownload({filename:'voucher.html',text:'<p>Export</p>'})");
      await vi.waitFor(() => expect(reply).toHaveBeenCalledWith(expect.objectContaining({ result: true }), '*'));
      expect(download).toHaveBeenCalledExactlyOnceWith('voucher.html', '<p>Export</p>', 'text/html; charset=utf-8');

      for (const payload of [
        "{filename:'../voucher.html',text:'export'}",
        "{filename:'voucher.exe',text:'export'}",
        "{filename:'voucher.html',text:'export',mediaType:'text/plain; charset=utf-8'}",
        "{filename:'voucher.html',text:{url:'https://example.invalid/'}}",
        "{filename:'voucher.html',text:'export',url:'https://example.invalid/'}",
        "{filename:'voucher.html',text:'é'.repeat(4 * 1024 * 1024 + 1)}",
      ]) {
        reply.mockClear();
        w.eval('sendTestDownload(' + payload + ')');
        await vi.waitFor(() =>
          expect(reply).toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(String) }), '*'),
        );
      }
      reply.mockClear();
      w.eval("S.plugins['test-download'].on=false; sendTestDownload({filename:'voucher.html',text:'export'})");
      await Promise.resolve();
      expect(reply).not.toHaveBeenCalled();
      expect(download).toHaveBeenCalledTimes(1);
    } finally {
      dom.window.close();
    }
  });

  it('passes a plugin frame GET query through exactly once, with no added separator', async () => {
    const { dom, w, port } = await boot();
    try {
      const reply = vi.fn();
      w.testReply = reply;
      w.eval(`
        PDL_VIEWS['test.http'] = { plugin: 'test-http', type: 'frame' };
        S.plugins['test-http'] = { installed: true, on: true };
        PDL_PLUGIN_REQ['test-http'] = { frame: { path: 'frame' } };
        pushProjectData({ 'plugin:test-http/frame/test.http': { load: '', value: { html: '<p>Workbench</p>' } } });
        const httpFrame = document.createElement('iframe');
        httpFrame.dataset.frameKey = 'test.http';
        httpFrame.srcdoc = '<p>Workbench</p>';
        document.body.append(httpFrame);
        const httpNonce = VM.pluginFrame('test-http', { request: 'frame' }, {}, 'test.http').name;
        window.askFrame = request => A.pluginFrameMessage(
          { channel: 'clowder-plugin-ui/v1', nonce: httpNonce, type: 'http', request, requestId: 1 },
          httpFrame, { origin: 'null', source: { postMessage: window.testReply } },
        );
      `);

      // The credential route the panel asks for carries its own query; the bridge must not re-join it.
      port.get.mockResolvedValueOnce('<article>voucher</article>' as never);
      port.get.mockClear();
      w.eval("askFrame({ method: 'GET', path: 'credential/paas-1?threadId=t1' })");
      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      const [queryPath, queryParams] = port.get.mock.calls.at(-1) as unknown[];
      expect(queryPath).toBe('/api/plugins/test-http/credential/paas-1?threadId=t1');
      expect(String(queryPath).endsWith('?')).toBe(false);
      expect(queryParams).toBeUndefined();
      expect(reply).toHaveBeenLastCalledWith(
        expect.objectContaining({ result: { status: 200, body: '<article>voucher</article>' } }),
        '*',
      );

      // A GET with no query stays a bare path, so no empty param set can append a trailing '?'.
      port.get.mockClear();
      w.eval("askFrame({ method: 'GET', path: 'frame' })");
      await vi.waitFor(() => expect(port.get).toHaveBeenCalled());
      const [barePath] = port.get.mock.calls.at(-1) as unknown[];
      expect(barePath).toBe('/api/plugins/test-http/frame');
    } finally {
      dom.window.close();
    }
  });

  it('keeps guarded plugin frames open through slow or failed saves and confirms forced discard', async () => {
    const { dom, w, errors } = await boot();
    try {
      w.eval(`
        PDL_VIEWS['test.guarded']={plugin:'test-guard',type:'frame'};
        S.plugins['test-guard']={installed:true,on:true};
        PDL_PLUGIN_REQ['test-guard']={frame:{path:'frame'}};
        pushProjectData({'plugin:test-guard/frame/test.guarded':{load:'',value:{html:'<p>Draft</p>'}}});
      `);
      const frame = w.document.createElement('iframe');
      frame.dataset.frameKey = 'test.guarded';
      frame.srcdoc = '<p>Draft</p>';
      const region = w.document.createElement('div');
      region.append(frame);
      w.document.body.append(region);
      w.testFrame = frame;
      w.testRegion = region;
      const nonce = w.eval("VM.pluginFrame('test-guard',{request:'frame'},{},'test.guarded').name");
      const message = (type: string, value?: boolean) => {
        w.testMessage = { channel: 'clowder-plugin-ui/v1', nonce, type, value, requestId: 1 };
        w.eval(
          "A.pluginFrameMessage(window.testMessage,window.testFrame,{origin:'null',source:window.testFrame.contentWindow})",
        );
      };
      const ask = () => w.eval('LEAVE_ASK[LEAVE_ASK.length-1]([window.testRegion])');
      message('close.guard', true);
      let left = false;
      const pending = ask().then(() => {
        left = true;
      });
      expect(w.eval('S.dialog')).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 230));
      expect(w.document.querySelector('[data-view="dlg.pluginFrameClose"]').textContent).toContain('正在保存草稿');
      expect(left).toBe(false);
      message('close.cancel');
      expect(w.eval('VM.pluginFrameClose().phase')).toBe('failed');
      expect(w.document.querySelector('[data-view="dlg.pluginFrameClose"]').textContent).toContain('草稿未保存');
      w.eval("A.pluginFrameDiscard({node:'test.guarded'})");
      expect(w.document.querySelector('[data-view="dlg.pluginFrameClose"]').textContent).toContain(
        '放弃未保存的修改？',
      );
      w.eval("A.close({path:'s.dialog'})");
      expect(w.eval('VM.pluginFrameClose().discard')).toBe(false);
      expect(left).toBe(false);
      w.eval("A.pluginFrameDiscard({node:'test.guarded'});A.pluginFrameForce({node:'test.guarded'})");
      await pending;
      expect(left).toBe(true);
      expect(w.eval('S.dialog')).toBeNull();

      message('close.guard', true);
      const saved = ask();
      message('close');
      await saved;
      expect(w.eval('S.dialog')).toBeNull();
      message('close.guard', true);
      const cancelled = ask().then(
        () => 'left',
        () => 'stayed',
      );
      message('close.cancel');
      w.eval("A.close({path:'s.dialog'})");
      expect(await cancelled).toBe('stayed');
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });

  it('applies a restored draft through the local input path and projects the store draft flag', async () => {
    const { dom, w, data, ui, push } = await boot();
    try {
      const input = w.document.getElementById('chat-input');
      data.input = 'restored owner draft';
      ui.draft!['chat-input'] = data.input;
      w.clowderChat.emit('composer:changed', undefined);
      expect(w.document.getElementById('chat-input')).toBe(input);
      expect(input.value).toBe('restored owner draft');
      data.images = [new File(['image'], 'draft.png', { type: 'image/png' })];
      data.contexts = [{ v: 1, id: 'draft-context', kind: 'thread', threadId: 'source', title: 'Draft reference' }];
      data.drafts = { [data.threadId]: true };
      push();
      await w.__settled();
      expect(w.document.getElementById('chat-input').value).toBe('restored owner draft');
      expect(w.eval('VM.chatComposer().input.draft.att[0].name')).toBe('draft.png');
      expect(w.eval('VM.chatComposer().input.draft.ctx[0].title')).toBe('Draft reference');
      expect(
        w.eval(
          'VM.navThreads().sections.flatMap(function(s){return s.rows}).find(function(t){return t.id===S.thread}).draft',
        ),
      ).toBe(true);
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });

  it('retains settled message projections and DOM nodes while another message changes', async () => {
    const { dom, w, data, push, errors } = await boot();
    try {
      const before = w.eval('VM.chatStream().items');
      const node = w.document.querySelector('[data-stream] > [data-mid="user-1"]');
      expect(w.eval('VM.chatStream().items')[0]).toBe(before[0]);
      data.connected = false;
      push();
      await w.__settled();
      expect(w.eval('VM.chatStream().items')[0]).toBe(before[0]);
      expect(w.document.querySelector('[data-stream] > [data-mid="user-1"]')).toBe(node);
      data.messages[1] = { ...data.messages[1], content: 'New streamed content', isStreaming: true };
      push();
      await w.__settled();
      const after = w.eval('VM.chatStream().items');
      expect(after[0]).toBe(before[0]);
      expect(after[1]).not.toBe(before[1]);
      expect(after[1].md).toBe('New streamed content');
      expect(w.document.querySelector('[data-stream] > [data-mid="reply-1"] .md')?.textContent).toContain(
        'New streamed content',
      );
      expect(w.document.querySelector('[data-stream] > [data-mid="user-1"]')).toBe(node);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });

  it('keeps ordinary typing and draft updates local to the composer without rendering the stream', async () => {
    let source!: ReturnType<typeof fixtureData>, state!: ReturnType<typeof fixtureUi>;
    const { dom, w, push, errors } = await boot(
      undefined,
      (data, ui) => {
        source = data;
        state = ui;
      },
      undefined,
      {},
      (port) => {
        const action = port.action;
        port.action = (name, args, element) => {
          if (name === 'compose') {
            source.input = args.v;
            const pop = composerTrigger(args.v, Number(args.pos));
            if (pop || state.pop?.typed) state.pop = pop;
          }
          return action(name, args, element);
        };
      },
    );
    try {
      const input = w.document.getElementById('chat-input'),
        node = w.document.querySelector('[data-stream] > [data-mid="user-1"]');
      // counts whole-page passes: a composer-only redraw (the local sub-view path) is not one
      w.eval(
        'window.inputRenders=0; var r0=renderAll; window.renderAll=function(){window.inputRenders++; return r0.apply(this, arguments);}',
      );
      input.focus();
      for (const char of 'hello world') {
        input.value += char;
        input.selectionStart = input.selectionEnd = input.value.length;
        input.dispatchEvent(new w.Event('input', { bubbles: true }));
        await w.__settled();
      }
      expect(w.inputRenders).toBe(0);
      expect(source.input).toBe('hello world');
      expect(w.eval('VM.chatComposer().input.value')).toBe('hello world');
      expect(w.document.getElementById('chat-input')).toBe(input);
      expect(input.selectionStart).toBe(11);
      expect(w.document.querySelector('[data-stream] > [data-mid="user-1"]')).toBe(node);
      expect(w.document.querySelector('.composer [data-act="send"]').disabled).toBe(false);
      source.input = 'Programmatic draft';
      push();
      await w.__settled();
      expect(input.value).toBe('Programmatic draft');
      expect(w.inputRenders).toBe(0);
      input.value = '@co';
      input.selectionStart = input.selectionEnd = 3;
      input.dispatchEvent(new w.Event('input', { bubbles: true }));
      await w.__settled();
      expect(w.inputRenders).toBe(0);
      expect(w.document.querySelector('[data-pop="chat.pop"]')).not.toBeNull();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('defers only streamed text and promotes a pending frame when the reply finishes', async () => {
    const { dom, w, data, errors } = await boot(undefined, (data) => {
      data.messages[1] = { ...data.messages[1], content: 'Starting reply', isStreaming: true };
    });
    try {
      const tasks: Array<() => void> = [];
      const postTask = vi.fn((draw: () => void) => {
        tasks.push(draw);
        return Promise.resolve();
      });
      Object.defineProperty(w, 'scheduler', { value: { postTask } });
      const field = w.document.getElementById('chat-input');
      field.focus();
      const running = { ...data.messages[1], content: 'Starting reply and a new chunk' };
      data.messages[1] = running;
      w.clowderChat.pushChat(fixtureInput(data).chat);
      await vi.waitFor(() => expect(postTask).toHaveBeenCalledWith(expect.any(Function), { priority: 'background' }));
      expect(w.document.querySelector('[data-mid="reply-1"]').textContent).not.toContain('new chunk');

      data.messages[1] = { ...running, content: 'Finished reply', isStreaming: false };
      w.clowderChat.pushChat(fixtureInput(data).chat);
      await w.__settled();
      expect(w.document.querySelector('[data-mid="reply-1"]').textContent).toContain('Finished reply');
      for (const task of tasks) task();
      expect(postTask).toHaveBeenCalledTimes(1);
      expect(w.document.activeElement).toBe(field);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });

  it('coalesces chat, sidebar and owner arrivals into one frame, while actions stay synchronous', async ({
    onTestFinished,
  }) => {
    // Elapsed time is visible independently of the source updates this test measures.
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    onTestFinished(() => {
      clock.mockRestore();
    });
    const { dom, w, data, port, errors } = await boot(undefined, (data) => {
      data.messages[1].content = 'Plain reply';
      data.messages[1].toolEvents = [
        {
          id: 'call',
          type: 'tool_use',
          executionRef: 'execution',
          toolUseId: 'tool',
          toolName: 'Read',
          label: 'Read file',
          timestamp: 1,
        },
        {
          id: 'result',
          type: 'tool_result',
          executionRef: 'execution',
          toolUseId: 'tool',
          label: 'Read file',
          detail: 'Read result',
          timestamp: 2,
        },
      ];
      data.activeRuns = [];
      data.executions = [
        {
          executionId: 'live-run',
          threadId: data.threadId,
          threadTitle: 'Public run',
          catId: 'codex',
          kind: 'live_invocation',
          startedAt: 1,
          cancelability: { state: 'not_cancelable', reason: 'control_plane_unavailable' },
        },
      ];
    });
    try {
      const user = w.document.querySelector('[data-stream] > [data-mid="user-1"]'),
        reply = w.document.querySelector('[data-stream] > [data-mid="reply-1"]');
      const runner = w.eval('VM.chatComposer().runners[0]');
      expect(Number.isFinite(runner.seconds)).toBe(true);
      expect(runner.seconds).toBeGreaterThan(0);
      expect(runner.ticking).toBe(true);
      expect(w.document.querySelector('[data-view="chat.composer"]').textContent).not.toContain('NaN');
      // passes that draw something (a render that finds nothing on screen changed draws nothing)
      w.eval(
        'window.drawn=0; var cl=ctLeaf; ctLeaf=function(k,g,d){var was=CT_PIECE[k],r=cl(k,g,d); if(CT_PIECE[k]!==was) window.drew=true; return r;}; var rr=render; render=function(k){window.drew=false; var r=rr(k); if(window.drew) window.drawn++; return r;}',
      );
      w.clowderChat.pushChat({ ...fixtureInput(data).chat, connected: false });
      const owner = { rows: [{ id: 'one', value: 1 }], flags: [] },
        sidebar = { ...port.sidebarData, projectPins: ['/project'] };
      w.clowderChat.pushProject({ arrival: owner });
      w.clowderChat.pushSidebar(sidebar);
      // connection state and project pins are only read off screen (home, an unpinned list): nothing shown changes, nothing draws
      expect(w.eval('drawn')).toBe(0);
      await w.__settled();
      expect(w.eval('drawn')).toBe(0);
      expect(w.document.querySelector('[data-stream] > [data-mid="user-1"]')).toBe(user);
      expect(w.document.querySelector('[data-stream] > [data-mid="reply-1"]')).toBe(reply);
      w.clowderChat.pushProject({ arrival: JSON.parse(JSON.stringify(owner)) });
      const executions = JSON.parse(JSON.stringify(data.executions));
      w.clowderChat.pushChat({ ...fixtureInput(data).chat, connected: false, executions, activeRuns: [] });
      w.clowderChat.pushSidebar({ ...sidebar, executions });
      await w.__settled();
      expect(w.eval('drawn')).toBe(0);
      w.clowderChat.pushChat({
        ...fixtureInput(data).chat,
        messages: [data.messages[0], { ...data.messages[1], content: 'Changed reply' }],
      });
      await w.__settled();
      expect(w.eval('drawn')).toBe(1);
      expect(w.document.querySelector('[data-stream] > [data-mid="user-1"]')).toBe(user);
      expect(w.document.querySelector('[data-stream] > [data-mid="reply-1"]')).toBe(reply);
      expect(reply?.querySelector('.md')?.textContent).toContain('Changed reply');
      w.clowderChat.pushProject({ arrival: { rows: [{ id: 'one', value: 2 }] } });
      w.eval("A.set({path:'cs.queueOpen',v:true})");
      // nothing on screen reads this owner or queueOpen: no render pass
      expect(w.eval('drawn')).toBe(1);
      await w.__settled();
      expect(w.eval('drawn')).toBe(1);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('keeps an empty conversation usable when its reader preference is rejected and does not read it again', async () => {
    const { dom, w, port, errors } = await boot(undefined, (data) => {
      data.messages = [];
    });
    try {
      const error = Object.assign(new Error('Thread not found'), { name: 'PdlReadError' });
      const source = { snapshot: null, error: null, view: null, viewError: error };
      w.clowderChat.pushProject({ general: source });
      await w.__settled();
      expect(w.eval('VM.chatPage().messages.length')).toBe(0);
      expect(w.eval('VM.chatStream().items')).toEqual([]);
      expect(w.document.getElementById('chat-input')).not.toBeNull();
      expect(w.eval('TOAST_LOG.length')).toBe(0);
      expect(errors).not.toHaveBeenCalled();
      port.get.mockClear();
      for (let i = 0; i < 10; i++) {
        w.clowderChat.pushProject({ general: source });
        w.eval('VM.chatPage();VM.chatComposer();VM.chatStream()');
      }
      await w.__settled();
      expect(port.get).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('opens declared settings, workspace and preview targets directly for one-shot commands', async () => {
    const { dom, w, action, errors } = await boot();
    try {
      const observed = w.clowderChat.emit('home:inspect', undefined);
      expect(observed).toMatchObject({ route: '/', threadId: 'pdl-test', composer: false });
      expect(observed.sections.map((section: { id: string }) => section.id)).toEqual([
        'members',
        'profiles',
        'accounts',
        'skills',
        'mcp',
        'plugins',
        'marketplace',
        'voice',
        'system',
        'rules',
        'notify',
        'ops',
        'appearance',
      ]);
      expect(
        await w.clowderChat.emit('home:execute', {
          kind: 'navigate',
          action: { kind: 'settings', sectionId: 'appearance' },
        }),
      ).toBe(true);
      expect(w.eval('S.route')).toBe('appearance');
      expect(
        await w.clowderChat.emit('home:execute', {
          kind: 'navigate',
          action: { kind: 'settings', sectionId: 'plugins' },
        }),
      ).toBe(true);
      await w.__settled();
      expect(w.eval('S.route')).toBe('ext');
      expect(
        await w.clowderChat.emit('home:execute', {
          kind: 'navigate',
          action: { kind: 'settings', sectionId: 'notify' },
        }),
      ).toBe(true);
      expect(w.eval('S.route')).toBe('notify');
      expect(w.eval('ROUTE_ANCHOR[S.route]')).toBe('sys-notify');
      expect(
        await w.clowderChat.emit('home:execute', {
          kind: 'navigate',
          action: { kind: 'settings', sectionId: 'concierge' },
        }),
      ).toBe(false);
      expect(
        await w.clowderChat.emit('workspace:navigate', {
          path: 'notes/readme.md',
          worktreeId: 'wt',
          threadId: 'other-thread',
          action: 'reveal',
        }),
      ).toBe(true);
      expect(action).toHaveBeenCalledWith('fileOpen', { p: 'notes/readme.md', w: 'wt' }, undefined);
      expect(w.eval('rtCur("panel")')).toBe('file:' + JSON.stringify(['wt', 'notes/readme.md']));
      expect(w.clowderChat.emit('preview:auto-open', { port: 5173, threadId: 'pdl-test' })).toBe(true);
      expect(w.eval('rtCur("panel")')).toBe('preview');
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('projects the held active vote into the declared dock notice and delegates its end action', async () => {
    const { dom, w, port, action, errors } = await boot(
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      {},
      {
        chatOwners: {
          vote: { threadId: 'pdl-test', value: { question: 'Ship?', status: 'active', votes: {}, voteCount: 2 } },
        },
      },
    );
    try {
      expect(
        port.needed.mock.calls
          .flatMap(([diff]) => diff.added)
          .some((source) => source.startsWith('project.chatOwners.vote.')),
      ).toBe(true);
      expect(w.eval('VM.chatPage().vote')).toEqual({ question: 'Ship?', count: 2 });
      const end = w.document.querySelector('[data-act="cafeVoteEnd"]');
      expect(end).not.toBeNull();
      await w.eval('A.cafeVoteEnd()');
      expect(action).toHaveBeenCalledWith('cafeVoteEnd', {}, undefined);
      const project = port.data.project as Record<string, unknown>;
      port.data = {
        ...port.data,
        project: {
          ...project,
          chatOwners: { vote: { threadId: 'other-thread', value: { question: 'Other', status: 'active', votes: {} } } },
        },
      };
      w.clowderChat.update(port);
      expect(w.eval('VM.chatPage().vote')).toBeNull();
      await w.__settled();
      expect(w.document.querySelector('[data-act="cafeVoteEnd"]')).toBeNull();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('diffs the actual projection demand, with no reads from VM inspection, scrolling or an unchanged render', async () => {
    const { dom, w, port, buildModels, errors } = await boot();
    try {
      const bootNeeded = port.needed.mock.calls.flatMap(([diff]) => diff.added);
      expect(bootNeeded).toContain('sidebar');
      expect(bootNeeded).toContain('inbox');
      expect(bootNeeded.some((source) => source.startsWith('project.board'))).toBe(false);
      expect(bootNeeded.some((source) => source.startsWith('project.evaluation'))).toBe(false);
      // The release's project materials control shows the held library catalogue.
      expect(bootNeeded.some((source) => source.startsWith('project.memory'))).toBe(true);
      port.needed.mockClear();
      port.get.mockClear();
      for (let i = 0; i < 20; i++) w.eval('VM.navThreads();VM.chatStream();');
      w.document.dispatchEvent(new w.Event('scroll'));
      w.document.dispatchEvent(new w.MouseEvent('mouseover', { bubbles: true }));
      w.eval('render(true)');
      await w.__settled();
      expect(port.needed).not.toHaveBeenCalled();
      expect(port.get).not.toHaveBeenCalled();
      w.eval("ENGINE_PARTS.openTab('panel','board')");
      await w.__settled();
      expect(
        port.needed.mock.calls.flatMap(([diff]) => diff.added).some((source) => source.startsWith('project.board')),
      ).toBe(true);
      port.needed.mockClear();
      w.eval("A.tab({op:'close',r:'panel',k:'board'})");
      await w.__settled();
      expect(
        port.needed.mock.calls.flatMap(([diff]) => diff.removed).some((source) => source.startsWith('project.board')),
      ).toBe(true);
      port.needed.mockClear();
      w.eval("ENGINE_PARTS.openTab('panel','tasks')");
      await w.__settled();
      const taskReads = port.needed.mock.calls.flatMap(([diff]) => diff.added);
      // The header's tasksOpen count already subscribes to this source.
      expect(w.eval('[...heldNeeded]')).toContain('project.workbench.tasks');
      expect(taskReads.some((source) => source.startsWith('project.workbench.git'))).toBe(false);
      expect(taskReads.some((source) => source.startsWith('project.workbench.execution'))).toBe(false);
      expect(errors).not.toHaveBeenCalled();
      expect(buildModels).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('drops conversation reads when settings or a maximised tool replaces its projection', async () => {
    const { dom, w, port } = await boot();
    try {
      expect(w.eval("[...heldNeeded].some(function (k) { return k.indexOf('chat.messages.') === 0; })")).toBe(true);
      w.eval("go('members')");
      await w.__settled();
      expect(w.eval("[...heldNeeded].filter(function (key) { return key.indexOf('chat.messages.') === 0; })")).toEqual(
        [],
      );
      w.eval("go('chat-pdl-test'); ENGINE_PARTS.openTab('panel','tasks'); S.panelWide=true; render(true)");
      await w.__settled();
      expect(w.eval("[...heldNeeded].some(function (k) { return k.indexOf('chat.messages.') === 0; })")).toBe(false);
      expect(
        port.needed.mock.calls.flatMap(([diff]) => diff.removed).some((k: string) => k.startsWith('chat.messages.')),
      ).toBe(true);
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('applies a full history re-pull by id and retains every unchanged message reference', async () => {
    const { dom, w, data } = await boot();
    try {
      const base = data.messages[0];
      const before = [
        { ...base, id: 'same' },
        { ...base, id: 'removed' },
        { ...base, id: 'running', isStreaming: true, content: 'partial' },
      ];
      w.clowderChat.pushChat({ ...fixtureInput(data).chat, messages: before });
      const held = w.eval('chatDataSnapshot.chat.messages');
      const full = JSON.parse(
        JSON.stringify([
          { ...base, id: 'same' },
          { ...base, id: 'running', isStreaming: false, content: 'complete' },
          { ...base, id: 'added' },
        ]),
      );
      const diff = w.clowderChat.pushChat({ ...fixtureInput(data).chat, messages: full });
      expect(diff.collections.messages).toEqual({
        added: ['added'],
        removed: ['removed'],
        changed: ['running'],
        orderChanged: true,
      });
      const after = w.eval('chatDataSnapshot.chat.messages');
      expect(after[0]).toBe(held[0]);
      expect(after[1]).not.toBe(held[2]);
      expect(after.map((row: { id: string }) => row.id)).toEqual(['same', 'running', 'added']);
      expect(
        w.clowderChat.pushChat({ ...fixtureInput(data).chat, messages: JSON.parse(JSON.stringify(full)) }).collections,
      ).toEqual({});
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('handles a one-shot notification through the existing toast while another source is projected', async () => {
    const { dom, w } = await boot();
    try {
      w.eval("go('members')");
      await w.__settled();
      w.clowderChat.emit('notification:toast', {
        type: 'error',
        title: 'Scheduler',
        message: 'Command receipt',
        action: { label: 'Locate', threadId: 'pdl-test', messageId: 'reply-1' },
      });
      expect(w.document.querySelector('.toast')?.textContent).toBe('Scheduler · Command receiptLocate');
      expect(w.document.querySelector('.toast')?.getAttribute('data-tone')).toBe('danger');
      expect(w.document.querySelector('.toast [data-act="msgJump"]')?.getAttribute('data-mid')).toBe('reply-1');
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('opens an arriving teleport directly from settings without demanding the old conversation first', async () => {
    const { dom, w, action } = await boot();
    try {
      w.eval("go('members')");
      await w.__settled();
      w.clowderChat.emit('thread:teleport', { threadId: 'other-thread', messageId: 'target-message' });
      await w.__settled();
      expect(action).toHaveBeenCalledWith(
        'jump',
        { t: 'other-thread', thread: 'other-thread', mid: 'target-message' },
        undefined,
      );
      expect(w.eval('S.route')).toBe('members');
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('uses the same-origin package image for plugin rows and message identity', async () => {
    const plugin = {
      pluginId: 'dev.icon',
      displayName: 'Icon owner',
      artifact: 'installed',
      intent: 'enabled',
      source: { kind: 'local-archive' },
      actions: {},
      configFields: [],
      icon: { type: 'svg', src: '/api/plugin-manager/plugins/dev.icon/icon' },
    };
    const { dom, w } = await boot(undefined, undefined, undefined, {}, (port) => {
      const get = port.get;
      port.get = (path, params) =>
        path === '/api/plugin-manager/plugins' ? Promise.resolve({ plugins: [plugin] }) : get(path, params);
    });
    try {
      w.eval("go('ext')");
      await w.__settled();
      const icon = w.eval('VM.ext().groups[0].items[0].icon');
      expect(icon).toEqual(plugin.icon);
      expect(w.eval("whoInfo({kind:'plugin',instanceId:'dev.icon'}).img")).toBe(plugin.icon.src);
      expect(w.document.querySelector('[data-view="page.ext"] .glyph img')?.getAttribute('src')).toBe(
        '/api/plugin-manager/plugins/dev.icon/icon',
      );
      w.eval("window.pluginAvatar=whoAva({kind:'plugin',instanceId:'dev.icon'});");
      const avatar = w.document.createElement('div');
      avatar.innerHTML = w.pluginAvatar;
      expect(avatar.querySelector('[data-kind="plugin"][data-img]')?.getAttribute('style')).toContain(
        '--av-img:url("' + plugin.icon.src + '")',
      );
      expect(w.eval("WHO_DATA.plugins()['dev.icon'].name")).toBe('Icon owner');
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('keeps the application inbox state initialized while the held conversation source switches', async () => {
    const { dom, w, port, data, errors } = await boot(undefined, (data) => {
      data.threads.push({ ...data.threads[0], id: 'other-thread' });
    });
    try {
      const inbox = w.eval('CS.ib');
      data.threadId = 'other-thread';
      port.threadId = data.threadId;
      port.data = { ...port.data, chat: fixtureInput(data).chat };
      port.sidebarData = fixtureSidebar(data);
      w.clowderChat.update(port);
      w.eval('A.inboxToggle({},document.getElementById("app"))');
      await w.__settled();
      expect(w.eval('CS.ib')).toBe(inbox);
      expect(w.eval('CS.ib.time')).toBe('week');
      expect(w.document.querySelector('[data-popup="inbox"]')).not.toBeNull();
      expect(w.eval('VM.cafeInbox()')).not.toBeNull();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('does not redraw a thread action that has already committed the target conversation', async () => {
    const { dom, w, port, data, action, errors } = await boot(undefined, (data) => {
      data.threads.push({ ...data.threads[0], id: 'other-thread' });
    });
    try {
      await w.__settled();
      const update = () => {
        port.threadId = data.threadId;
        port.data = { ...port.data, chat: fixtureInput(data).chat };
        port.sidebarData = fixtureSidebar(data);
        w.clowderChat.update(port);
      };
      action.mockImplementation(async (name, args) => {
        if (name === 'thread' && data.threadId !== args.id) {
          data.threadId = args.id;
          update();
        }
        return undefined;
      });
      w.eval(`
        window.threadActionRenders = [];
        var originalThreadActionRender = render;
        window.render = function (keep) {
          window.threadActionRenders.push([S.thread, keep]);
          return originalThreadActionRender(keep);
        };
      `);
      await w.eval("A.thread({id: 'other-thread'})");
      await w.__settled();
      expect(w.threadActionRenders).toEqual([['other-thread', false]]);

      const composer = w.document.getElementById('chat-input');
      composer.focus();
      data.messages[1] = { ...data.messages[1], content: 'Later update for the selected conversation' };
      update();
      await w.__settled();
      expect(w.threadActionRenders).toEqual([
        ['other-thread', false],
        ['other-thread', true],
      ]);
      expect(w.document.querySelector('[data-mid="reply-1"]').textContent).toContain('Later update');
      expect(w.document.activeElement).toBe(composer);

      await w.eval("A.thread({id: 'other-thread'})");
      expect(w.threadActionRenders.at(-1)).toEqual(['other-thread', true]);
      expect(w.threadActionRenders).toHaveLength(3);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('shows the latest cached conversation messages before filling older history in small batches', async () => {
    const { dom, w, port, data, action, errors } = await boot(undefined, (data) => {
      data.threads.push({ ...data.threads[0], id: 'cached-thread' });
    });
    try {
      await w.__settled();
      action.mockImplementation(async (name, args) => {
        if (name !== 'thread') return;
        data.threadId = port.threadId = args.id;
        data.messages = Array.from({ length: 64 }, (_, index) => ({
          id: 'cached-' + index,
          type: 'user',
          content: 'Cached history entry ' + index,
          timestamp: Date.now() + index,
        }));
        port.data = { ...port.data, chat: fixtureInput(data).chat };
        port.sidebarData = fixtureSidebar(data);
        w.clowderChat.update(port);
      });
      w.eval(`
        window.historyBatchSizes = [];
        const drawHistory = render;
        render = function (keep) {
          drawHistory(keep);
          window.historyBatchSizes.push(document.querySelectorAll('#stream .cafe-m[data-mid^="cached-"]').length);
        };
      `);
      await w.eval("A.thread({id: 'cached-thread'})");
      const stream = w.document.getElementById('stream');
      expect(w.historyBatchSizes).toEqual([6]);
      expect(stream.querySelector('[data-mid="cached-63"]')).not.toBeNull();
      expect(stream.querySelector('[data-mid="cached-0"]')).toBeNull();

      await w.__settled();
      const batches: number[] = w.historyBatchSizes;
      expect(stream.querySelector('[data-mid="cached-0"]')).not.toBeNull();
      expect(batches.at(-1)).toBe(64);
      expect(batches.slice(1).every((size, index) => size - batches[index] <= 12)).toBe(true);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('hides a tooltip through pointer and keyboard input without closing a reopened tooltip', async () => {
    const { dom, w } = await boot();
    try {
      await w.__settled();
      const trigger = w.document.createElement('button');
      trigger.dataset.tip = 'Tooltip hot path';
      w.document.body.appendChild(trigger);
      w.tooltipTrigger = trigger;
      w.eval('tipShow(window.tooltipTrigger)');
      const tip = w.document.querySelector('.ui-tip');
      const hidePopover = vi.spyOn(tip, 'hidePopover');
      const anchor = tip.style.getPropertyValue('--u-anchor');
      const finishFrame = () => new Promise<void>((resolve) => w.requestAnimationFrame(() => w.setTimeout(resolve, 0)));

      trigger.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true }));
      expect(tip.classList.contains('on')).toBe(false);
      expect(hidePopover).not.toHaveBeenCalled();

      w.eval('tipShow(window.tooltipTrigger)');
      await finishFrame();
      expect(tip.classList.contains('on')).toBe(true);
      expect(tip.style.getPropertyValue('--u-anchor')).toBe(anchor);
      expect(tip.textContent).toBe('Tooltip hot path');
      expect(hidePopover).not.toHaveBeenCalled();

      trigger.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Shift', bubbles: true }));
      expect(tip.classList.contains('on')).toBe(false);
      expect(hidePopover).not.toHaveBeenCalled();
      await finishFrame();
      expect(hidePopover).toHaveBeenCalledOnce();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('r3b36 work more uses the held work source and ready widget HTML', async () => {
    const reviews = contentRuntimeReviews(),
      widget = {
        type: 'widget',
        name: 'Frozen work',
        catId: 'codex',
        createdAt: 1,
        threadId: 'source-thread',
        navigationId: 'work-one',
        work: reviews.openedWork.artifact.work,
        ref: 'content:widget',
        url: '',
      },
      source = {
        ...reviews,
        artifacts: { ...reviews.artifacts, works: [widget] },
        global: { ...reviews.global, works: [widget] },
        openedWork: null,
        widgets: { 'work-one': { work: widget, state: { status: 'ready', block: { html: '<p>Real widget</p>' } } } },
      };
    const { dom, w, port, buildModels, errors } = await boot(
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      {},
      { reviews: source },
    );
    try {
      await w.eval("A.workOpen({ id:'work-one'})");
      w.eval('render(true)');
      await w.__settled();
      expect(declaredMenu(w, 'download', '[data-view="page.work"] ')).toMatchObject([
        {
          act: 'download',
          data: {
            source: 'data:text/html;charset=utf-8,' + encodeURIComponent('<p>Real widget</p>'),
            name: 'Frozen work',
          },
        },
        { act: 'openUrl', data: { url: 'Frozen work' } },
        { act: 'copy', data: { v: 'Frozen work' } },
      ]);
      expect(w.document.querySelector('[data-pop="menu"]')?.textContent).toContain(w.eval('tc("common.download")'));
      const file = {
        ...reviews.openedWork.artifact,
        sourceFacts: {
          ...reviews.openedWork.artifact.sourceFacts,
          fileSource: { kind: 'workspace', path: 'art/owner.png', worktreeId: 'owner' },
        },
      };
      port.data.project = { reviews: { ...reviews, openedWork: { artifact: file } } };
      w.eval('CS.lb={mid:"",block:"",i:0}');
      w.clowderChat.update(port);
      await w.__settled();
      expect(w.eval('VM.work()')).toMatchObject({
        source: 'https://api.test/uploads/owner.png',
        openPath: 'art/owner.png',
      });
      const download = w.document.querySelector('[data-pop="media"] [data-act="workDownload"]');
      expect(download).not.toBeNull();
      const saved = vi.fn();
      w.savedWork = saved;
      w.eval('PLATFORM.download=window.savedWork');
      download.click();
      expect(saved).toHaveBeenCalledWith('Frozen work', { url: 'https://api.test/uploads/owner.png' });
      expect(buildModels).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('preserves multiline dialog text without changing required checks or single-line trimming', async () => {
    const { dom, w } = await boot();
    const saved = vi.fn();
    try {
      w.saveFields = saved;
      w.eval(`
        PDL_VIEWS['dlg.textFields'] = {
          title: 'Edit', ok: 'Save', okArgs: {},
          fields: [
            { id: 'edit-name', arg: 'name', label: 'Name', value: '  Title  ' },
            { id: 'edit-text', arg: 'text', label: 'Text', req: true, area: true },
          ],
        };
        dialog({ kind: 'textFields', on: window.saveFields });
      `);
      w.document.getElementById('edit-text').value = '  \n';
      await w.eval('dialogSubmit()');
      expect(saved).not.toHaveBeenCalled();
      const text = '  first line\n    second line\n';
      w.document.getElementById('edit-text').value = text;
      await w.eval('dialogSubmit()');
      expect(saved).toHaveBeenCalledWith({ name: 'Title', text });
    } finally {
      dom.window.close();
    }
  });
  it('r3b36 vote validates the declared form and waits for the real vote owner without a fake message', async () => {
    const { dom, w, port, errors } = await boot();
    try {
      w.eval('A.dialog({kind:"vote",question:"Ship?"})');
      expect(w.document.getElementById('vote-question').value).toBe('Ship?');
      w.document.getElementById('vote-options').value = 'Only one';
      await w.eval('dialogSubmit()');
      expect(port.post).not.toHaveBeenCalled();
      expect(w.document.getElementById('vote-options')).not.toBeNull();
      w.document.getElementById('vote-options').value = ' Ship \n Wait ';
      w.document.getElementById('vote-anonymous').click();
      w.document.getElementById('vote-timeout').value = '90';
      let finish!: () => void;
      port.post.mockImplementationOnce(
        async () =>
          new Promise<undefined>((resolve) => {
            finish = () => resolve(undefined);
          }),
      );
      const submit = w.eval('dialogSubmit()');
      expect(w.eval('S.dialog')).toBeNull(); // closed while its owner works; the trigger shows progress
      expect(port.post).toHaveBeenCalledWith(
        '/api/threads/pdl-test/vote/start',
        {},
        {
          question: 'Ship?',
          options: ['Ship', 'Wait'],
          anonymous: true,
          timeoutSec: 90,
        },
      );
      finish();
      await submit;
      expect(w.eval('S.dialog')).toBeNull();
      expect(w.eval('VM.chatStream().items.length')).toBe(2);
      w.eval('A.dialog({kind:"vote",question:"Again?"})');
      w.document.getElementById('vote-options').value = 'Yes\nNo';
      port.post.mockRejectedValueOnce(new Error('Vote already active'));
      await w.eval('dialogSubmit()');
      expect(w.document.querySelector('.dialog')?.textContent).toContain('Vote already active');
      expect(w.document.getElementById('vote-question').value).toBe('Again?');
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('r3b36 feature modal projects pushed backlog choices and keeps the draft on owner rejection', async () => {
    const { dom, w, data, action, buildModels, errors } = await boot(
      undefined,
      (data) => {
        data.threads[0].backlogItemId = 'backlog-old';
      },
      undefined,
      {},
      undefined,
      {},
      {
        board: {
          items: [
            { id: 'backlog-old', title: 'Prior feature' },
            { id: 'backlog-new', title: 'Next feature' },
          ],
          featureIds: [
            { id: 'backlog-old', featureId: 'F001' },
            { id: 'backlog-new', featureId: 'F002' },
          ],
        },
      },
    );
    try {
      w.eval('A.modal({v:"feature"})');
      expect(w.eval('VM.chatModal().view')).toBe('modal.feature');
      expect(w.document.getElementById('ft-sel').value).toBe('backlog-old');
      expect(w.document.getElementById('ft-sel').textContent).toContain('Next feature');
      const select = w.document.getElementById('ft-sel');
      select.value = 'backlog-new';
      select.dispatchEvent(new w.Event('change', { bubbles: true }));
      action.mockRejectedValueOnce(new Error('Feature owner changed'));
      await w.eval('FORMS.cafeModal()');
      expect(w.document.querySelector('[data-pop="chat.modal"]')?.textContent).toContain('Feature owner changed');
      expect(w.document.getElementById('ft-sel').value).toBe('backlog-new');
      action.mockImplementationOnce(async (_name, args) => {
        data.threads[0].backlogItemId = args.value;
        return true;
      });
      await w.eval('FORMS.cafeModal()');
      expect(action).toHaveBeenLastCalledWith('threadFeatureSave', { id: 'pdl-test', value: 'backlog-new' });
      expect(w.eval('CS.modal')).toBeNull();
      expect(w.eval('sidebarData().threads[0].backlogItemId')).toBe('backlog-new');
      expect(buildModels).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('r3b36 anno real selection trigger submits a quote comment rather than local prototype annotations', async () => {
    const { dom, w, action, errors } = await boot();
    try {
      w.eval(
        'CS.pop={kind:"textsel",mid:"reply-1",text:"消息已接入",selection:{messageId:"reply-1",includeText:true,blockIds:[]}};render(true)',
      );
      w.document.querySelector('[data-act="cafeSel"][data-v="anno"]').click();
      expect(w.document.querySelector('.dialog')).not.toBeNull();
      w.document.getElementById('an-text').value = 'Keep this context';
      w.document.getElementById('an-text').dispatchEvent(new w.Event('input', { bubbles: true }));
      await w.eval('FORMS.cafeModal()');
      expect(action).toHaveBeenCalledWith('messageQuote', {
        op: 'anno',
        selection: JSON.stringify({ messageId: 'reply-1', includeText: true, blockIds: [] }),
        comment: 'Keep this context',
      });
      expect(w.document.querySelector('[data-pop="chat.modal"]')).toBeNull();
      expect(typeof w.eval('MODALS.anno')).toBe('function');
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('r3b36 cafeMemRes projects real graph coordinates from a held search row', async () => {
    const owners = ownerData();
    owners.memory.explore.search = {
      key: JSON.stringify(['Needle', 'all', 'summary', 10]),
      load: '',
      data: {
        groups: [
          {
            results: [
              {
                id: 'real-result',
                displayType: 'document',
                title: 'Real memory result',
                snippet: 'Actual source',
                destination: { kind: 'document', anchor: 'actual-anchor', collection: 'actual-collection' },
                graph: { anchor: 'actual-anchor', collection: 'actual-collection' },
              },
            ],
          },
        ],
      },
    } as unknown as typeof owners.memory.explore.search;
    const { dom, w, action, buildModels, errors } = await boot(
      undefined,
      (_data, ui) => {
        Object.assign(ui.m, { view: 'search', searched: 'Needle' });
      },
      undefined,
      {},
      undefined,
      {},
      owners,
    );
    try {
      w.eval('go("memory")');
      await w.__settled();
      expect(w.document.querySelector('[data-view="cafe.memory"]').textContent).toContain('Real memory result');
      expect(w.eval('VM.cafeMemory().search.items[0]')).toMatchObject({
        graph: { anchor: 'actual-anchor', collection: 'actual-collection' },
        act: 'recallSource',
        args: { anchor: 'actual-anchor', collection: 'actual-collection' },
      });
      w.eval('A.set({path:\'cs.m.node|cs.m.view\',v:\'["actual-collection","actual-anchor"]|graph\'})');
      await w.__settled();
      expect(w.eval('CS.m.node')).toBe('["actual-collection","actual-anchor"]');
      expect(w.eval('CS.m.view')).toBe('graph');
      expect(action).toHaveBeenCalledWith('memoryGraphNode', {}, undefined);
      expect(buildModels).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('r3b36 lobby stays demo-only and the real composer plus menu draws no game trigger', async () => {
    const { dom, w, port, action, errors } = await boot();
    try {
      action.mockClear();
      w.document.querySelector('[data-pop="plus"]').click();
      await w.__settled();
      expect(w.document.querySelector('[data-pop="chat.pop"]').textContent).toContain('引用上下文');
      expect(w.eval('VM.chatPop().attachmentFull')).toBe(false);
      expect(w.eval('VM.chatPop().whisperOn')).toBe(false);
      expect(w.document.querySelector('[data-v="lobby"], [data-page="gameMode"]')).toBeNull();
      expect(w.eval('MODALS.lobby')).toBeUndefined();
      expect(w.eval('VM.chatStream().items.length')).toBe(2);
      expect(action).not.toHaveBeenCalled();
      const file = new w.File(['attachment'], 'owner.pdf', { type: 'application/pdf' });
      w.pickAttachment = vi.fn((_accept: string, consume: (file: File) => void) => consume(file));
      w.eval('PLATFORM.pickFile=window.pickAttachment');
      w.document.querySelector('[data-pop="chat.pop"] [data-act="cafeAttach"]').click();
      await w.__settled();
      expect(w.pickAttachment).toHaveBeenCalledWith('', expect.any(Function));
      expect(port.attach).toHaveBeenCalledWith([file]);
      expect(w.eval('CS.pop')).toBeNull();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  const chatPlacementData = () => ({
    proposals: {},
    bundles: {},
    queueTargets: {},
    delivery: {},
    repeatReceipts: {},
    deliveryErrors: {},
    proposalErrors: {},
  });
  it('opens the real queue-target dialog, projects held recipients, and submits their original CAS coordinates', async () => {
    const value = {
      cats: {
        participants: [{ catId: 'codex' }],
        routableNow: [{ catId: 'codex' }, { catId: 'done' }],
        routableNotJoined: [{ catId: 'new' }],
      },
      source: {
        sourceRecordId: 'source',
        targets: [
          { targetCatId: 'codex', actionable: true },
          { targetCatId: 'done', actionable: false },
        ],
      },
    };
    const read = { load: '', value };
    const { dom, w, port, buildModels } = await boot(undefined, undefined, undefined, {}, (port) => {
      const command = port.action;
      port.action = (name, args) => (name === 'queueTargetsRead' ? read : command(name, args));
    });
    try {
      port.data.project = { chatOwners: { ...chatPlacementData(), queueTargets: { '["pdl-test","queue-1"]': read } } };
      w.clowderChat.update(port);
      w.eval("A.queueTargets({entryId:'queue-1'})");
      await w.__settled();
      buildModels.mockClear();
      const vm = w.eval('VM.queueTargets()');
      expect(vm).toMatchObject({ pool: ['codex', 'new'], selected: ['codex'], dispatched: [{ id: 'done' }] });
      expect(buildModels).not.toHaveBeenCalled();
      w.eval("CS.queueTargets.selected=['new'];CS.queueTargets.strategies.new='interrupt_reply'");
      const action = vi.fn(async () => true);
      port.action = action;
      await w.eval('A.queueTargetsSave()');
      expect(action).toHaveBeenCalledWith('queueTargetsSave', {
        threadId: 'pdl-test',
        entryId: 'queue-1',
        value: JSON.stringify({
          sourceRecordId: 'source',
          observedPendingTargetIds: ['codex'],
          targets: [{ targetCatId: 'new', strategy: 'interrupt_reply', membershipAtOpen: 'admit' }],
        }),
      });
      expect(w.eval('S.dialog')).toBeNull();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('gives queue rows stable order keys from the real queue receipt and wires row menus without a second queue read', async () => {
    const { dom, w, port, action, buildModels, errors } = await boot(undefined, (data) => {
      data.queue = [
        {
          id: 'queue-1',
          threadId: 'pdl-test',
          userId: 'owner',
          content: 'Queued',
          messageId: null,
          mergedMessageIds: [],
          from: { kind: 'user', userId: 'owner' },
          targetCats: ['codex'],
          intent: 'send',
          status: 'queued',
          createdAt: 1,
        },
      ];
    });
    try {
      port.data.project = {
        chatOwners: {
          ...chatPlacementData(),
        },
      };
      w.clowderChat.update(port);
      buildModels.mockClear();
      const row = w.eval('VM.chatComposer().queue.items[0]');
      expect(row).toMatchObject({ key: 'queue-1', orderable: true });
      expect(row).toMatchObject({ index: 0, queued: true });
      expect(buildModels).not.toHaveBeenCalled();
      await w.eval("A.cafeQueueOrder({keys:['queue-1']})");
      expect(action).toHaveBeenCalledWith('cafeQueueOrder', { keys: '["queue-1"]' }, undefined);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('projects source-owned proposal decisions and callback menus without reading host models', async () => {
    const revision = `sha256:${'1'.repeat(64)}`;
    const { dom, w, port, action, buildModels } = await boot(
      undefined,
      (data) => {
        data.messages[0].extra = {
          custodyOfferV1: {
            offerId: 'offer',
            sourceMessageRevision: revision,
            policyVersion: 'v1',
            reasonCode: 'entrusted',
            disposition: 'pending',
          },
        };
        data.messages[1].source = { connector: 'callback-auth', label: 'Callback', icon: 'alert' };
        data.messages[1].extra = {
          rich: {
            v: 1,
            blocks: [
              {
                v: 1,
                id: 'cb',
                kind: 'card',
                title: 'Auth',
                meta: {
                  kind: 'callback_auth_failure',
                  reason: 'revoked',
                  tool: 'write',
                  catId: 'codex',
                  threadId: 'pdl-test',
                  userId: 'owner',
                  failedAt: 1,
                },
              },
            ],
          },
        };
      },
      undefined,
      {},
      (port) => {
        const command = port.action;
        port.action = (name, args) => (name === 'proposalOwnerDecide' ? { ok: true } : command(name, args));
      },
    );
    try {
      const source = {
        ...chatPlacementData(),
        proposals: {
          'user-1': {
            load: '',
            value: { offer: { offerId: 'offer', disposition: 'pending' }, sourceMessageRevision: revision },
          },
        },
      };
      port.data.project = { chatOwners: source };
      w.clowderChat.update(port);
      await w.__settled();
      buildModels.mockClear();
      const items = w.eval('VM.chatStream().items');
      expect(items[0]).toMatchObject({
        kind: 'proposal',
        card: {
          decisions: [
            { mid: 'user-1', offerId: 'offer', sourceMessageRevision: revision, v: 'accept' },
            { v: 'refuse' },
          ],
        },
      });
      expect(items[1]).toMatchObject({ kind: 'cbauth', card: { reason: 'revoked' } });
      expect(buildModels).not.toHaveBeenCalled();
      expect(declaredMenu(w, 'cbAuthHideSimilar')).toMatchObject([
        { act: 'cbAuthHideSimilar', data: { mid: 'reply-1' } },
      ]);
      await w.eval("A.cbAuthHideSimilar({mid:'reply-1'})");
      expect(action).toHaveBeenCalledWith('cbAuthHideSimilar', { mid: 'reply-1' });
      w.eval('window.ownerRenders=0;onRender(function(){window.ownerRenders++;});');
      buildModels.mockClear();
      port.data.project = { chatOwners: source };
      w.clowderChat.update(port);
      expect(w.ownerRenders).toBe(0);
      expect(buildModels).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('opens and retries the message-bundle chip with held source content and tombstones', async () => {
    const { dom, w, port, action, buildModels } = await boot(undefined, (data) => {
      data.messages[0].extra = {
        messageBundle: { v: 1, sourceThreadId: 'source-thread', items: [{ kind: 'message', messageId: 'original' }] },
      };
    });
    try {
      port.data.project = {
        chatOwners: {
          ...chatPlacementData(),
          bundles: {
            'user-1': {
              load: '',
              value: {
                items: [
                  {
                    status: 'available',
                    from: { kind: 'user', userId: 'owner' },
                    timestamp: 1,
                    readableContent: 'Resolved source quote',
                    comment: 'Comment',
                  },
                  { status: 'tombstone', messageId: 'removed', reason: 'source_changed' },
                ],
              },
            },
          },
        },
      };
      w.clowderChat.update(port);
      await w.eval("A.messageBundleOpen({id:'user-1'})");
      expect(action).toHaveBeenCalledWith('messageBundleOpen', { id: 'user-1' }, undefined);
      buildModels.mockClear();
      expect(w.eval('VM.chatStream().items[0].embeds.find(x=>x.bundle).bundle')).toMatchObject({
        open: true,
        items: [
          { readableContent: 'Resolved source quote', comment: 'Comment', status: 'available' },
          { status: 'tombstone', messageId: 'removed', reason: 'source_changed' },
        ],
      });
      expect(buildModels).not.toHaveBeenCalled();
      action.mockClear();
      await w.eval("A.messageBundleOpen({id:'user-1'})");
      expect(action).not.toHaveBeenCalled();
      expect(w.eval('VM.chatStream().items[0].embeds.find(x=>x.bundle).bundle.open')).toBe(false);
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('opens delivery recovery from the receipt and keeps retry, repeat and partial reads separate', async () => {
    const { dom, w, port, action, buildModels } = await boot(undefined, (data) => {
      data.messages[0].lifecycle = {
        kind: 'input',
        orderKey: '1:user-1',
        dispatchRefs: [{ targetId: 'codex', phase: 'dispatched', dispatchedAt: 1, statusMessageId: 'failure' }],
      };
    });
    try {
      const deliveryRead: ReturnType<typeof useChatOwnerBindings>['data']['delivery'][string][string] = {
        load: '',
        value: { status: 'failed' },
      };
      port.data.project = {
        chatOwners: {
          ...chatPlacementData(),
          delivery: { '["pdl-test","user-1"]': { codex: deliveryRead } },
        },
      };
      w.clowderChat.update(port);
      const receipt = w.eval('VM.chatStream().items[0].delivery[0]');
      expect(receipt.open).toEqual({ act: 'cafeDelivery', args: { threadId: 'pdl-test', sourceMessageId: 'user-1' } });
      await w.eval("A.cafeDelivery({threadId:'pdl-test',sourceMessageId:'user-1'})");
      await w.__settled();
      buildModels.mockClear();
      expect(w.eval('VM.chatPop().delivery.items[0]')).toMatchObject({
        who: 'codex',
        canRetry: true,
        canRepeat: false,
        noReply: true,
      });
      expect(buildModels).not.toHaveBeenCalled();
      expect(action).toHaveBeenCalledWith(
        'cafeDeliveryRead',
        { threadId: 'pdl-test', sourceMessageId: 'user-1', targets: '["codex"]' },
        undefined,
      );
      deliveryRead.value = {
        status: 'unavailable',
        remediation: { kind: 'check_session_plugin', pluginId: 'official.agent-kimi', pluginDisabled: true },
      };
      w.clowderChat.update(port);
      await w.__settled();
      const detail = w.eval('VM.chatPop().delivery.items[0]');
      expect(detail.help).toContain('official.agent-kimi');
      expect(detail.settingsPage).toBe('extItem-official.agent-kimi');
      expect(detail.canRetry || detail.canRepeat).toBe(false);
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('anchors delivery to a generic component and accepts a trigger outside a content container', async () => {
    const { dom, w } = await boot();
    try {
      w.eval(
        'window.anchors=[];window.originalSpot=spotOpen;spotOpen=function(mode,host,rect,open){window.anchors.push([mode,host]);open(null);};A.cafeDeliveryRead=function(){};',
      );
      const host = w.document.createElement('section'),
        trigger = w.document.createElement('button');
      host.setAttribute('data-c', 'example');
      host.append(trigger);
      w.document.body.append(host);
      w.deliveryTrigger = trigger;
      w.eval("A.cafeDelivery({threadId:'pdl-test',sourceMessageId:'user-1'},window.deliveryTrigger)");
      expect(w.anchors).toEqual([['point', host]]);
      const outside = w.document.createElement('button');
      w.document.body.append(outside);
      w.deliveryTrigger = outside;
      w.eval("A.cafeDelivery({threadId:'pdl-test',sourceMessageId:'user-1'},window.deliveryTrigger)");
      expect(w.anchors).toHaveLength(1);
      expect(w.eval('CS.pop.sourceMessageId')).toBe('user-1');
    } finally {
      dom.window.close();
    }
  });
  it('applies guide admission from backend data and sends all lifecycle actions to the real owner', async () => {
    const { dom, w, port, action } = await boot();
    try {
      port.data.project = {
        chatOwners: {
          ...chatPlacementData(),
          onboarding: {
            demo: { status: 'completed', autoEligible: false },
            entry: { status: 'pending', autoEligible: true },
          },
        },
      };
      w.clowderChat.update(port);
      expect(w.eval('S.popOn.guide')).toBe(false);
      expect(w.eval('S.popOn.nativeSetup')).toBe(true);
      const command = action.getMockImplementation()!;
      action.mockImplementation((name, args, el) =>
        name === 'guideNext' ? { status: 'pending' } : command(name, args, el),
      );
      for (const name of ['guideAdmission', 'guideDismiss', 'guideNext', 'guideEntryDismiss', 'guideEntryComplete']) {
        await w.eval(`A.${name}()`);
        expect(action).toHaveBeenCalledWith(name, {}, undefined);
      }
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('keeps first-run guidance closed when only one onboarding receipt is known', async () => {
    const { dom, w, port, errors } = await boot();
    try {
      port.data.project = {
        chatOwners: {
          ...chatPlacementData(),
          onboarding: { demo: { status: 'completed', autoEligible: false } },
        },
      };
      w.clowderChat.update(port);
      expect(errors).not.toHaveBeenCalled();
      expect(w.eval('S.popOn.nativeSetup')).toBeUndefined();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('restores the backend inbox undo receipt and rechecks batch-ignore coverage before saving', async () => {
    let receipt: { undoId: string; remaining: number } | null = { undoId: 'undo-1', remaining: 2 };
    let revision = 3;
    const requests = [
      {
        threadId: 'source-thread',
        messageId: 'mentioned',
        expectedRevision: 2,
        preferenceCoordinate: { kind: 'mention', threadId: 'source-thread', messageId: 'mentioned' },
      },
    ];
    const { dom, w, port, action, buildModels } = await boot(undefined, undefined, undefined, {}, (port) => {
      const get = port.get;
      port.get = vi.fn(async (path, params) =>
        path === '/api/concierge/work/mentions/last-handling'
          ? { receipt }
          : path === '/api/concierge/work/mentions/handling-preview'
            ? {
                period: 'week',
                ownerUserId: 'owner',
                requests,
                coverage: { state: 'complete' },
                consistency: { state: 'verified' },
                personalView: { preferenceRevision: revision, ignoredCount: 1 },
              }
            : get(path, params),
      );
      port.post = vi.fn(async (path) => {
        if (path.endsWith('/undo')) receipt = null;
        return {};
      });
    });
    try {
      expect(w.eval('VM.cafeInbox().undoReceipt')).toEqual({ undoId: 'undo-1', remaining: 2 });
      await w.eval("A.cafeIbUndo({undoId:'undo-1'})");
      expect(port.post).toHaveBeenCalledWith('/api/concierge/work/mentions/undo', {}, { undoId: 'undo-1' });
      expect(w.eval('VM.cafeInbox().undoReceipt')).toBeNull();
      await w.eval("A.modal({v:'ibIgnore'})");
      buildModels.mockClear();
      expect(w.eval('VM.chatModal().view')).toBe('modal.ibIgnore');
      expect(w.eval('VM.chatModal().submission.disabled')).toBeFalsy();
      expect(buildModels).not.toHaveBeenCalled();
      revision = 4;
      expect(await w.eval('FORMS.cafeModal()')).toBe(false);
      expect(w.eval('CS.modal.error')).toBeTruthy();
      expect(action.mock.calls.filter(([name]) => name === 'inboxIgnore')).toHaveLength(0);
      expect(await w.eval('FORMS.cafeModal()')).toBe(true);
      expect(action).toHaveBeenCalledWith('inboxIgnore', {
        value: JSON.stringify({
          expectedOwnerUserId: 'owner',
          expectedRevision: 4,
          ignore: [requests[0].preferenceCoordinate],
          restore: [],
        }),
      });
      expect(w.eval('CS.modal')).toBeNull();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('shows the default workspace in the picker without a persistent sidebar path or a selected project', async () => {
    const { dom, w } = await boot(undefined, (data) => {
      data.threadId = 'default';
      data.defaultWorkspace = { path: '/workspace/example', name: 'example' };
    });
    try {
      expect(w.eval('VM.chatComposer().proj')).toMatchObject({
        name: 'example',
        path: '/workspace/example',
        isDefault: true,
      });
      expect(w.eval('VM.navThreads().workspace.path')).toBe('/workspace/example');
      expect(w.document.querySelectorAll('[data-note="default-workspace"]')).toHaveLength(0);
      expect(w.document.body.textContent).not.toContain('/workspace/example');
      const picker = w.document.querySelector('[data-act="popOpen"][data-pop="projPick"]');
      expect(picker?.textContent).toContain('默认工作区 · example');
      expect(picker?.getAttribute('data-tip')).toContain('/workspace/example');
      w.eval("CS.pop={kind:'projPick'};render(true)");
      expect(w.eval('VM.chatPop().noHomeProject')).toBe(true);
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('binds a relative chat file tab to the lazily discovered worktree', async () => {
    const { dom, w, action } = await boot();
    try {
      w.eval("S.ws.wt = ''");
      action.mockResolvedValueOnce({ w: 'project' });
      await w.eval("A.fileOpen({v:'./reports/note.md:12-16'})");
      expect(action).toHaveBeenCalledWith('fileOpen', { p: 'reports/note.md', w: '' }, undefined);
      expect(w.eval('projectFiles[S.panel]')).toEqual({ p: 'reports/note.md', w: 'project' });
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('shows the permitted reason for rejected file links without echoing the path or raw error', async () => {
    const { dom, w, action } = await boot();
    try {
      for (const [code, text] of [
        ['not_found', '文件不存在。'],
        ['access_denied', '没有权限读取文件。'],
        ['unsupported_text', '这种文件不能在这里预览'],
        ['file_required', '这种文件不能在这里预览'],
        [
          'source_resolution_unavailable',
          '暂时无法确认文件对应的工作区目录。请检查已连接的目录是否可访问，然后重试打开此文件。',
        ],
      ]) {
        action.mockRejectedValueOnce(Object.assign(new Error('raw details'), { code }));
        await w.eval("A.wsFile({p:'/outside/entry.md'})");
        expect(w.eval('S.toast')).toBe(text);
      }
      expect(w.eval('JSON.stringify(TOAST_LOG)')).not.toContain('raw details');
      action.mockResolvedValueOnce({ code: 'connection_required' });
      await w.eval("A.wsFile({p:'D:/outside/entry.md'})");
      expect(w.eval('S.toast')).toContain('先连接');
    } finally {
      dom.window.close();
    }
  });

  // A browser runs execCommand('copy') by firing a copy event whose clipboardData the page fills.
  const realCopyCommand = (
    w: Window & typeof globalThis,
    expected: string,
    handedOver: Record<string, string>,
    onField?: (field: HTMLTextAreaElement, connected: boolean) => void,
  ) =>
    vi.fn(() => {
      const focused = w.document.activeElement as HTMLTextAreaElement | null;
      const active =
        focused?.value === expected
          ? focused
          : Array.from(w.document.querySelectorAll('textarea')).find((el) => el.value === expected);
      if (!active) return false;
      onField?.(active, active.isConnected);
      const event = new w.Event('copy', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: {
          setData: (type: string, value: string) => {
            handedOver[type] = value;
          },
        },
      });
      active.dispatchEvent(event);
      return true;
    });
  it('does not confirm a failed clipboard write and can copy via the document fallback', async () => {
    const { dom, w } = await boot();
    try {
      Object.defineProperty(w.navigator, 'clipboard', {
        value: { writeText: () => Promise.reject(new Error('not allowed')) },
      });
      const handedOver: Record<string, string> = {};
      const copy = realCopyCommand(w, 'sample text', handedOver);
      w.document.execCommand = copy;
      const copied = vi.fn();
      w.eval('ENGINE_PARTS').copied = copied;
      await w.eval("copyText('sample text', document.body)");
      expect(copy).toHaveBeenCalledWith('copy');
      expect(handedOver['text/plain']).toBe('sample text');
      expect(copied).toHaveBeenCalledTimes(1);
      copy.mockReturnValue(false);
      await w.eval("copyText('sample text', document.body)");
      expect(copied).toHaveBeenCalledTimes(1);
      expect(w.eval('JSON.stringify(TOAST_LOG)')).toContain('复制失败');
      await expect(w.eval("PLATFORM.clipboard('sample text')")).rejects.toThrow('复制失败');
      // Returning true without firing a copy event hands over no data and must not confirm.
      const silentTrue = vi.fn(() => true);
      w.document.execCommand = silentTrue;
      await w.eval("copyText('sample text', document.body)");
      expect(silentTrue).toHaveBeenCalledWith('copy');
      expect(copied).toHaveBeenCalledTimes(1);
      expect(w.eval('JSON.stringify(TOAST_LOG)')).toContain('复制失败');
    } finally {
      dom.window.close();
    }
  });
  it('waits for file copies and checks silent no-ops only when clipboard read access is already granted', async () => {
    const { dom, w } = await boot();
    try {
      let clipboard = '';
      const copied = vi.fn();
      w.eval('ENGINE_PARTS').copied = copied;
      const readText = vi.fn(async () => clipboard);
      const query = vi.fn(async () => ({ state: 'granted' }));
      Object.defineProperty(w.navigator, 'permissions', { value: { query } });
      Object.defineProperty(w.navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async () => {}, readText },
      });
      const button = w.document.createElement('button');
      button.dataset.act = 'copy';
      button.dataset.v = 'docs/交付 样本.md';
      w.document.body.appendChild(button);
      const firstHandedOver: Record<string, string> = {};
      const copy = realCopyCommand(w, 'docs/交付 样本.md', firstHandedOver);
      w.document.execCommand = copy;
      button.click();
      expect(w.eval('SETTLE.hold')).toBeGreaterThan(0);
      await w.__settled();
      expect(copy).toHaveBeenCalledWith('copy');
      expect(firstHandedOver['text/plain']).toBe('docs/交付 样本.md');
      expect(copied).not.toHaveBeenCalled();
      expect(w.eval('JSON.stringify(TOAST_LOG)')).toContain('复制失败');
      expect(query).toHaveBeenCalledWith({ name: 'clipboard-read' });

      const handedOver: Record<string, string> = {};
      w.document.execCommand = realCopyCommand(w, 'feedback/initial-thread', handedOver, (field) => {
        clipboard = field.value;
      });
      await w.eval("PLATFORM.clipboard('feedback/initial-thread')");
      expect(handedOver['text/plain']).toBe('feedback/initial-thread');
      expect(clipboard).toBe('feedback/initial-thread');

      query.mockResolvedValue({ state: 'prompt' });
      readText.mockClear();
      await w.eval("PLATFORM.clipboard('ordinary text')");
      expect(readText).not.toHaveBeenCalled();

      // Without a secure-context clipboard API the selected-field copy runs synchronously in the gesture stack.
      Object.defineProperty(w.navigator, 'clipboard', { configurable: true, value: undefined });
      const offlineHandedOver: Record<string, string> = {};
      w.document.execCommand = realCopyCommand(w, 'offline sync', offlineHandedOver);
      const pending = w.eval("PLATFORM.clipboard('offline sync')");
      expect(offlineHandedOver['text/plain']).toBe('offline sync');
      await pending;
      expect(readText).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('copies through a real copy event on the temporary field when the clipboard write is denied', async () => {
    const { dom, w } = await boot();
    try {
      const writeText = vi.fn().mockRejectedValue(new Error('not allowed'));
      const readText = vi.fn(async () => '');
      const query = vi.fn(async () => ({ state: 'prompt' }));
      Object.defineProperty(w.navigator, 'permissions', { value: { query } });
      Object.defineProperty(w.navigator, 'clipboard', { value: { writeText, readText } });
      const copied = vi.fn();
      w.eval('ENGINE_PARTS').copied = copied;
      // A browser fires the copy event while running execCommand('copy'); the page must fill text/plain itself.
      const handedOver: Record<string, string> = {};
      const fields: HTMLTextAreaElement[] = [];
      let connectedDuringCopy = false;
      const text = 'feedback/初始 thread';
      w.document.execCommand = realCopyCommand(w, text, handedOver, (field, connected) => {
        fields.push(field);
        connectedDuringCopy = connected;
      });
      const interfered = vi.fn();
      w.document.addEventListener('copy', (event: ClipboardEvent) => {
        interfered();
        event.clipboardData?.setData('text/plain', 'interfered');
      });

      const button = w.document.createElement('button');
      button.dataset.act = 'copy';
      button.dataset.v = text;
      w.document.body.appendChild(button);
      button.focus();
      button.click();
      expect(w.eval('SETTLE.hold')).toBeGreaterThan(0);
      await w.__settled();

      expect(writeText).toHaveBeenCalledWith(text);
      expect(fields).toHaveLength(1);
      const field = fields[0]!;
      expect(field.tagName).toBe('TEXTAREA');
      expect(field.value).toBe(text);
      expect(connectedDuringCopy).toBe(true);
      expect(handedOver['text/plain']).toBe(text);
      expect(interfered).not.toHaveBeenCalled();
      expect(field.isConnected).toBe(false);
      expect(w.document.activeElement).not.toBe(field);
      // The read permission was never granted: the fallback must not ask the clipboard for its content.
      expect(readText).not.toHaveBeenCalled();
      expect(copied).toHaveBeenCalledTimes(1);
      expect(w.eval('JSON.stringify(TOAST_LOG)')).not.toContain('复制失败');

      // Granted but the readback is still empty: the silent no-op still fails instead of confirming.
      query.mockResolvedValue({ state: 'granted' });
      readText.mockResolvedValue('');
      button.click();
      await w.__settled();
      expect(fields).toHaveLength(2);
      expect(fields[1]!.isConnected).toBe(false);
      expect(readText).toHaveBeenCalledTimes(1);
      expect(copied).toHaveBeenCalledTimes(1);
      expect(w.eval('JSON.stringify(TOAST_LOG)')).toContain('复制失败');
    } finally {
      dom.window.close();
    }
  });
  it('keeps a declared required dialog argument open until it contains text', async () => {
    const { dom, w } = await boot();
    try {
      const submit = vi.fn();
      w.eval("dialog({ title: 'Add', ok: 'Save', fields: [{ id: 'entry', arg: 'text', req: true }] })");
      w.eval('S.dialog').on = submit;
      const field = w.document.getElementById('entry');
      field.value = '   ';
      await w.eval('dialogSubmit()');
      expect(submit).not.toHaveBeenCalled();
      expect(w.eval('S.dialog.error')).toBeTruthy();
      w.document.getElementById('entry').value = 'sample';
      await w.eval('dialogSubmit()');
      expect(submit).toHaveBeenCalledTimes(1);
    } finally {
      dom.window.close();
    }
  });
  it('copies the sidebar conversation ID from the chosen row without switching conversations', async () => {
    const { dom, w } = await boot(undefined, (data) => {
      data.threads = [...data.threads, { ...data.threads[0], id: 'other-thread', title: 'Other thread' }];
    });
    try {
      const writeText = vi.fn();
      Object.defineProperty(w.navigator, 'clipboard', { value: { writeText } });
      for (const id of ['other-thread', 'pdl-test']) {
        declaredMenu(w, 'copy', '[data-tid="' + id + '"] ');
        const copy = w.document.querySelector('#menu [data-act="copy"]');
        expect(copy.textContent).toContain('复制会话 ID');
        copy.click();
        await w.__settled();
        expect(writeText).toHaveBeenLastCalledWith(id);
        expect(w.eval('chatPort.threadId')).toBe('pdl-test');
      }
    } finally {
      dom.window.close();
    }
  });
  it('the message toolbar quote names the message it quotes', async () => {
    const { dom, w, action } = await boot();
    try {
      const button = w.document.querySelector('[data-act="reply"][data-i]') as HTMLElement;
      const mid = w.eval(`chatRead('chatStream').items[${button.dataset.i}].mid`);
      button.click();
      await w.__settled();
      expect(action).toHaveBeenCalledWith('reply', expect.objectContaining({ mid }), expect.anything());
    } finally {
      dom.window.close();
    }
  });
  it('confirms before revealing whispers and sends candidate undo to its original writer', async () => {
    const { dom, w, action } = await boot(undefined, undefined, undefined, { memoryState: { lib: 'done' } });
    try {
      w.eval("A.cafeReveal({id:'pdl-test'})");
      await w.eval('S.dialog.on()');
      expect(action).toHaveBeenCalledWith('cafeReveal', { id: 'pdl-test' });
      await w.eval("A.cafeCandUndo({id:'marker-1'})");
      expect(action).toHaveBeenCalledWith('cafeCandUndo', { id: 'marker-1' }, undefined);
      expect(w.eval('CS.m.lib')).toBe('pending');
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('projects the held voice service notice without changing the chat owner model across repeated reads', async () => {
    const { dom, w } = await boot();
    try {
      w.clowderChat.pushProject({ voice: { ...ownerData().voice, services: { load: '', items: [] } } });
      await w.__settled();
      const count = w.eval("chatRead('chatComposer').notices.length");
      for (let i = 0; i < 100; i++) expect(w.eval('projectVoice().composerVoice.service.state')).toBe('none');
      expect(w.eval("chatRead('chatComposer').notices.length")).toBe(count);
    } finally {
      dom.window.close();
    }
  });

  it('registers the rail entry and rich-card template of an installed plugin whose inventory arrives during boot', async () => {
    // The _local projection can report `consolePdl: unknown` before a package console is readable, and the
    // host publishes the inventory through the coalesced startup snapshot. The PDL phase must still register
    // the fragment: the sidebar entry comes from its inserts and the card from its chat.rich template.
    const plugin = {
      pluginId: 'official.feedback',
      displayName: 'Feedback',
      packageDigest: 'feedback-bundled',
      artifact: 'installed',
      intent: 'enabled',
      consolePdl: 'unknown',
      actions: {},
      source: { kind: 'local-archive' },
    };
    const fragment = {
      id: plugin.pluginId,
      inserts: [
        {
          id: 'feedback',
          anchor: 'inbox',
          at: 'before',
          node: {
            title: '问题反馈',
            icon: 'box',
            open: { node: 'feedback.panel' },
          },
        },
        {
          id: 'feedback-tool',
          anchor: 'panel.tools',
          at: 'inside',
          node: {
            title: '反馈工具',
            icon: 'box',
            sub: '副标题测试',
            open: { node: 'feedback.panel', anchor: 'panel', as: 'beside' },
          },
        },
      ],
      templates: [
        {
          slot: 'chat.rich',
          id: 'sample-card',
          keys: ['card.sample_card'],
          node: { blocks: [{ type: 'text', text: '示例卡片' }] },
        },
      ],
      views: {
        'feedback.panel': { type: 'frame', route: 'plug-feedback', src: 'https://plugin.test/feedback' },
      },
    };
    const { dom, w, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
      const original = port.get;
      port.get = async (path, params) =>
        path === '/api/plugin-manager/plugins'
          ? { plugins: [plugin] }
          : path === '/api/plugin-manager/pdl/' + plugin.pluginId + '/index'
            ? { fragment }
            : original(path, params);
    });
    try {
      await vi.waitFor(() =>
        expect(w.document.querySelector('[data-entry="plugin:official.feedback/feedback"]')).not.toBeNull(),
      );
      // The built-in entries still render next to the plugin one (the insert sits before the inbox entry).
      expect(w.document.querySelector('[data-entry="inbox"]')).not.toBeNull();
      const pluginEntries = Array.from<Element>(w.document.querySelectorAll('[data-entry^="plugin:"]')).map(
        (element: Element) => element.getAttribute('data-entry'),
      );
      expect(pluginEntries).toContain('plugin:official.feedback/feedback');
      expect(w.eval("!!pdlTyped('chat.rich','card.sample_card')")).toBe(true);
      expect(w.eval("!!pdlTyped('chat.rich','card.unknown_card')")).toBe(false);
      expect(w.eval("PANEL_VIEWS['feedback.panel'] && PANEL_VIEWS['feedback.panel'][5]")).toBe('副标题测试');
      expect(w.eval('PDL_INSERT_SKIPS')).toEqual({});
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it.each([
    'messages',
    'queue',
    'questions',
    'cats',
    'contexts',
  ] as const)('holds %s by id, ignores an unchanged push and projects without a host model read', async (owner) => {
    const record: RuntimeInteractionRecord = {
      request: {
        version: 1,
        kind: 'question',
        interactionId: 'question-1',
        owner: { userId: 'owner', threadId: 'pdl-test', catId: 'codex', invocationId: 'turn-1' },
        provider: { providerId: 'codex', method: 'question', requestId: 'request-1' },
        createdAt: 1,
        title: 'Original question',
        questions: [{ id: 'answer', header: 'Answer', question: 'Choose', isSecret: false }],
      },
      source: {
        kind: 'provider_request',
        provider: { providerId: 'codex', method: 'question', requestId: 'request-1' },
      },
      returnBinding: { kind: 'provider_waiter' },
      status: 'pending',
      hostEpoch: 'epoch',
      revision: 1,
      cardRef: { threadId: 'pdl-test', messageId: 'reply-1', blockId: 'block-1' },
      updatedAt: 1,
    };
    const { dom, w, data, ui, buildModels, errors } = await boot(undefined, (data, ui) => {
      data.queue = [
        {
          id: 'queue-1',
          threadId: 'pdl-test',
          userId: 'owner',
          content: 'Original queue',
          messageId: null,
          mergedMessageIds: [],
          from: { kind: 'user', userId: 'owner' },
          targetCats: ['codex'],
          intent: 'send',
          status: 'queued',
          createdAt: 1,
        },
      ];
      data.contexts = [
        {
          v: 1,
          id: 'context-1',
          kind: 'quote',
          text: 'Original quote',
          source: { kind: 'message', threadId: 'pdl-test', messageId: 'user-1' },
        },
      ];
      data.questions = {
        'question-1': {
          record,
          current: true,
          refresh: async () => {
            throw new Error('VM must not refresh');
          },
        },
      };
      data.messages[1].extra = {
        runtimeInteractionCard: {
          version: 1,
          interactionId: 'question-1',
          blockId: 'block-1',
          requestKind: 'question',
        },
      };
      ui.memberCard = 'codex';
    });
    try {
      w.eval(
        'window.ownerRenders=0;onRender(function(){window.ownerRenders++;});window.heldFirst=chatDataSnapshot.chat.messages[0];',
      );
      const unchanged = w.eval('chatDataSnapshot.chat');
      buildModels.mockClear();
      const empty = w.clowderChat.pushChat(unchanged);
      expect(empty).toEqual({ collections: {}, fields: [] });
      expect(w.ownerRenders).toBe(0);
      expect(buildModels).not.toHaveBeenCalled();
      if (owner === 'messages') data.messages[1].content = 'Changed message';
      if (owner === 'queue') data.queue[0].content = 'Changed queue';
      if (owner === 'questions')
        data.questions['question-1'].record = {
          ...record,
          revision: 2,
          request: { ...record.request, title: 'Changed question' },
        };
      if (owner === 'cats') data.cats[0].displayName = 'Changed member';
      if (owner === 'contexts')
        data.contexts[0] = {
          v: 1,
          id: 'context-1',
          kind: 'quote',
          text: 'Changed quote',
          source: { kind: 'message', threadId: 'pdl-test', messageId: 'user-1' },
        };
      const next = fixtureInput(data).chat;
      const diff = w.clowderChat.pushChat(next);
      expect(diff).toEqual({
        collections: {
          [owner]: {
            added: [],
            changed: [
              { messages: 'reply-1', queue: 'queue-1', questions: 'question-1', cats: 'codex', contexts: 'context-1' }[
                owner
              ],
            ],
            removed: [],
            orderChanged: false,
          },
        },
        fields: [],
      });
      await w.__settled();
      expect(w.ownerRenders).toBe(1);
      expect(w.eval('chatDataSnapshot.chat.messages[0]===window.heldFirst')).toBe(true);
      buildModels.mockClear();
      for (let i = 0; i < 20; i++) {
        w.eval(
          'VM.chatHeader();VM.chatPage();VM.chatComposer();VM.chatStream();VM.chatPop();VM.memberCard();WHO_DATA.members();WHO_DATA.me();',
        );
      }
      expect(buildModels).not.toHaveBeenCalled();
      if (owner === 'messages') expect(w.eval('VM.chatStream().items[1].md')).toBe('Changed message');
      if (owner === 'queue') expect(w.eval('VM.chatComposer().queue.items[0].text')).toBe('Changed queue');
      if (owner === 'questions') expect(w.eval('VM.chatStream().items[1].card.title')).toBe('Changed question');
      if (owner === 'cats') expect(w.eval('VM.memberCard().rows[0].name')).toBe('Changed member');
      if (owner === 'contexts') expect(w.eval('VM.chatComposer().input.draft.ctx[0].text')).toBe('Changed quote');
      // Selection is console UI state: a VM projects it without requesting data or models.
      ui.multi = true;
      ui.picked['reply-1'] = { text: true, blocks: {} };
      expect(w.eval('VM.chatStream().items[1].picked')).toBe(true);
      expect(buildModels).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('docks the single home composer after recent works while either declared preview is open', async () => {
    const { dom, w, buildModels } = await boot(
      undefined,
      (data) => {
        data.threadId = 'default';
      },
      undefined,
      {},
      undefined,
      {},
      { recentWorks: { projectId: null, load: 'empty', artifacts: [] } },
    );
    try {
      const home = w.document.createElement('div');
      for (const [preview, state] of [
        [false, 'CS.lb=null;S.ws.clipPreview=null;'],
        [true, 'CS.lb={i:0};'],
        [true, 'CS.lb=null;S.ws.clipPreview={id:"clip"};'],
        [false, 'S.ws.clipPreview=null;'],
      ] as const) {
        w.eval(state);
        expect(w.eval('VM.cafeHome().preview')).toBe(preview);
        home.innerHTML = w.eval("pdlView('cafe.home')");
        const composer = home.querySelector('[data-view="chat.composer"]'),
          recent = home.querySelector('[data-view="works.recent"]');
        expect(home.querySelectorAll('#chat-input')).toHaveLength(1);
        expect(Boolean(recent.compareDocumentPosition(composer) & w.Node.DOCUMENT_POSITION_FOLLOWING)).toBe(preview);
      }
      expect(buildModels).not.toHaveBeenCalled();
    } finally {
      w.eval('CS.lb=null;S.ws.clipPreview=null;');
      dom.window.close();
    }
  });
  it('uses the project path menus and retains a rejected clone URL in the existing async dialog', async () => {
    const { dom, w, action } = await boot();
    try {
      w.eval(
        "window.projectComposer=VM.chatComposer;VM.chatComposer=function(){return Object.assign({},window.projectComposer(),{preflight:{path:'/project with spaces',git:{available:true,off:false},index:{state:'missing',busy:false}}});};render(true)",
      );
      const gitMenu = declaredMenu(w, 'cafeProjectClone');
      expect(gitMenu.map((item: { act: string; data: unknown }) => [item.act, item.data])).toEqual([
        ['cafeProjectPrepare', { path: '/project with spaces', op: 'init' }],
        ['cafeProjectClone', { path: '/project with spaces' }],
      ]);
      w.eval('S.menu=null;render(true)');
      let reject = true;
      action.mockImplementation((name) => {
        if (name === 'cafeProjectClone' && reject) throw new Error('clone_refused');
        return true;
      });
      w.eval("A.cafeProjectClone({path:'/project with spaces'})");
      w.document.getElementById('dlg-in').value = 'https://git.test/repo.git';
      await w.eval('dialogSubmit(S.dialog)');
      expect(w.document.querySelector('.dialog').textContent).toContain('clone_refused');
      expect(w.document.getElementById('dlg-in').value).toBe('https://git.test/repo.git');
      reject = false;
      await w.eval('dialogSubmit(S.dialog)');
      expect(action).toHaveBeenLastCalledWith('cafeProjectClone', {
        path: '/project with spaces',
        gitCloneUrl: 'https://git.test/repo.git',
      });
      expect(w.eval('S.dialog')).toBeNull();
    } finally {
      dom.window.close();
    }
  });
  it('opens an exact HTML chat card in a visible work tab before its catalogue row is loaded', async () => {
    const reference = { contentRef: 'work:' + 'b'.repeat(64), ownerRevision: 1, currentOwnerRevision: 2 };
    const blockId = 'fixed-html-card';
    const artifact = {
      type: 'widget',
      name: 'Retained HTML',
      catId: 'codex',
      createdAt: 1,
      sourceMessageId: null,
      threadId: 'thread-1',
      work: reference,
      navigationId: 'retained-html',
      sourceFacts: { fileUrl: null },
    };
    const reviews = {
      ...contentRuntimeReviews(),
      openedWork: null,
      artifacts: { works: [], loading: false, error: false, complete: true },
      global: { works: [], artifacts: [], loading: false, error: false, complete: true },
      widgets: {},
    };
    const { dom, w, action } = await boot(
      undefined,
      (data) => {
        artifact.threadId = data.threadId;
        data.messages[1].content = '';
        data.messages[1].extra = {
          rich: {
            v: 1,
            blocks: [
              {
                id: blockId,
                kind: 'card',
                v: 1,
                title: artifact.name,
                meta: { kind: 'work_reference', reference, mediaType: 'text/html' },
              },
            ],
          },
        };
      },
      undefined,
      {},
      (port) => {
        port.action = async (name, args) => {
          if (name !== 'workOpen') return;
          action(name, args);
          const widgets = {
            [artifact.navigationId]: {
              work: artifact,
              state: { status: 'ready', block: { html: '<h1>Original fixed HTML</h1>' } },
            },
          };
          const held = port as FixtureApi & { data: Record<string, unknown> };
          const project = held.data.project as Record<string, unknown>;
          held.data = { ...held.data, project: { ...project, reviews: { ...reviews, widgets } } };
          return { kind: 'widget', id: artifact.navigationId, title: artifact.name };
        };
      },
      {},
      { reviews, sources: { records: { evidence: {}, generations: {}, works: { ['reply-1:' + blockId]: artifact } } } },
    );
    try {
      const button = w.document.querySelector('[data-act="workOpen"][data-rev="1"]') as HTMLButtonElement;
      expect(button).not.toBeNull();
      button.click();
      await w.__settled();
      await vi.waitFor(() => expect(w.document.querySelector('[data-view="page.work"]')).not.toBeNull());
      expect(w.document.querySelector('iframe')?.getAttribute('srcdoc')).toContain('Original fixed HTML');
      expect(action).toHaveBeenCalledWith(
        'workOpen',
        expect.objectContaining({
          i: JSON.stringify({ contentRef: reference.contentRef, threadId: artifact.threadId }),
          rev: '1',
        }),
      );
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('returns a work preview or widget tab to its conversation through the real draft action', async () => {
    const { dom, w, ui, action } = await boot();
    try {
      ui.lb = { mid: '', block: '', i: 0 };
      w.eval('go("works");projectWorks["work:3"]="widget-owner"');
      await w.eval('A.cafeWorkSrc({i:3})');
      expect(action).toHaveBeenCalledWith('cafeWorkSrc', { id: 'widget-owner' }, undefined);
      expect(w.eval('S.route')).toBe('chat');
      expect(ui.lb).toBeNull();
      action.mockClear();
      await w.eval('A.cafeWorkSrc({i:99})');
      expect(action).toHaveBeenCalledWith('cafeWorkSrc', {}, undefined);
    } finally {
      dom.window.close();
    }
  });
  it('projects r144 project status buttons and directory completions from held reads and picks the declared path', async () => {
    const directory = {
      current: '/project',
      parent: null,
      entries: [{ name: 'sub', path: '/project/sub', isDirectory: true }],
    };
    const picker = {
      browse: directory,
      directories: { '/project': directory },
      drives: [],
      completions: {
        prefix: '/pro',
        entries: [
          { name: 'sub', path: '/project/sub', isDirectory: true },
          { name: 'file', path: '/project/file', isDirectory: false },
        ],
      },
      setup: {
        '/project': {
          load: '',
          directory: { isEmptyDir: true, isGitRepo: false, gitAvailable: true },
          index: { status: 'missing', snoozed_until: null as string | null, error_message: null },
        },
        '/project/sub': { load: 'error' },
      },
    };
    const bench = { ...fixtureWorkbenchSource(), projectPicker: picker };
    const { dom, w, action, buildModels, errors } = await boot(
      undefined,
      (data) => {
        data.threadId = 'default';
        data.newProjectId = '/project';
      },
      undefined,
      {},
      undefined,
      {},
      { workbench: bench },
    );
    try {
      w.eval("CS.pop={kind:'projPick',page:'browse'};CS.ppRoot='/project';CS.f['pp-path']='/pro';render(true)");
      const read = () => w.eval('VM.chatPop()');
      expect(read().browse.completions).toEqual([{ name: 'sub', path: '/project/sub' }]);
      expect(w.eval('VM.chatComposer().preflight')).toMatchObject({
        path: '/project',
        git: { available: true, off: false },
        index: { state: 'missing', busy: false },
      });
      buildModels.mockClear();
      for (let i = 0; i < 30; i++) {
        read();
        w.eval('VM.chatComposer()');
      }
      expect(buildModels).not.toHaveBeenCalled();
      picker.setup['/project'].directory.isGitRepo = true;
      expect(w.eval('VM.chatComposer().preflight.git.off')).toBe(false);
      w.clowderChat.pushProject({ workbench: bench });
      expect(w.eval('VM.chatComposer().preflight.git')).toBeNull();
      const index = picker.setup['/project'].index;
      for (const [status, busy] of [
        ['missing', false],
        ['stale', false],
        ['failed', false],
        ['building', true],
      ] as const) {
        index.status = status;
        w.clowderChat.pushProject({ workbench: bench });
        expect(w.eval('VM.chatComposer().preflight.index')).toMatchObject({ state: status, busy });
      }
      index.snoozed_until = '2099-01-01T00:00:00Z';
      w.clowderChat.pushProject({ workbench: bench });
      expect(w.eval('VM.chatComposer().preflight')).toBeNull();
      index.snoozed_until = null;
      index.status = 'ready';
      w.clowderChat.pushProject({ workbench: bench });
      expect(w.eval('VM.chatComposer().preflight')).toBeNull();
      action.mockImplementation((name) => (name === 'projectBrowse' ? { directory } : {}));
      await w.eval("A.cafePathPick({path:'/project/sub'})");
      expect(w.eval("[CS.ppRoot,CS.ppPick,CS.f['pp-path']]")).toEqual(['/project/sub', '/project/sub', '/project/sub']);
      expect(w.eval("S.folds['tree:ppTree']")).toEqual({});
      w.document.getElementById('pp-path').value = '/next';
      w.document.getElementById('pp-path').dispatchEvent(new w.Event('input', { bubbles: true }));
      await vi.waitFor(() =>
        expect(action).toHaveBeenCalledWith('cafePathComplete', { prefix: '/next', cwd: '/project/sub' }, undefined),
      );
      await w.eval("A.cafeProjectPrepare({path:'/project/sub',op:'init'})");
      expect(action).toHaveBeenCalledWith('cafeProjectPrepare', { path: '/project/sub', op: 'init' }, undefined);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('reads current and background member status from held data and indexes live messages only when they change', async () => {
    const { dom, w, data, buildModels } = await boot(undefined, (data) => {
      data.messages[1].isStreaming = true;
      data.live = { 'pdl-test': { codex: 'streaming' }, background: { codex: 'pending' } };
    });
    try {
      buildModels.mockClear();
      expect(w.eval("WHO_DATA.live('codex','reply-1')")).toBe('streaming');
      expect(w.eval("WHO_DATA.live('codex','user-1')")).toBe('');
      expect(w.eval("WHO_DATA.threadLive('background','codex')")).toBe('pending');
      expect(buildModels).not.toHaveBeenCalled();
      w.eval('window.heldLiveIndex=chatMessageIndex;');
      data.live!.background = { codex: 'done' };
      const diff = w.clowderChat.pushChat(fixtureInput(data).chat);
      expect(diff).toEqual({
        collections: { live: { added: [], changed: ['background'], removed: [], orderChanged: false } },
        fields: [],
      });
      expect(w.eval('chatMessageIndex===window.heldLiveIndex')).toBe(true);
      buildModels.mockClear();
      expect(w.eval("WHO_DATA.threadLive('background','codex')")).toBe('');
      expect(buildModels).not.toHaveBeenCalled();
      data.messages[1].isStreaming = false;
      data.activeRuns = [{ responseMessageId: 'reply-1' } as never];
      w.clowderChat.pushChat(fixtureInput(data).chat);
      expect(w.eval("WHO_DATA.live('codex','reply-1')")).toBe('streaming');
      data.activeRuns = [];
      w.clowderChat.pushChat(fixtureInput(data).chat);
      expect(w.eval("WHO_DATA.live('codex','reply-1')")).toBe('');
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('registers r141 recovery menus and waits for the force-reset confirmation', async () => {
    const { dom, w, action } = await boot();
    try {
      w.eval(
        "window.execDetailBase=VM.execDetail;VM.execDetail=function(){return {id:'job-owner',threadId:'thread-owner',state:'failed',failed:true,stuck:true,trace:[]}};",
      );
      const recovery = w.document.createElement('div');
      w.document.body.append(recovery);
      recovery.innerHTML = w.eval("pdlView('ws.execDetail')");
      // The task detail stops only its own task: the whole-conversation force reset lives in the header's more menu.
      expect(recovery.querySelector('[data-menu]')).toBeNull();
      expect(recovery.querySelector('[data-act="opForceReset"]')).toBeNull();
      action.mockClear();
      w.eval("A.opForceReset({threadId:'thread-owner'})");
      expect(action).not.toHaveBeenCalled();
      action.mockResolvedValueOnce(false);
      await w.eval('dialogSubmit(S.dialog)');
      expect(action).toHaveBeenCalledWith('opForceReset', { threadId: 'thread-owner' }, undefined);
      expect(w.eval('S.dialog')).not.toBeNull();
      action.mockResolvedValueOnce(true);
      await w.eval('dialogSubmit(S.dialog)');
      expect(w.eval('S.dialog')).toBeNull();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('projects playback changes from held data without a host UI effect or model pull', async () => {
    const { dom, w, port, buildModels } = await boot();
    try {
      port.data.playback = { state: 'playing', messageId: 'reply-1' };
      w.clowderChat.update(port);
      await w.__settled();
      buildModels.mockClear();
      expect(w.eval('VM.chatStream().items[1].actsCtx.speaking')).toBe(true);
      expect(buildModels).not.toHaveBeenCalled();
      w.eval('window.ownerRenders=0;onRender(function(){window.ownerRenders++;});');
      // The host retains the playback reference until its state changes.
      w.clowderChat.update(port);
      expect(w.ownerRenders).toBe(0);
      expect(buildModels).not.toHaveBeenCalled();
      port.data.playback = { state: 'idle', messageId: null };
      w.clowderChat.update(port);
      buildModels.mockClear();
      expect(w.eval('VM.chatStream().items[1].actsCtx.speaking')).toBe(false);
      expect(buildModels).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('holds each project binding independently and skips an identical aggregate push', async () => {
    const { dom, w, port, buildModels } = await boot();
    try {
      port.data.project = {
        first: { revision: 1, items: [{ id: 'one', text: 'First' }] },
        second: { revision: 1, items: [{ id: 'two', text: 'Second' }] },
      };
      w.clowderChat.update(port);
      await w.__settled();
      w.eval(
        'window.drawn=0; var cl=ctLeaf; ctLeaf=function(k,g,d){var was=CT_PIECE[k],r=cl(k,g,d); if(CT_PIECE[k]!==was) window.drew=true; return r;}; var rr=render; render=function(k){window.drew=false; var r=rr(k); if(window.drew) window.drawn++; return r;}; window.heldSecond=chatDataSnapshot.project.second;',
      );
      buildModels.mockClear();
      port.data.project = { ...(port.data.project as object) };
      w.clowderChat.update(port);
      expect(w.eval('drawn')).toBe(0);
      expect(buildModels).not.toHaveBeenCalled();
      port.data.project = {
        first: { revision: 2, items: [{ id: 'one', text: 'Changed' }] },
        second: w.eval('window.heldSecond'),
      };
      w.clowderChat.update(port);
      expect(w.eval('projectDataDiff')).toEqual({ added: [], changed: ['first'], removed: [] });
      expect(w.eval('chatDataSnapshot.project.second===window.heldSecond')).toBe(true);
      await w.__settled();
      expect(w.eval('drawn')).toBe(0); // no view reads these owners: the changed one is held without a render pass
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('opens the r141 workspace locator from the existing media dialog', async () => {
    const reviews = contentRuntimeReviews();
    const work = reviews.openedWork.artifact;
    const source = {
      ...reviews,
      openedWork: {
        artifact: {
          ...work,
          sourceFacts: {
            ...work.sourceFacts,
            fileSource: { kind: 'workspace', worktreeId: 'wt', path: 'art/owner.png' },
          },
        },
      },
    };
    const { dom, w, action } = await boot(
      undefined,
      (_data, ui) => {
        ui.lb = { mid: '', block: '', i: 0 };
      },
      undefined,
      {},
      undefined,
      {},
      { reviews: source },
    );
    try {
      expect(w.eval('VM.mediaPreview().file')).toEqual({ worktreeId: 'wt', path: 'art/owner.png' });
      const button = w.document.querySelector('[data-pop="media"] [data-act="workOpenFile"]');
      expect(button).not.toBeNull();
      button.click();
      await vi.waitFor(() =>
        expect(action).toHaveBeenCalledWith('fileOpen', { w: 'wt', p: 'art/owner.png' }, undefined),
      );
      expect(w.eval('CS.lb')).toBeNull();
      expect(w.eval("rtTab('panel',rtCur('panel')).preview")).toBe(true);
      await w.eval("A.workOpenFile({path:'art/owner.png:3-9',worktreeId:'wt'})");
      expect(action).toHaveBeenLastCalledWith('fileOpen', { w: 'wt', p: 'art/owner.png' }, undefined);
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('opens a resolved Office work in the workspace preview on the first activation', async () => {
    const { dom, w, action } = await boot();
    try {
      w.eval('CS.lb=null');
      action.mockResolvedValueOnce({
        kind: 'workspace-office',
        worktreeId: 'w1',
        path: 'report.docx',
        allowOpen: () => true,
      });
      await w.eval("A.workOpen({id:'report'})");
      expect(action).toHaveBeenCalledWith('fileOpen', { w: 'w1', p: 'report.docx' }, undefined);
      expect(w.eval('CS.lb')).toBeNull();
      expect(w.eval("rtTab('panel',rtCur('panel')).preview")).toBe(true);
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('opens a resolved Office work only while the authorized request still owns the preview', async () => {
    const { dom, w, action } = await boot();
    try {
      const preview = { kind: 'workspace-office', worktreeId: 'w1', path: 'report.docx' };
      action.mockResolvedValueOnce({ ...preview, allowOpen: () => false });
      w.eval("CS.lb={kind:'denied'}");
      expect(await w.eval("A.workOpen({id:'report'})")).toBe(false);
      expect(w.eval('CS.lb.kind')).toBe('denied');
      expect(action).not.toHaveBeenCalledWith('fileOpen', expect.anything(), undefined);
      const allowOpen = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
      action.mockResolvedValueOnce({ ...preview, allowOpen });
      expect(await w.eval("A.workOpen({id:'report'})")).toBe(false);
      expect(allowOpen).toHaveBeenCalledTimes(2);
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('dispatches the copied discovered-service row and story annotation input with r141 coordinates', async () => {
    const preview = {
      gateway: { load: '', port: 4111 },
      health: { key: '', reachable: false },
      pending: null,
      hmr: 'connected',
      receipt: null,
      console: [],
      warn: '',
      pendingAuto: null,
      target: null,
      src: '',
      ready: false,
      capturing: false,
      threadId: 'pdl-test',
      discovered: {
        worktreeId: 'wt',
        load: '',
        services: [{ port: 3013, framework: 'Vite', reachable: true, worktreeId: 'wt', discoveredAt: 1 }],
      },
    };
    const replay = {
      thread: 'pdl-test',
      source: 'F900',
      storyId: 'feat:F900',
      load: '',
      typingMs: null,
      engine: {
        state: 'paused',
        currentIndex: 0,
        speed: 10,
        adaptivePacing: true,
        displayMode: 'cinematic',
        elapsedMs: 0,
        totalDurationMs: 0,
      },
      events: [{ eventNo: 0, type: 'message', role: 'user', content: 'Story event', timestamp: 1000 }],
      eventTimes: [7000],
      messages: [],
      chapters: [],
      features: [{ id: 'feature', featureId: 'F900', title: 'Owner feature' }],
      guideScript: [],
      guideHtml: '',
      guideLanguage: 'zh',
      guideTeam: {},
      annotations: {
        storyId: 'feat:F900',
        load: '',
        error: '',
        value: { storyId: 'feat:F900', version: 1, annotations: [] },
      },
    };
    const { dom, w, action } = await boot(
      undefined,
      undefined,
      undefined,
      { previewState: { tabs: [], active: '', consoleOpen: false, filter: 'all' } },
      undefined,
      {},
      { preview, replay },
    );
    try {
      w.eval("ENGINE_PARTS.openTab('panel','preview')");
      await w.__settled();
      w.document.querySelector('[data-act="pvDiscovered"][data-port="3013"]').click();
      await vi.waitFor(() =>
        expect(action).toHaveBeenCalledWith('pvDiscovered', expect.objectContaining({ port: 3013 }), undefined),
      );
      await w.eval("A.theater({ id:'pdl-test',storyId:'feat:F900'})");
      expect(action).toHaveBeenCalledWith('replayOpen', { id: 'pdl-test', storyId: 'feat:F900' }, undefined);
      const input = w.document.getElementById('story-annotation');
      expect(input).not.toBeNull();
      input.closest('[data-add-field]').querySelector('[data-act="fieldAddToggle"]').click();
      input.value = 'Owner narration';
      const submit = input.closest('.ifield').querySelector('[data-act="fieldGo"]');
      expect(submit).not.toBeNull();
      submit.click();
      await vi.waitFor(() =>
        expect(action).toHaveBeenCalledWith(
          'rpAnnotate',
          expect.objectContaining({ storyId: 'feat:F900', at: 7000, v: 'Owner narration' }),
          undefined,
        ),
      );
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('registers the cafe navigation family with original arguments and uses held execution identities', async () => {
    const { dom, w, data, port, action, errors } = await boot(undefined, (data) => {
      data.messages[1].extra = { stream: { turnInvocationId: 'exact-turn' } };
    });
    try {
      w.eval(
        'window.destinations=[]; go=function(to,opts){ window.destinations.push([to,opts]); }; window.opened=[]; ENGINE_PARTS.openTab=function(region,key){window.opened.push([region,key]);}; delete A.runOpen; A.runOpen=function(d){window.runArgs=d;};',
      );
      w.eval("A.memberOpen({p:'codex'}); A.pluginOpen({to:'plugin.owner'});");
      expect(w.destinations).toEqual([
        ['member-codex', { ask: true }],
        ['plugin.owner', { ask: true }],
      ]);
      await w.eval('A.cbAuthOpen()');
      expect(w.eval('S.ws.opsView')).toBe('obs');
      expect(w.eval('S.ws.obsV')).toBe('auth');
      expect(action).toHaveBeenCalledWith('opsBrowse', {}, undefined);
      w.eval('A.traceOpen({i:1})');
      expect(w.runArgs).toEqual({ k: 'exact-turn' });
      data.messages[1].extra = {};
      port.data = fixtureInput(data);
      w.clowderChat.update(port);
      w.eval('A.traceOpen({i:1})');
      expect(w.opened.at(-1)).toEqual(['panel', 'exec']);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('opens and filters real input history, inserts a selected entry, and returns within a composer popup', async () => {
    const { dom, w, action, ui, errors } = await boot(undefined, (data) => {
      data.historyEntries = ['Owner draft', 'Another input'];
    });
    try {
      w.eval('A.histOpen()');
      expect(w.document.body.textContent).toContain('Owner draft');
      const q = w.document.getElementById('hs-q');
      q.value = 'owner';
      q.dispatchEvent(new w.Event('input', { bubbles: true }));
      expect(w.eval('VM.chatModal().data.items')).toEqual([{ t: 'Owner draft' }]);
      await w.eval("A.histPick({v:'Owner draft'})");
      expect(ui.modal).toBeNull();
      expect(action).toHaveBeenCalledWith('compose', expect.objectContaining({ v: 'Owner draft' }));
      ui.pop = { kind: 'target', page: 'second', stack: ['main'] } as typeof ui.pop;
      w.eval('A.popBack()');
      expect(ui.pop?.page).toBe('main');
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('uses the find result list for next/previous and restores the original scroll position', async () => {
    const { dom, w, action, errors } = await boot(undefined, (data, ui) => {
      data.messages[1].content = '检查第二条';
      ui.find.q = '检查';
    });
    try {
      w.document.getElementById('stream').scrollTop = 160;
      await w.eval('A.findOpen({i:0})');
      expect(action).toHaveBeenLastCalledWith('jump', { mid: 'reply-1', thread: 'pdl-test' }, undefined);
      await w.eval('A.findStep({v:1})');
      expect(action).toHaveBeenLastCalledWith('jump', { mid: 'user-1', thread: 'pdl-test' }, undefined);
      await w.eval('A.findStep({v:-1})');
      expect(action).toHaveBeenLastCalledWith('jump', { mid: 'reply-1', thread: 'pdl-test' }, undefined);
      expect(w.eval('VM.chatPage().find.index')).toBe(1);
      w.eval('A.findBack()');
      expect(w.eval('CS.findNav')).toBeNull();
      expect(w.document.getElementById('stream').scrollTop).toBe(160);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('sidebar search finds threads in its popup and presets organize with the matches', async () => {
    const { dom, w, errors } = await boot(
      undefined,
      (data) => {
        data.threads[0].title = 'Needle conversation';
      },
      undefined,
      { sidebarOwner: { preferences: { groups: [] }, labels: [] } },
    );
    try {
      const listed = () =>
        w.eval('VM.navThreads().sections.flatMap(function (s) { return s.rows.map(function (r) { return r.id; }); })');
      const before = listed();
      w.eval('A.searchOpen()');
      expect(w.eval('CS.navFind && VM.cafeNavShell().findOpen')).toBe(true);
      w.eval("CS.navQ='needle'");
      expect(w.eval('VM.navFind().items.map(function (t) { return t.id; })')).toEqual(['pdl-test']);
      expect(w.eval('VM.navFind().matches')).toBe(1);
      expect(listed()).toEqual(before);
      await w.eval('A.cafeSearchOrg()');
      expect(w.eval('CS.modal.sel')).toEqual({ 'pdl-test': true });
      w.eval('A.searchOpen()');
      expect(w.eval('CS.navFind')).toBe(false);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  async function closeUxFixture(dom: { window: Window }) {
    const { window } = dom;
    // Close after the frame callbacks finish rather than from the middle of jsdom's frame dispatch.
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => setImmediate(resolve)));
    window.close();
  }

  it('keeps legacy default-chat navigation on the single home page', async () => {
    const { dom, w } = await boot(undefined, (data) => {
      data.threadId = 'default';
    });
    try {
      w.eval("go('chat-default')");
      expect(w.location.hash).toBe('#home');
      expect(w.eval('navDepth(ctPages())')).toBe(1);
      expect(w.document.querySelector('[data-act="back"]')).toBeNull();
    } finally {
      await closeUxFixture(dom);
    }
  });

  function subscribeFixtureThreadAddress(w: Window, publish: (threadId: string) => void) {
    vi.stubGlobal('window', w);
    const dispose = subscribeBrowserThreadRoute(() => publish(getThreadIdFromPathname(w.location.pathname)));
    return () => {
      dispose();
      vi.unstubAllGlobals();
    };
  }

  it('replaces a kept conversation with a default-bound Home even when the browser path is already root', async () => {
    const { dom, w, data, port, push } = await boot();
    let hostThreadId = port.threadId;
    const release = subscribeFixtureThreadAddress(w, (id) => {
      hostThreadId = id;
    });
    try {
      expect(w.location.pathname).toBe('/');
      expect(port.threadId).toBe('pdl-test');
      expect(w.location.hash).toBe('#chat-pdl-test');
      const document: Document = w.document;
      document.querySelector<HTMLButtonElement>('[data-entry="home"]')!.click();
      expect(hostThreadId).toBe('default');
      expect(w.eval('S.route')).toBe('chat');
      data.threadId = port.threadId = hostThreadId;
      push();
      const home = document.querySelector('[data-view="cafe.home"]');
      expect(w.location.hash).toBe('#home');
      expect(home).not.toBeNull();
      expect(Boolean(home?.querySelector('[data-act="back"]'))).toBe(false);
      expect(w.eval('navDepth(ctPages())')).toBe(1);
    } finally {
      release();
      await closeUxFixture(dom);
    }
  });

  it('publishes the native thread-route event and preserves global pages until the user selects a conversation', async () => {
    const { dom, w, data, port, push } = await boot(
      undefined,
      undefined,
      undefined,
      {},
      (fixture, window) => {
        const action = fixture.action;
        fixture.action = (name, args, element) => {
          if (name === 'thread') {
            pushThreadRouteWithHistory(args.id, {
              history: window.history,
              location: window.location,
              dispatchEvent: (event) => window.dispatchEvent(new window.Event(event.type)),
            });
          }
          return action(name, args, element);
        };
      },
      {},
      ownerData(),
      'thread/pdl-test',
    );
    const routeEvent = vi.fn();
    w.addEventListener(CHAT_THREAD_ROUTE_EVENT, routeEvent);
    const release = subscribeFixtureThreadAddress(w, (id) => {
      if (id !== port.threadId) {
        data.threadId = port.threadId = id;
        push();
      }
    });
    const document: Document = w.document;
    const selectOriginalThread = async () => {
      document.querySelector<HTMLElement>('#cafe-nav-scroll [data-act="thread"][data-id="pdl-test"]')!.click();
      await vi.waitFor(() => {
        expect(port.threadId).toBe('pdl-test');
        expect(w.location.pathname + w.location.hash).toBe('/thread/pdl-test#chat-pdl-test');
        expect(w.eval('S.route')).toBe('chat');
      });
    };
    try {
      const currentPage = () => {
        const layerId = w.eval('navTop(ctPages()).id');
        return document.querySelector('[data-layer="' + layerId + '"]');
      };
      for (const [open, target] of [
        ["go('works', { address: true })", 'works'],
        ["go('memory', { address: true })", 'memory'],
        ["spaceOpen('settings')", 'members'],
      ]) {
        routeEvent.mockClear();
        expect(w.location.pathname).toBe('/thread/pdl-test');
        w.eval(open);
        const page = currentPage();
        expect(page).not.toBeNull();
        expect(routeEvent).toHaveBeenCalledTimes(1);
        expect(routeEvent.mock.calls[0][0]).toBeInstanceOf(w.Event);
        await vi.waitFor(() => expect(port.threadId).toBe('default'));
        await new Promise<void>((resolve) => w.requestAnimationFrame(() => resolve()));
        expect(w.location.pathname + w.location.hash).toBe('/#' + target);
        expect(w.eval('S.route')).toBe(target);
        expect(currentPage()).toBe(page);

        if (target === 'memory') {
          await selectOriginalThread();
          continue;
        }

        if (target === 'works') document.querySelector<HTMLElement>('[data-entry="home"]')!.click();
        else await w.eval('A.newConversation()');
        await vi.waitFor(() => {
          expect(port.threadId).toBe('default');
          expect(document.querySelector('[data-view="cafe.home"]')).not.toBeNull();
          expect(w.location.pathname + w.location.hash).toBe('/#home');
        });
        expect(routeEvent).toHaveBeenCalledTimes(1);
        if (target === 'works') await selectOriginalThread();
      }
    } finally {
      w.removeEventListener(CHAT_THREAD_ROUTE_EVENT, routeEvent);
      release();
      await closeUxFixture(dom);
    }
  });

  it('opens sidebar search without expanding the sidebar and queries matches only after typing', async () => {
    const { dom, w, action, port } = await boot(undefined, undefined, undefined, {}, (fixture) => {
      const get = fixture.get;
      fixture.get = vi.fn(async (path, params) =>
        path === '/api/threads' && params?.q === 'archived'
          ? {
              threads: [
                { id: 'thread_owned_archived', title: 'Archived thread', projectPath: 'C:/work', lastActiveAt: 1 },
              ],
            }
          : get(path, params),
      );
    });
    try {
      w.clowderChat.pushSidebar({ ...w.eval('sidebarData()'), hasOlderThreads: true, olderThreadCount: 176 });
      action.mockClear();
      w.eval('A.searchOpen()');
      expect(action).not.toHaveBeenCalledWith('sidebarLoadEarlier', expect.anything(), undefined);
      expect(port.get).not.toHaveBeenCalledWith('/api/threads', expect.objectContaining({ q: expect.anything() }));
      const input = w.document.querySelector('#nav-q') as HTMLInputElement;
      input.value = 'archived';
      input.dispatchEvent(new w.Event('input', { bubbles: true }));
      await vi.waitFor(() => expect(w.eval('VM.navFind().items.map((t) => t.title)')).toEqual(['Archived thread']));
      expect(w.eval('sidebarData().hasOlderThreads')).toBe(true);
      const result = w.document.querySelector('[data-pop="navFind"] [data-act="thread"]');
      expect(result?.textContent).toContain('Archived thread');
      expect(result?.textContent).not.toContain('thread_owned_archived');
    } finally {
      await closeUxFixture(dom);
    }
  });

  it('preserves whole-feature and backlog matches on the folded history search', async () => {
    const older = { id: 'title-match', title: 'Repair F 00123', projectPath: '/work', lastActiveAt: 5 };
    const unrelated = { ...older, id: 'longer-number', title: 'Next F1234' };
    const linked = { ...older, id: 'board-match', title: 'Delivery', backlogItemId: 'card-123', lastActiveAt: 4 };
    const { dom, w, action, port } = await boot(
      undefined,
      undefined,
      undefined,
      { sidebarOwner: { preferences: { groups: [] }, labels: [] } },
      (fixture) => {
        const get = fixture.get;
        fixture.get = vi.fn(async (path, params) => {
          if (path !== '/api/threads') return get(path, params);
          if (params?.backlogItemIds === 'card-123') return { threads: [linked] };
          return { threads: params?.q === '123' ? [older, unrelated] : [unrelated] };
        });
      },
      {},
      { board: { items: [{ id: 'card-123', title: 'Original planning item', tags: ['F00123'] }] } },
    );
    try {
      const snapshot = w.eval('sidebarData()');
      const recent = snapshot.threads[0];
      w.clowderChat.pushSidebar({
        ...snapshot,
        threads: Array.from({ length: 32 }, (_, i) => ({ ...recent, id: 'recent-' + i })),
        hasOlderThreads: true,
        olderThreadCount: 176,
      });
      action.mockClear();
      w.eval('A.searchOpen()');
      const input = w.document.querySelector('#nav-q') as HTMLInputElement;
      input.value = 'F123';
      input.dispatchEvent(new w.Event('input', { bubbles: true }));
      await vi.waitFor(() =>
        expect(w.eval('VM.navFind().items.map((t) => t.id)')).toEqual(['title-match', 'board-match']),
      );
      expect(port.get).toHaveBeenCalledWith('/api/threads', { view: 'sidebar', q: '123' }, expect.anything());
      expect(port.get).toHaveBeenCalledWith(
        '/api/threads',
        { view: 'sidebar', backlogItemIds: 'card-123' },
        expect.anything(),
      );
      await w.eval('A.cafeSearchOrg()');
      expect(w.eval('CS.modal.sel')).toEqual({ 'title-match': true, 'board-match': true });
      expect(action).not.toHaveBeenCalledWith('sidebarLoadEarlier', expect.anything(), undefined);
      expect(w.eval('sidebarData().threads.length')).toBe(32);
    } finally {
      await closeUxFixture(dom);
    }
  });

  it('closes the inbox when moving to another main page', async () => {
    const { dom, w } = await boot();
    try {
      w.eval('A.inboxToggle()');
      expect(w.eval('S.inboxOpen')).toBe(true);
      w.eval("go('works', { address: true })");
      expect(w.eval('S.inboxOpen')).toBe(false);
    } finally {
      await closeUxFixture(dom);
    }
  });

  it('evicts old conversation DOM within a two-layer hidden budget', async () => {
    const { dom, w } = await boot(undefined, undefined, undefined, {}, undefined, {}, ownerData(), 'thread/pdl-test');
    try {
      const doc: Document = w.document;
      w.eval(`PAGES.chat = function () {
        return '<div data-budget-thread="' + h(S.param) + '">' + '<p>history</p>'.repeat(60) + '</div>';
      }; go('chat-layer-0', { address: true });`);
      const oldest = doc.querySelector('[data-budget-thread="layer-0"]');
      expect(oldest).not.toBeNull();

      for (let i = 1; i <= 6; i++) {
        w.eval(`go('chat-layer-${i}', { address: true })`);
        expect(doc.querySelectorAll('.layer-covered').length).toBeLessThanOrEqual(2);
      }
      expect(oldest?.isConnected).toBe(false);
      expect(doc.querySelector('[data-budget-thread="layer-0"]')).toBeNull();
      expect(doc.querySelectorAll('[data-budget-thread]')).toHaveLength(3);
    } finally {
      await closeUxFixture(dom);
    }
  }, 30_000);

  it('releases inactive workbench DOM and rebuilds it with its scroll position', async () => {
    const { dom, w } = await boot(undefined, undefined, undefined, {}, undefined, {}, ownerData(), 'thread/pdl-test');
    try {
      const doc: Document = w.document;
      const body = () => doc.querySelector<HTMLElement>('[data-lc="panel/tasks"][data-layer]');
      w.eval("ENGINE_PARTS.openTab('panel','tasks')");
      const first = body();
      expect(first).not.toBeNull();
      first!.scrollTop = 73;

      for (const key of ['board', 'files', 'git', 'preview']) {
        w.eval(`rtEnsure('panel', '${key}'); A.tab({ op: 'show', r: 'panel', k: '${key}' })`);
        expect(body()).toBeNull();
      }
      expect(first?.isConnected).toBe(false);
      expect(w.eval("!!LAYER_DOM[navTop(navTabKey('panel','tasks')).id]")).toBe(false);

      w.eval("A.tab({ op: 'show', r: 'panel', k: 'tasks' })");
      const rebuilt = body();
      expect(rebuilt).not.toBe(first);
      expect(rebuilt?.scrollTop).toBe(73);

      const id = rebuilt!.dataset.layer;
      rebuilt!.scrollTop = 81;
      w.eval("A.tab({ op: 'close', r: 'panel', k: 'tasks' })");
      expect(rebuilt?.isConnected).toBe(false);
      expect(w.eval(`!!LAYER_DOM[${JSON.stringify(id)}]`)).toBe(false);

      w.eval("ENGINE_PARTS.openTab('panel','tasks')");
      expect(body()).not.toBe(rebuilt);
      expect(body()?.scrollTop).toBe(81);
    } finally {
      await closeUxFixture(dom);
    }
  }, 30_000);

  const preferencesPath = '/api/config/console-themes';
  const themePackPath = '/api/console-themes/packages/test-overlay';
  const configurePanelTheme = (port: FixtureApi) => {
    const get = port.get;
    port.get = async (pathname, params) => {
      if (pathname === preferencesPath) return { themes: { active: 'pkg:test-overlay', customs: [] } };
      if (pathname === themePackPath)
        return { ...((await get(pathname, params)) as object), pdl: { layout: { shellHeader: 'panels.topbar' } } };
      return get(pathname, params);
    };
  };

  const configureIntegratedPanelTheme = (port: FixtureApi) => {
    const get = port.get;
    port.get = async (pathname, params) => {
      if (pathname === preferencesPath) return { themes: { active: 'pkg:test-overlay', customs: [] } };
      if (pathname === themePackPath)
        return { ...((await get(pathname, params)) as object), pdl: { layout: { panelToggles: 'integrated' } } };
      return get(pathname, params);
    };
  };

  it('keeps integrated panel toggles on the chat header row and only fullscreen moves the workspace switch', async () => {
    const { dom, w } = await boot(
      undefined,
      undefined,
      undefined,
      {},
      configureIntegratedPanelTheme,
      {},
      ownerData(),
      'thread/pdl-test',
    );
    try {
      const document: Document = w.document;
      const visible = (selector: string) =>
        Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(
          (element) => !element.closest('.layer-covered, [inert]'),
        );
      const chatHead = () => document.querySelector<HTMLElement>('.chat-head[data-cells="chat.header.bar"]');
      const homeHead = () => document.querySelector<HTMLElement>('[data-view="cafe.home"] .chat-head');
      const toggle = (head: HTMLElement, kind: 'nav' | 'workbench') =>
        head.querySelector<HTMLButtonElement>(`[data-panel-toggle="${kind}"]`);
      const workbenchToggle = () => {
        const head = chatHead();
        expect(head).not.toBeNull();
        return toggle(head!, 'workbench');
      };
      // The works page repaints continuously in this environment, so the engine's global
      // settle signal never observes a quiet frame; a bounded frame wait is enough for its DOM.
      const nextFrame = () =>
        new Promise<void>((resolve) => w.requestAnimationFrame(() => w.requestAnimationFrame(() => resolve())));

      expect(document.querySelector('.app')?.classList.contains('app-integrated')).toBe(true);
      expect(document.querySelector('.app > .app-topbar')).toBeNull();
      expect(document.querySelector('.main-col > .panel-toggle-head')).toBeNull();

      const head = chatHead();
      expect(head).not.toBeNull();
      // Expanded sidebar: the nav switch stays in .nav-head; the chat row already owns the workspace switch.
      expect(toggle(head!, 'nav')).toBeNull();
      expect(document.querySelector('.nav-head > [data-panel-toggle="nav"]')).not.toBeNull();
      expect(document.querySelectorAll('.chat-head [data-nav-collapsed-search]')).toHaveLength(0);

      const workbench = toggle(head!, 'workbench');
      expect(workbench).not.toBeNull();
      expect(visible('[data-panel-toggle="workbench"]')).toHaveLength(1);
      // The workspace switch is the rightmost action on the chat header row.
      expect(Array.from(head!.querySelectorAll<HTMLButtonElement>('button')).at(-1)).toBe(workbench);
      expect(workbench!.getAttribute('aria-pressed')).toBe('false');

      // Collapsed sidebar: the nav switch and the same search entry share the chat row, once each.
      document.querySelector<HTMLButtonElement>('.nav-head > [data-panel-toggle="nav"]')!.click();
      await w.__settled();
      const collapsedNav = chatHead()!.querySelector<HTMLButtonElement>('[data-panel-toggle="nav"]');
      const collapsedSearch = chatHead()!.querySelector<HTMLButtonElement>('[data-nav-collapsed-search="1"]');
      expect(collapsedNav).not.toBeNull();
      expect(collapsedSearch).not.toBeNull();
      expect(chatHead()!.contains(collapsedNav!)).toBe(true);
      expect(chatHead()!.contains(collapsedSearch!)).toBe(true);
      expect(collapsedNav!.compareDocumentPosition(collapsedSearch!) & w.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(collapsedNav!.getAttribute('aria-pressed')).toBe('false');
      expect(collapsedSearch!.getAttribute('aria-keyshortcuts')).toBe('Control+K Meta+K');
      expect(document.querySelectorAll('[data-panel-toggle="nav"]')).toHaveLength(1);
      expect(document.querySelectorAll('[data-nav-collapsed-search]')).toHaveLength(1);
      expect(document.querySelector('.nav-head > [data-panel-toggle="nav"]')).toBeNull();

      // Split open: the switch stays on the chat row and the workbench head does not get a second one.
      workbenchToggle()!.click();
      await w.__settled();
      expect(document.querySelector('.split.has-panel')).not.toBeNull();
      expect(document.querySelector('.panel.ws')).not.toBeNull();
      expect(chatHead()!.querySelector('[data-panel-toggle="workbench"]')).not.toBeNull();
      expect(document.querySelector('.panel-head.ws-head [data-panel-toggle="workbench"]')).toBeNull();
      expect(visible('[data-panel-toggle="workbench"]')).toHaveLength(1);
      expect(workbenchToggle()!.getAttribute('aria-pressed')).toBe('true');

      // Fullscreen through the declared toggle: only now does the workbench head carry the switch.
      document
        .querySelector<HTMLButtonElement>('.panel-head.ws-head [data-act="toggle"][data-path="s.panelWide"]')!
        .click();
      await w.__settled();
      expect(w.eval('S.panelWide')).toBe(true);
      expect(document.querySelector('.panel-head.ws-head [data-panel-toggle="workbench"]')).not.toBeNull();
      expect(visible('.chat-head [data-panel-toggle="workbench"]')).toHaveLength(0);
      expect(visible('[data-panel-toggle="workbench"]')).toHaveLength(1);

      // Leaving fullscreen restores it to the chat row, still pressed, without a duplicate.
      document
        .querySelector<HTMLButtonElement>('.panel-head.ws-head [data-act="toggle"][data-path="s.panelWide"]')!
        .click();
      await w.__settled();
      expect(w.eval('S.panelWide')).toBe(false);
      expect(document.querySelector('.panel-head.ws-head [data-panel-toggle="workbench"]')).toBeNull();
      expect(workbenchToggle()!.getAttribute('aria-pressed')).toBe('true');
      expect(visible('[data-panel-toggle="workbench"]')).toHaveLength(1);

      // Expanding again returns the nav switch to .nav-head and drops the collapsed search entry.
      chatHead()!.querySelector<HTMLButtonElement>('[data-panel-toggle="nav"]')!.click();
      await w.__settled();
      expect(document.querySelector('.nav-head > [data-panel-toggle="nav"]')?.getAttribute('aria-pressed')).toBe(
        'true',
      );
      expect(chatHead()!.querySelector('[data-panel-toggle="nav"]')).toBeNull();
      expect(document.querySelectorAll('[data-nav-collapsed-search]')).toHaveLength(0);
      expect(visible('[data-panel-toggle="nav"]')).toHaveLength(1);

      // Collapse again and close the split before checking the other header rows.
      document.querySelector<HTMLButtonElement>('.nav-head > [data-panel-toggle="nav"]')!.click();
      await w.__settled();
      workbenchToggle()!.click();
      await w.__settled();
      expect(workbenchToggle()!.getAttribute('aria-pressed')).toBe('false');

      // The home page keeps the same controls on its own head row.
      w.eval("go('home')");
      await w.__settled();
      const home = homeHead();
      expect(home).not.toBeNull();
      expect(toggle(home!, 'nav')).not.toBeNull();
      expect(home!.querySelector('[data-nav-collapsed-search="1"]')).not.toBeNull();
      const homeWorkbench = toggle(home!, 'workbench');
      expect(homeWorkbench).not.toBeNull();
      expect(Array.from(home!.querySelectorAll<HTMLButtonElement>('button')).at(-1)).toBe(homeWorkbench);
      expect(visible('[data-panel-toggle="workbench"]')).toHaveLength(1);

      // A headerless long page still gets the single shared fallback row.
      w.eval("go('works')");
      await nextFrame();
      const fallback = document.querySelector<HTMLElement>('.main-col > .panel-toggle-head');
      expect(fallback).not.toBeNull();
      expect(fallback!.querySelectorAll('[data-panel-toggle="nav"]')).toHaveLength(1);
      expect(fallback!.querySelectorAll('[data-nav-collapsed-search="1"]')).toHaveLength(1);
      expect(fallback!.querySelectorAll('[data-panel-toggle="workbench"]')).toHaveLength(1);
      expect(visible('.chat-head')).toHaveLength(0);

      // Opening the split on the long page keeps the single workspace switch on its fallback row.
      fallback!.querySelector<HTMLButtonElement>('[data-panel-toggle="workbench"]')!.click();
      await nextFrame();
      expect(document.querySelector('.split.has-panel')).not.toBeNull();
      expect(document.querySelector('.panel.ws')).not.toBeNull();
      expect(document.querySelector('.panel-head.ws-head [data-panel-toggle="workbench"]')).toBeNull();
      expect(document.querySelector('.main-col > .panel-toggle-head [data-panel-toggle="workbench"]')).not.toBeNull();
      expect(visible('[data-panel-toggle="workbench"]')).toHaveLength(1);
      expect(
        document
          .querySelector('.main-col > .panel-toggle-head [data-panel-toggle="workbench"]')
          ?.getAttribute('aria-pressed'),
      ).toBe('true');
    } finally {
      await closeUxFixture(dom);
    }
  });

  it('keeps the opt-in panel switches symmetric and publishes a global address', async () => {
    const { dom, w } = await boot(
      undefined,
      undefined,
      undefined,
      {},
      configurePanelTheme,
      {},
      ownerData(),
      'thread/pdl-test',
    );
    try {
      const document: Document = w.document;
      const container = () => document.querySelector('.app > .app-topbar')!;
      const left = () => container().querySelector<HTMLButtonElement>('[data-act="topbarToggleNav"]')!;
      const right = () => container().querySelector<HTMLButtonElement>('[data-act="topbarToggleWorkbench"]')!;
      expect(left().getAttribute('aria-pressed')).toBe('true');
      expect(right().getAttribute('aria-pressed')).toBe('false');
      expect(document.querySelectorAll('[data-act="topbarToggleNav"]')).toHaveLength(1);
      expect(document.querySelectorAll('[data-act="topbarToggleWorkbench"]')).toHaveLength(1);
      left().click();
      right().click();
      await w.__settled();
      expect(left().getAttribute('aria-pressed')).toBe('false');
      expect(right().getAttribute('aria-pressed')).toBe('true');
      w.eval('window.innerWidth = 840');
      left().click();
      await w.__settled();
      expect(left().getAttribute('aria-pressed')).toBe('true');
      expect(document.querySelector('.app')?.classList.contains('nav-open')).toBe(true);
      expect(w.eval("ENGINE_PARTS.mainPage('members')")).toBe(true);
      w.eval("go('works', { address: true })");
      expect(w.location.pathname + w.location.hash).toBe('/#works');
      w.eval("go('memory', { address: true })");
      expect(w.location.pathname + w.location.hash).toBe('/#memory');
      w.eval("spaceOpen('settings')");
      expect(w.location.pathname + w.location.hash).toBe('/#members');
      expect(w.eval("ENGINE_PARTS.mainPage('work')")).toBe(false);
    } finally {
      await closeUxFixture(dom);
    }
  });

  it('does not enable the shell header in a theme without the opt-in', async () => {
    const { dom, w, errors } = await boot(
      undefined,
      (data) => {
        data.threadId = 'default';
      },
      undefined,
      {},
      (port) => {
        const get = port.get;
        port.get = async (pathname, params) =>
          pathname === preferencesPath
            ? { themes: { active: 'pkg:test-overlay', customs: [] } }
            : get(pathname, params);
      },
    );
    try {
      w.eval("go('home')");
      expect(w.eval('PACK_LOADED')).toBe('test-overlay');
      expect(w.document.querySelectorAll('.app > .app-topbar')).toHaveLength(0);
      expect(w.document.querySelector('[data-view="cafe.home"] .nav-toggle')).not.toBeNull();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await closeUxFixture(dom);
    }
  });

  it('restores the default panel controls after uninstalling the opt-in theme', async () => {
    let active = 'pkg:test-overlay';
    let installed = true;
    const readTheme = vi.fn();
    const open = () =>
      boot(
        undefined,
        undefined,
        undefined,
        {},
        (port) => {
          configurePanelTheme(port);
          const { get, post } = port;
          port.get = async (pathname, params) => {
            if (pathname === preferencesPath) return { themes: { active, customs: [] } };
            if (pathname === themePackPath) readTheme();
            if (pathname === '/api/console-themes/packages' && !installed)
              return { packages: (await builtinThemes.list()).filter((pack) => pack.id !== 'test-overlay') };
            return get(pathname, params);
          };
          port.post = async (pathname, params, body) => {
            if (pathname === themePackPath && params.method === 'DELETE') installed = false;
            else if (pathname === preferencesPath) active = (body as { themes: { active: string } }).themes.active;
            else return post(pathname, params, body);
          };
        },
        {},
        ownerData(),
        'thread/pdl-test',
      );

    const optedIn = await open();
    const reload = vi.fn();
    optedIn.dom.virtualConsole.removeAllListeners('jsdomError');
    optedIn.dom.virtualConsole.on('jsdomError', reload);
    try {
      expect(optedIn.w.document.querySelectorAll('.app > .app-topbar')).toHaveLength(1);
      expect(optedIn.w.eval('PACK_LOADED')).toBe('test-overlay');
      await optedIn.w.eval("ENT.themePack.remove(PACK_LIST.find((pack) => pack.id === 'test-overlay'))");
      await optedIn.w.eval('THEMES_WRITE');
      expect(installed).toBe(false);
      expect(active).toBe('sys:1');
      expect(reload).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: 'Not implemented: navigation to another Document' }),
      );
      expect(optedIn.errors).not.toHaveBeenCalled();
    } finally {
      await closeUxFixture(optedIn.dom);
    }

    // Uninstall reloads the real console with the saved default selection. JSDOM emulates that with a fresh document.
    const { dom, w, errors } = await open();
    try {
      expect(w.eval('PDL_THEME.id')).toBe('default');
      expect(w.eval('PACK_LOADED')).toBeNull();
      expect(readTheme).toHaveBeenCalledTimes(1);
      expect(w.document.querySelectorAll('.app > .app-topbar')).toHaveLength(0);
      expect(w.document.querySelector('.main-col .nav-toggle[data-path="s.navOpen"]')).not.toBeNull();
      expect(w.document.querySelector('.rt-handle[data-act="wsReopen"]')).not.toBeNull();
      expect(w.eval("rtCfg('panel').stripe.pinned")).toBe(true);
      w.eval("pathSet('cs.navHidden', true); render(true)");
      expect(w.document.querySelector('.main-col .cafe-expand[data-path="cs.navHidden"]')).not.toBeNull();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await closeUxFixture(dom);
    }
  });

  it('shows authorized project suggestions as registered-root actions and keeps link management scoped', async () => {
    const bench = fixtureWorkbenchSource();
    const { dom, w, action } = await boot(
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      {},
      {
        workbench: {
          ...bench,
          workspace: {
            ...bench.workspace,
            worktreeId: 'worktree',
            worktrees: [
              { id: 'worktree', root: 'C:/projects/current-project', sourceKind: 'worktree' },
              { id: 'connected', root: 'C:/connected', sourceKind: 'linked', removable: true },
            ],
            projectRoots: [
              { id: 'worktree', root: 'C:/projects/current-project', sourceKind: 'worktree' },
              { id: 'suggestion', root: 'C:/projects/other', sourceKind: 'project' },
              { id: 'connected', root: 'C:/connected', sourceKind: 'linked', removable: true },
            ],
          },
        },
      },
    );
    try {
      const model = () => w.eval('VM.files()');
      expect(model().removableRoots.map((root: { id: string }) => root.id)).toEqual(['connected']);
      expect(model().rootLabel).toBe('current-project');
      w.eval("A.wsTool({k:'files'})");
      const trigger = w.document.querySelector('#workspace-roots button.target[data-menu]');
      expect(trigger?.textContent).toBe(w.eval("tc('wsFiles.folderRoot', 'current-project')"));
      expect(trigger?.getAttribute('data-tip')).toBe('C:/projects/current-project');
      trigger.click();
      const choose = w.document.querySelector('[data-act="wsRootChoose"][data-id="suggestion"]');
      expect(Boolean(choose)).toBe(true);
      expect(Boolean(w.document.querySelector('[data-act="wsRootBrowse"]'))).toBe(true);
      choose.click();
      await vi.waitFor(() =>
        expect(action).toHaveBeenCalledWith(
          'workspaceRootSelect',
          { id: 'suggestion', root: 'C:/projects/other' },
          undefined,
        ),
      );
      await w.eval("A.wsRootRemove({id:'connected'})");
      expect(action).toHaveBeenCalledWith('workspaceRootRemove', { id: 'connected' }, undefined);
    } finally {
      await closeUxFixture(dom);
    }
  });

  it('requires current native card permissions before submitting selected inbox decisions', async () => {
    const { dom, w, action, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
      const original = port.get;
      port.get = async (path, params) =>
        path === '/api/concierge/work/decisions'
          ? {
              status: 'available',
              identity: { ownerUserId: 'owner' },
              attentionCount: 2,
              page: { hasMore: false },
              items:
                params?.mentionPeriod === 'handled'
                  ? []
                  : ['one', 'two'].map((id) => ({
                      decisionRef: id,
                      summary: id,
                      originalApprovalCard: { cardRef: { threadId: 'source', messageId: id } },
                    })),
            }
          : original(path, params);
    });
    try {
      action.mockClear();
      w.eval('CS.ib.apPick={one:true,two:true};');
      await w.eval("A.cafeIbBatch({res:'accept'})");
      expect(action).not.toHaveBeenCalled();
      w.eval(`const originalInboxRead = chatRead;
        chatRead = function (name, ...args) {
          return name === 'chatStream'
            ? {items:[{mid:'one',card:{canApprove:true}},{mid:'two',card:{canApproveSchedule:true}}]}
            : originalInboxRead(name, ...args);
        };
        CS.ib.view='approvals';
        A.inboxToggle({},document.getElementById('app'));`);
      await w.__settled();
      expect(w.document.querySelectorAll('[data-act="pick"][data-path="cs.ib.apPick"]')).toHaveLength(2);
      await w.eval("A.cafeIbBatch({res:'accept'})");
      expect(action.mock.calls).toEqual([
        ['cardDecide', { mid: 'one', v: 'ok' }],
        ['cardDecide', { mid: 'two', v: 'ok' }],
      ]);
      expect(w.eval('CS.ib.apPick')).toEqual({});
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('registers memory save handlers and waits for the real person forget confirmation', async () => {
    const { dom, w, action, errors } = await boot();
    try {
      for (const name of ['memoryRecordSave', 'personClaimSave', 'personEventSave', 'profileSave']) {
        w.testMemoryName = name;
        await w.eval("A[window.testMemoryName]({id:'owner',expectedRevision:'r0',payload:{statement:'Kept'}})");
        expect(action).toHaveBeenLastCalledWith(name, {
          id: 'owner',
          expectedRevision: 'r0',
          payload: { statement: 'Kept' },
        });
      }
      action.mockRejectedValueOnce(new Error('Revision changed'));
      w.eval(
        "dialog({title:'Owner write',ok:'Save',on:function(){return A.profileSave({id:'owner',kind:'profile',expectedRevision:'r0',content:'Edited'});}})",
      );
      await w.eval('dialogSubmit()');
      expect(w.eval('S.dialog.error')).toBe('Revision changed');
      await w.eval('dialogSubmit()');
      expect(w.eval('S.dialog')).toBeNull();
      action.mockClear();
      w.eval("A.personForget({personId:'person',expectedPersonRevision:'person-r0'})");
      expect(action).not.toHaveBeenCalled();
      await w.eval('dialogSubmit()');
      expect(action).not.toHaveBeenCalled();
      w.document.getElementById('dlg-ck').checked = true;
      await w.eval('dialogSubmit()');
      expect(action).toHaveBeenCalledWith('personForget', {
        personId: 'person',
        expectedPersonRevision: 'person-r0',
        confirmed: true,
      });
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it.each(['sys:1', 'pkg:dsh-system'])('opens pending decisions from %s after history', async (active) => {
    const { dom, w, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
      const get = port.get;
      port.get = async (path, params) => {
        if (path === '/api/config/console-themes') return { themes: { active, customs: [] } };
        if (path !== '/api/concierge/work/decisions') return get(path, params);
        const cardRef = { threadId: 'pdl-test', messageId: 'pending-mid', blockId: 'card' };
        const item = { decisionRef: 'pending', summary: 'Pending decision', originalApprovalCard: { cardRef } };
        return {
          status: 'available',
          identity: { ownerUserId: 'owner' },
          page: { hasMore: false },
          items: params?.mentionPeriod === 'handled' ? [] : [item],
        };
      };
    });
    try {
      const selector = active === 'sys:1' ? '.yn-pending-bar' : '.dsh-pending-steps:not([hidden])';
      await vi.waitFor(() => expect(w.eval("inboxPendingCount('pdl-test')")).toBe(1));
      await vi.waitFor(() => expect(w.document.querySelector(selector)).not.toBeNull());
      for (const view of ['handled', 'ignored', 'approvals']) {
        w.eval(`CS.ib.view='${view}'; CS.ib.apTab='history'; S.inboxOpen=false; render(true)`);
        await w.__settled();
        const button = w.document.querySelector(selector + ' [data-act="inboxToggle"]');
        expect(button, view).not.toBeNull();
        button.click();
        await w.__settled();
        expect(w.eval('CS.ib.view')).toBe('main');
        expect(w.document.querySelector('.cafe-inbox')?.textContent).toContain('Pending decision');
      }
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('reviews a pending profile card outside chat before an explicit decision and fails closed without proof', async () => {
    const cardRef = { threadId: 'pdl-test', messageId: 'old-card', blockId: 'profile-update-corpus' };
    const block = {
      id: cardRef.blockId,
      kind: 'card',
      v: 1,
      title: 'Corpus update',
      bodyMarkdown: 'Before: —\nAfter: tea',
      fields: [{ label: 'Profile', value: 'taste' }],
      meta: { approval: { producerId: 'F231', canonicalProposalId: 'corpus' } },
    };
    let proof = true;
    const { dom, w, action, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
      const get = port.get;
      port.get = async (path, params) =>
        path === '/api/concierge/work/decisions'
          ? {
              status: 'available',
              identity: { ownerUserId: 'owner' },
              page: { offset: 0, limit: 20, hasMore: false },
              items:
                params?.mentionPeriod === 'handled'
                  ? []
                  : [
                      {
                        decisionRef: 'approval:corpus',
                        summary: 'Corpus update',
                        approval: {
                          proposalId: 'corpus',
                          requesterCatId: 'codex',
                          createdAt: 1797101401000,
                          sourceFeatureId: 'F231',
                          resolution: 'open',
                          inlineApprovable: false,
                          navigation: { state: 'anchored', approvalCardRef: cardRef },
                        },
                        originalApprovalCard: proof ? { cardRef, block } : undefined,
                      },
                    ],
            }
          : get(path, params);
    });
    try {
      action.mockClear();
      expect(w.eval('VM.cafeInbox().main.decide[0]')).toMatchObject({
        act: 'cafeIbReview',
        args: { id: 'approval:corpus' },
        ctx: { canDecide: false, canReview: true, decisionRef: 'approval:corpus' },
      });
      await w.eval("A.ynPendingGo({t:'pdl-test'})");
      await w.__settled();
      expect(w.document.body.textContent).toContain('After: tea');
      expect(w.document.body.textContent).toContain('taste');
      expect(w.document.querySelectorAll('[data-act="cafeIbVerdict"]')).toHaveLength(2);
      expect(w.document.querySelector('[data-act="cafeIbVerdict"][data-res="accept"]')?.textContent).toContain(
        '批准并写入',
      );
      await w.eval('dialogSubmit()');
      expect(action).not.toHaveBeenCalled();
      await w.eval("A.cafeIbVerdict({res:'reject'})");
      expect(action).toHaveBeenCalledExactlyOnceWith('inboxReviewDecision', {
        id: 'corpus',
        owner: 'owner',
        res: 'reject',
        block: JSON.stringify(block),
      });
      w.document.querySelector('[data-act="open"][aria-label="待办"]').click();
      await w.__settled();
      await vi.waitFor(() => expect(w.document.querySelector('.lr-head[data-act="cafeIbReview"]')).not.toBeNull());
      const review = w.document.querySelector('.lr-head[data-act="cafeIbReview"]');
      expect(review?.getAttribute('data-id')).toBe('approval:corpus');
      proof = false;
      review.click();
      await w.__settled();
      expect(w.document.querySelector('[data-act="cafeIbVerdict"]')).toBeNull();
      expect(action).toHaveBeenCalledTimes(1);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  const pendingThemes = [
    { theme: 'sys:1', button: '.yn-pending-bar [data-act="ynPendingGo"]' },
    { theme: 'pkg:dsh-system', button: '#dsh-pending-jump' },
  ];
  it.each(pendingThemes)('reviews duty triage from the pending bar before any decision in $theme', async ({
    theme,
    button,
  }) => {
    const plan = {
      id: 'triage:proposal:confirm',
      userId: 'owner',
      messageId: 'reply-1',
      status: 'rendered',
      triageTarget: { query: 'Start a new investigation' },
      action: {
        kind: 'concierge_triage_confirm',
        planId: 'proposal',
        intent: 'propose_thread',
        summary: 'Review this',
      },
      createdAt: 1,
    };
    const post = vi.fn<FixtureApi['post']>(async () => {
      plan.status = 'cancelled';
      return { planId: 'proposal', status: 'cancelled' };
    });
    const { dom, w, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
      const get = port.get;
      port.get = async (path, params) => {
        if (path === '/api/config/console-themes') return { themes: { active: theme, customs: [] } };
        if (path === '/api/concierge/thread') return { threadId: 'pdl-test' };
        if (path === '/api/concierge/confirmations') return { confirmations: [structuredClone(plan)] };
        return get(path, params);
      };
      port.post = post;
    });
    try {
      const jump = vi.spyOn(w.eval('A'), 'msgJump');
      const review = vi.spyOn(w.eval('A'), 'cafeIbTriage');
      expect(w.eval('VM.cafeInbox().main.decide[0]')).toMatchObject({ act: 'cafeIbTriage', args: { id: plan.id } });
      w.eval("CS.ib.view='approvals'; CS.ib.apTab='history'; S.inboxOpen=false; render(true)");
      await w.__settled();
      const trigger = w.document.querySelector(button);
      expect(trigger).not.toBeNull();
      expect(trigger.closest('[hidden]') === null, 'The duty review trigger must be visible').toBe(true);
      trigger.click();
      await w.__settled();
      expect(jump).not.toHaveBeenCalled();
      expect(review).toHaveBeenCalledExactlyOnceWith({ id: plan.id });
      expect(trigger.textContent).toContain('查看并决定');
      expect(w.document.querySelector('.dialog')?.textContent).toContain(plan.triageTarget.query);
      expect(w.document.querySelectorAll('[data-act="cafeIbVerdict"]')).toHaveLength(2);
      expect(post).not.toHaveBeenCalled();
      plan.triageTarget.query = 'Changed after opening';
      await w.eval("A.cafeIbVerdict({res:'accept'})");
      expect(w.eval('S.dialog.error')).toBe(w.eval("tc('inboxRefresh.retained')"));
      expect(post).not.toHaveBeenCalled();
      plan.triageTarget.query = 'Start a new investigation';
      await w.eval("A.cafeIbVerdict({res:'reject'})");
      await w.__settled();
      expect(post).toHaveBeenCalledExactlyOnceWith('/api/concierge/triage/proposal/cancel', {}, {});
      expect(w.eval("inboxPendingCount('pdl-test')")).toBe(0);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it.each(pendingThemes)('keeps ordinary anchors and missing-card fallbacks separate from triage in $theme', async ({
    theme,
    button,
  }) => {
    const threadId = 'pdl-test';
    let source = 'F221';
    const { dom, w, port, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
      const get = port.get;
      port.get = async (path, params) => {
        if (path === '/api/config/console-themes') return { themes: { active: theme, customs: [] } };
        if (path === '/api/concierge/thread') return { threadId };
        if (path === '/api/concierge/confirmations' && source === 'unverified') {
          return {
            confirmations: [
              {
                id: 'triage:missing:confirm',
                userId: 'owner',
                messageId: 'unverified-mid',
                status: 'rendered',
                action: {
                  kind: 'concierge_triage_confirm',
                  planId: 'missing',
                  intent: 'propose_thread',
                  summary: 'No target',
                },
              },
            ],
          };
        }
        if (path !== '/api/concierge/work/decisions') return get(path, params);
        const page = await get(path, params);
        if (params?.mentionPeriod === 'handled' || source === 'unverified') return page;
        const navigation =
          source === 'legacy'
            ? { state: 'legacy_unanchored', legacyThreadId: threadId }
            : { state: 'anchored', approvalCardRef: { threadId, messageId: source + '-mid' } };
        return Object.assign({}, page, {
          items: [
            {
              decisionRef: 'approval:' + source,
              summary: source,
              approval: {
                proposalId: source,
                sourceFeatureId: source === 'legacy' ? 'F128' : source,
                resolution: 'open',
                requesterCatId: 'codex',
                createdAt: 1,
                navigation,
              },
            },
          ],
        });
      };
    });
    try {
      const jump = vi.spyOn(w.eval('A'), 'msgJump').mockResolvedValue(true);
      const triage = vi.spyOn(w.eval('A'), 'cafeIbTriage');
      for (const kind of ['F221', 'F128', 'unverified']) {
        source = kind;
        await w.eval("A.refresh({k:'ib-approvals'})");
        await w.__settled();
        const trigger = w.document.querySelector(button);
        expect(trigger.closest('[hidden]') === null).toBe(true);
        trigger.click();
        await w.__settled();
        expect(jump).toHaveBeenCalledExactlyOnceWith({ t: threadId, mid: kind + '-mid' });
        jump.mockClear();
      }
      source = 'legacy';
      await w.eval("A.refresh({k:'ib-approvals'})");
      await w.__settled();
      const trigger = w.document.querySelector(button);
      if (theme === 'sys:1') {
        expect(trigger.textContent).toContain('查看待决');
        trigger.click();
        await w.__settled();
        expect(w.eval('S.inboxOpen')).toBe(true);
      } else {
        expect(trigger.closest('[hidden]') !== null).toBe(true);
      }
      expect(jump).not.toHaveBeenCalled();
      expect(triage).not.toHaveBeenCalled();
      expect(port.post).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('keeps the pending bar and Inbox aligned as proposals and concierge confirmations leave the same thread', async () => {
    const threadId = 'pdl-test';
    const pending = new Set(['taste', 'entity']);
    let rendered = true;
    const { dom, w, action, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
      const get = port.get;
      port.get = async (path, params) => {
        if (path === '/api/concierge/thread') return { threadId };
        if (path === '/api/concierge/confirmations') {
          const confirmation = {
            id: 'receipt',
            messageId: 'guard-mid',
            status: 'rendered',
            action: { title: 'Guard proposal', kind: 'propose_thread' },
            from: { kind: 'agent', catId: 'codex' },
            createdAt: 1,
          };
          return { confirmations: rendered ? [confirmation] : [] };
        }
        if (path !== '/api/concierge/work/decisions') return get(path, params);
        const items = [...pending].map((id) => ({
          decisionRef: id,
          summary: id,
          approval: {
            proposalId: id,
            sourceFeatureId: id === 'taste' ? 'F221' : 'F260',
            requesterCatId: 'codex',
            createdAt: 2,
            resolution: 'open',
            inlineApprovable: true,
            detail: {},
            navigation: { state: 'anchored', approvalCardRef: { threadId, messageId: id + '-mid' } },
          },
        }));
        return {
          status: 'available',
          identity: { ownerUserId: 'owner' },
          page: { hasMore: false },
          items: params?.mentionPeriod === 'handled' ? [] : items,
        };
      };
    });
    try {
      const bar = () => w.document.querySelector('.yn-pending-bar')?.textContent;
      expect.soft(bar()).toContain('1/3');
      expect.soft(w.eval('VM.cafeInbox().main.decide[2]')).toMatchObject({
        args: { t: threadId, mid: 'guard-mid' },
        ctx: { thread: threadId, id: 'guard-mid', noLoc: false },
      });
      action.mockImplementation((name, args) => name === 'inboxDecide' && pending.delete(args.id));
      await w.eval("A.cafeIbDone({id:'taste',res:'accept'})");
      await w.__settled();
      expect.soft(bar()).toContain('entity');
      expect.soft(bar()).not.toContain('taste');
      await w.eval("A.cafeIbDone({id:'entity',res:'reject'})");
      await w.__settled();
      expect.soft(bar()).toContain('Guard proposal');
      expect(w.eval('VM.cafeInbox().main.decide')).toHaveLength(1);
      rendered = false;
      await w.eval("A.refresh({k:'ib-approvals'})");
      await w.__settled();
      expect(bar()).toBeUndefined();
      expect(w.eval('VM.cafeInbox().main.decide')).toHaveLength(0);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('uses inbox producer coordinates for selected approvals that are outside the current message stream', async () => {
    const { dom, w, action, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
      const previous = vi.mocked(port.get).getMockImplementation()!;
      vi.mocked(port.get).mockImplementation(async (path, params) =>
        path === '/api/concierge/work/decisions'
          ? {
              status: 'available',
              identity: { ownerUserId: 'owner' },
              attentionCount: 1,
              items: [
                {
                  decisionRef: 'approval:remote',
                  summary: 'Remote approval',
                  approval: {
                    proposalId: 'remote',
                    sourceFeatureId: 'F193',
                    resolution: 'open',
                    inlineApprovable: true,
                    detail: {},
                    navigation: {
                      state: 'anchored',
                      approvalCardRef: { threadId: 'remote-thread', messageId: 'remote-card' },
                    },
                  },
                },
              ],
              page: { offset: 0, limit: 20, hasMore: false },
            }
          : previous(path, params),
      );
    });
    try {
      action.mockClear();
      w.eval("CS.ib.apPick={'approval:remote':true}; CS.ib.view='approvals'");
      expect(w.eval('VM.cafeInbox().ap.pendingItems[0].ctx.canDecide')).toBe(true);
      await w.eval("A.cafeIbBatch({res:'reject'})");
      expect(action).toHaveBeenCalledWith('inboxDecide', { id: 'remote', owner: 'owner', res: 'reject' }, undefined);
      expect(w.eval('CS.ib.apPick')).toEqual({});
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('saves and resets thread tags using real label ids, and reveals the current attention group', async () => {
    const { dom, w, action, ui, errors } = await boot(
      undefined,
      (data) => {
        data.threads[0].labels = ['old'];
      },
      undefined,
      {
        sidebarOwner: {
          preferences: {
            groups: [{ id: 'attention_owner', name: 'Owner', threadIds: ['pdl-test'] }],
            open: { 'group:attention_owner': false },
          },
          labels: [
            { id: 'old', name: 'Old', color: '#527b99' },
            { id: 'next', name: 'Next', color: '#527b99' },
          ],
        },
        memberSettings: { cats: [] },
      },
      (port) => {
        const previous = vi.mocked(port.get).getMockImplementation()!;
        vi.mocked(port.get).mockImplementation(async (path, params) =>
          path.endsWith('/goal')
            ? { goal: null, nativeTargets: [] }
            : path.endsWith('/native-status')
              ? { statuses: [] }
              : /\/members\/(effort|speed)$/.test(path)
                ? { members: [] }
                : previous(path, params),
        );
      },
    );
    try {
      await w.eval("A.threadSettings({id:'pdl-test',v2:'tags'})");
      expect(w.eval('VM.chatModal().data.tags').map((x: { id: string; on: boolean }) => [x.id, x.on])).toEqual([
        ['old', true],
        ['next', false],
      ]);
      w.eval('CS.modal.sel={next:true}');
      await w.eval("A.cafeTsTags({v:'save'})");
      expect(action).toHaveBeenCalledWith('sidebarLabels', { id: 'pdl-test', value: '["next"]' }, undefined);
      w.eval("A.cafeTsTags({v:'reset'})");
      expect(w.eval('CS.modal.sel')).toEqual({ old: true });
      ui.modal = null;
      w.eval("A.set({path:'cs.group',v:'pinned'})");
      w.eval("CS.lastGid='attention_owner';A.cafeOrgView()");
      expect(JSON.parse(w.localStorage.getItem('clowder-proto3:sidebar-group-mode')!)).toBe('recent');
      expect(w.document.querySelector('[data-gid="attention_owner"]').hasAttribute('data-collapsed')).toBe(false);
      w.eval("A.set({path:'cs.group',v:'favorites'})");
      ui.tag = 'invisible';
      w.eval('A.locate()');
      expect(ui.group).toBe('recent');
      expect(JSON.parse(w.localStorage.getItem('clowder-proto3:sidebar-group-mode')!)).toBe('recent');
      expect(ui.tag).toBeNull();
      expect(w.document.querySelector('[data-tid="pdl-test"]').classList.contains('emph-ring')).toBe(true);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('keeps backend-default attention groups visible when a conversation opens with a fresh host state', async () => {
    const owner = {
      preferences: {
        groups: [
          { id: 'attention_default', threadIds: ['pdl-test'] },
          { id: 'attention_closed', threadIds: ['closed-thread'] },
        ],
        aliases: {},
        open: { 'group:attention_closed': false },
      },
      labels: [],
    };
    const { dom, w, port, data, ui, errors, buildModels } = await boot(
      undefined,
      (data) => {
        data.threads.push({ ...data.threads[0], id: 'closed-thread', title: 'Explicitly closed' });
      },
      undefined,
      { sidebarOwner: owner },
    );
    try {
      expect(w.eval('VM.navThreads().sections.find(g=>g.gid==="attention_default").head.open')).toBe(true);
      expect(w.eval('VM.navThreads().sections.find(g=>g.gid==="attention_closed").collapsed')).toBe(true);
      data.threadId = 'closed-thread';
      port.threadId = data.threadId;
      port.state = { ...fixtureUi(), workspace: ui.workspace };
      port.data = { ...port.data, chat: fixtureInput(data).chat };
      port.sidebarData = fixtureSidebar(data, { owner });
      w.clowderChat.update(port);
      await w.__settled();
      expect(w.eval('VM.navThreads().sections.find(g=>g.gid==="attention_default").head.open')).toBe(true);
      expect(w.eval('VM.navThreads().sections.find(g=>g.gid==="attention_closed").collapsed')).toBe(true);
      expect(w.document.querySelectorAll('.cafe-trow[data-tid]').length).toBeGreaterThan(0);
      // A member running in a conversation shows on its row as "name 执行中 · n 分" with the member's run dot.
      const tid = w.eval('document.querySelector(".cafe-trow[data-tid]").dataset.tid');
      port.data = {
        ...port.data,
        chat: {
          ...(port.data.chat as object),
          executions: [
            {
              executionId: 'run-1',
              threadId: tid,
              catId: 'codex',
              kind: 'live_invocation',
              startedAt: Date.now() - 120000,
            },
          ],
        },
      };
      w.clowderChat.update(port);
      await w.__settled();
      const row = w.document.querySelector(`.cafe-trow[data-tid="${tid}"]`);
      expect(row.textContent).toContain('正在执行');
      expect(row.querySelector('.dot[data-tone="run"][data-live="codex"]')).not.toBeNull();
      expect(errors).not.toHaveBeenCalled();
      expect(buildModels).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('projects missing attention preferences and expands pinned/recent more controls without a data pull', async () => {
    const { dom, w, buildModels, errors } = await boot(
      undefined,
      (data) => {
        data.threads.push(
          ...Array.from({ length: 32 }, (_, i) => ({
            ...data.threads[0],
            id: 'many-' + i,
            pinned: i < 16,
            title: 'Thread ' + i,
          })),
        );
      },
      undefined,
      { sidebarOwner: { preferences: { groups: [{ id: 'attention_owner', threadIds: ['pdl-test'] }] }, labels: [] } },
    );
    try {
      expect(w.document.querySelector('[data-gid="attention_owner"]')).not.toBeNull();
      buildModels.mockClear();
      for (const key of ['pinned', 'recent']) {
        const section = w.document.querySelector(`[data-sec="${key}"]`);
        section.querySelector('[data-f="more"]').click();
        expect(section.hasAttribute('data-more')).toBe(true);
      }
      expect(buildModels).not.toHaveBeenCalled();
      w.eval('render(true)');
      for (const key of ['pinned', 'recent'])
        expect(w.document.querySelector(`[data-sec="${key}"]`).hasAttribute('data-more')).toBe(true);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('renders and projects 500 held VM reads without calling the host model builder', async () => {
    const groupedIds = Array.from({ length: 200 }, (_, i) => 'bulk-' + i);
    const { dom, w, data, port, buildModels, errors } = await boot(undefined, undefined, undefined, {
      sidebarOwner: {
        preferences: { groups: [{ id: 'group', name: 'Group', threadIds: groupedIds }], open: {} },
        runningThreadIds: [],
        labels: [],
        unread: 0,
      },
    });
    try {
      for (let i = 0; i < 500; i++)
        w.eval('VM.navThreads();VM.chatHeader();VM.chatComposer();VM.chatStream();VM.memberCard();');
      w.eval('render(true)');
      expect(buildModels).not.toHaveBeenCalled();
      data.threads = data.threads.map((row, i) => (i ? row : { ...row, title: 'Changed after commit' }));
      buildModels.mockClear();
      const diff = w.clowderChat.pushSidebar({ ...port.sidebarData, threads: fixtureSidebar(data).threads });
      expect(diff).toEqual({ added: [], changed: ['pdl-test'], removed: [], orderChanged: false, fields: [] });
      expect(buildModels).not.toHaveBeenCalled();
      await w.__settled();
      expect(w.document.body.textContent).toContain('Changed after commit');
      data.threads = Array.from({ length: 500 }, (_, i) => ({
        ...data.threads[0],
        id: 'bulk-' + i,
        title: 'Synthetic thread ' + i,
        lastActiveAt: i,
        pinned: i % 5 === 0,
      }));
      w.sidebarInput = { ...port.sidebarData, threads: data.threads };
      w.eval('receiveSidebar(window.sidebarInput)');
      const nav = w.eval('VM.navThreads()');
      expect(nav.sections.find((s: { key: string }) => s.key === 'grp:group').rows).toHaveLength(200);
      expect(nav.sections.find((s: { key: string }) => s.key === 'pinned').rows).toHaveLength(60);
      expect(nav.sections.find((s: { key: string }) => s.key === 'recent').rows).toHaveLength(240);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('holds sidebar data across reads and does not render an unchanged push', async () => {
    const { dom, w, port, buildModels, errors } = await boot();
    try {
      w.eval('window.sidebarRenders = 0; onRender(function () { window.sidebarRenders++; });');
      buildModels.mockClear();
      const diff = w.clowderChat.pushSidebar(port.sidebarData);
      expect(diff).toEqual({ added: [], changed: [], removed: [], orderChanged: false, fields: [] });
      expect(w.sidebarRenders).toBe(0);
      for (let i = 0; i < 500; i++) w.eval('VM.navThreads(); ENT.thread.coll()');
      expect(buildModels).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('does not render or pull models when the same immutable sources are pushed', async () => {
    const { dom, w, port, ui, buildModels, errors } = await boot();
    try {
      port.data.project = { native: { reviews: [], load: '' }, sessions: [], error: new Error('Owner offline') };
      w.clowderChat.update(port);
      await w.__settled();
      w.eval('window.dataRenders = 0; onRender(function () { window.dataRenders++; });');
      buildModels.mockClear();
      // A local selection is not incoming owner data and must not enter the data comparison.
      ui.group = 'project';
      for (let i = 0; i < 30; i++) w.clowderChat.update(port);
      expect(w.dataRenders).toBe(0);
      expect(buildModels).not.toHaveBeenCalled();
      port.data.project = { native: { reviews: [], load: '' }, sessions: [{ id: 'new-session' }], error: null };
      w.clowderChat.update(port);
      await w.__settled();
      expect(w.dataRenders).toBe(1);
      expect(w.eval('chatDataSnapshot.project.sessions')).toEqual([{ id: 'new-session' }]);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('reports only the changed thread and keeps other held records when receiving a data snapshot', async () => {
    const { dom, w, data, port, errors } = await boot(undefined, (data) => {
      data.threads.push({ ...data.threads[0], id: 'other', title: 'Unchanged thread' });
    });
    try {
      w.eval('window.unchangedThread = sidebarData().threads[1]');
      data.threads = data.threads.map((row, i) => (i ? row : { ...row, title: 'New thread data' }));
      const incoming = {
        ...port.sidebarData,
        threads: port.sidebarData.threads.map((row, i) => (i ? row : { ...row, title: 'New thread data' })),
      };
      expect(w.eval('VM.navThreads().sections[0].rows[0].title')).toBe('对话绑定验收');
      const diff = w.clowderChat.pushSidebar(incoming);
      expect(diff).toEqual({ added: [], changed: ['pdl-test'], removed: [], orderChanged: false, fields: [] });
      expect(w.eval('sidebarData().threads[1] === window.unchangedThread')).toBe(true);
      expect(w.eval('VM.navThreads().sections[0].rows[0].title')).toBe('New thread data');
      expect(w.eval('VM.navThreads().sections[0].rows[0]')).toMatchObject({
        who: '',
        lastWho: '',
        running: false,
        failed: false,
        unread: 0,
        replied: false,
        status: '',
      });
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('awaits a plugin row operation under its original confirmation and keeps an owner refusal in the dialog', async () => {
    let acknowledge!: (value: unknown) => void;
    const { dom, w, action, errors } = await boot();
    action.mockImplementation(
      async () =>
        new Promise<unknown>((resolve) => {
          acknowledge = resolve;
        }),
    );
    action.mockClear();
    try {
      w.eval(
        "pcfModel('owner-ops', {plugin:'dev.owner.operations',installed:true,fields:[{key:'sessions',kind:'operation',label:'Sessions',actions:[{id:'list',label:'Read sessions',render:'button',resultRender:'rows',confirm:'Read owner sessions?'}],rowActions:[{id:'remove',label:'Remove',next:'list'}]}]})",
      );
      w.eval(
        "pcfState('owner-ops').ops.sessions.rows={rows:[{key:'owner:key',label:'Actual owner row',actions:[{action:'remove',label:'Remove this row',confirm:'Remove this owner row?',input:{sessionId:'real-session'}}]}]}",
      );
      w.eval("A.pcfOp({p:'owner-ops',f:'sessions',r:'owner:key',a:'remove'})");
      expect(action).not.toHaveBeenCalled();
      const submission = w.eval('dialogSubmit()');
      await Promise.resolve();
      expect(w.eval('S.dialog')).toBeNull(); // closed while its owner works; the trigger shows progress
      expect(action).toHaveBeenLastCalledWith('pluginOperation', {
        id: 'dev.owner.operations',
        operation: 'sessions',
        action: 'remove',
        value: '{"rowKey":"owner:key","input":{"sessionId":"real-session"}}',
        confirmed: 'true',
      });
      acknowledge({ ok: false, label: 'owner refused removal' });
      await submission;
      await w.__settled();
      expect(w.document.querySelector('.dialog')?.textContent).toContain('owner refused removal');
      expect(w.eval("pcfState('owner-ops').ops.sessions.rows.rows.length")).toBe(1);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('renders a member configuration field as a choice among the Host members', async () => {
    const { dom, w, errors } = await boot();
    try {
      const row = w.eval(
        "WHO_DATA.members=function(){return [{id:'opus',name:'Opus'},{id:'codex',name:'Codex'}]};pcfModel('member-pick',{plugin:'official.companion',installed:true,fields:[{key:'dutyCatProfileId',kind:'member',label:'Member',required:false,currentValue:'codex'}]}).rows[0]",
      );
      expect(row.kind).toBe('member');
      expect(row.multiple).toBe(false);
      expect(row.value).toBe('codex');
      expect(row.options).toEqual(['opus', 'codex']);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('renders a multiple thread configuration field as a choice among the Host conversations and picks ids', async () => {
    const { dom, w, errors } = await boot();
    try {
      const model =
        "pcfModel('thread-pick',{plugin:'official.superagent',installed:true,fields:[{key:'threadIds',kind:'thread',multiple:true,label:'Threads',required:false,currentValue:'[\"t1\"]'}]}).rows[0]";
      const row = w.eval(
        "sidebarData=function(){return {attention:[],executions:[],threads:[{id:'t1',title:'One'},{id:'t2',title:'Two'}]}};" +
          model,
      );
      expect(row.kind).toBe('thread');
      expect(row.multiple).toBe(true);
      expect(row.value).toEqual(['t1']);
      expect(row.options).toEqual([
        { value: 't1', label: 'One' },
        { value: 't2', label: 'Two' },
      ]);
      w.eval("A.pcfOp({op:'pick',p:'thread-pick',k:'threadIds',id:'t2'})");
      expect(w.eval(model).value).toEqual(['t1', 't2']);
      w.eval("A.pcfOp({op:'pick',p:'thread-pick',k:'threadIds',id:'t1'})");
      expect(w.eval(model).value).toEqual(['t2']);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('renders real plugin schema branches and retains a rejected config draft until its owner accepts', async () => {
    const variants = {
      discriminator: 'mode',
      branches: [
        { id: 'token', when: { properties: { mode: { const: 'token' } } }, fields: ['token'] },
        { id: 'url', when: { properties: { mode: { const: 'url' } } }, fields: ['url'] },
      ],
    };
    const plugin = {
      pluginId: 'dev.owner.config',
      displayName: 'Owner config',
      artifact: 'installed',
      intent: 'enabled',
      lifecycleRevision: 3,
      source: { kind: 'local-archive' },
      actions: { setEnabled: true, uninstall: true },
      contributions: [],
      configFields: [
        {
          key: 'mode',
          label: 'Mode',
          kind: 'select',
          required: true,
          currentValue: 'token',
          options: [
            { value: 'token', label: 'Token' },
            { value: 'url', label: 'URL' },
          ],
          configurationVariants: variants,
        },
        {
          key: 'token',
          label: 'Secret',
          kind: 'secret',
          required: true,
          currentValue: '••••••',
          configurationVariants: variants,
        },
        {
          key: 'url',
          label: 'Endpoint',
          kind: 'url',
          required: true,
          currentValue: null,
          configurationVariants: variants,
        },
      ],
    };
    let fail = true;
    const writes: unknown[] = [];
    const { dom, w, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
      const original = port.get;
      port.get = async (path) =>
        path === '/api/plugin-manager/plugins'
          ? { plugins: [structuredClone(plugin)] }
          : path === '/api/plugin-manager/plugins/' + plugin.pluginId
            ? { plugin: structuredClone(plugin) }
            : original(path);
      port.post = async (path, _params, body) => {
        writes.push({ path, body });
        if (fail) throw new Error('owner config rejected');
        plugin.lifecycleRevision++;
        return { ok: true };
      };
    });
    try {
      w.eval("go('extItem', 'dev.owner.config')");
      await w.__settled();
      expect(w.document.getElementById('pcf-dev-owner-config-token')?.getAttribute('placeholder')).toContain('已设置');
      expect(w.document.getElementById('pcf-dev-owner-config-url')).toBeNull();
      const mode = w.document.getElementById('pcf-dev-owner-config-mode');
      mode.value = 'url';
      mode.dispatchEvent(new w.Event('change', { bubbles: true }));
      await w.__settled();
      const endpoint = w.document.getElementById('pcf-dev-owner-config-url');
      endpoint.value = 'https://endpoint.test/';
      endpoint.dispatchEvent(new w.Event('input', { bubbles: true }));
      await w.__settled();
      const submit = () => w.eval("FORMS.pcf(document.querySelector('form[data-form=pcf]'))");
      await submit();
      await w.__settled();
      expect(w.eval("pcfState('dev.owner.config').draft.url")).toBe('https://endpoint.test/');
      expect(writes[0]).toEqual({
        path: '/api/plugin-manager/plugins/dev.owner.config/contributions/configuration',
        body: {
          expectedRevision: 3,
          updates: [
            { key: 'mode', value: 'url' },
            { key: 'url', value: 'https://endpoint.test/' },
          ],
        },
      });
      fail = false;
      await submit();
      await w.__settled();
      expect(w.eval("pcfDirty('dev.owner.config')")).toBe(false);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('keeps general UI choices local and sends the busy policy to its real owner', async () => {
    const { dom, w, action, ui, errors } = await boot(
      undefined,
      (data) => {
        data.messages[1].thinking = 'owner thinking';
      },
      undefined,
      { systemGeneral: { load: '', send: 'next' } },
    );
    try {
      w.eval("go('system')");
      await w.__settled();
      const record = w.document.getElementById('sys-record');
      record.value = 'expanded';
      record.dispatchEvent(new w.Event('change', { bubbles: true }));
      await w.__settled();
      expect(ui.recordExpanded).toBe(true);
      expect(JSON.parse(w.localStorage.getItem('clowder-proto3:sys'))).toEqual({ record: 'expanded' });
      const busy = w.document.getElementById('sys-send');
      busy.value = 'current';
      busy.dispatchEvent(new w.Event('change', { bubbles: true }));
      await w.__settled();
      expect(action).toHaveBeenLastCalledWith('systemSend', { v: 'current' }, undefined);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('opens the message selection toolbar and forwards its exact quote through the existing dialog', async () => {
    const { dom, w, ui, action, errors } = await boot();
    try {
      const quote = {
        kind: 'quote' as const,
        messageId: 'reply-1',
        text: 'selected owner text',
        renderedOccurrences: 1,
        selectionStart: 3,
        selectionEnd: 22,
      };
      ui.pop = { kind: 'textsel', mid: 'reply-1', text: quote.text, selection: quote };
      w.clowderChat.update();
      await w.__settled();
      expect(w.document.querySelector('[data-pop="chat.pop"] [data-v="quote"]')).not.toBeNull();
      const forward = w.document.querySelector('[data-pop="chat.pop"] [data-v="fwd"]');
      expect(forward).not.toBeNull();
      forward.click();
      await w.__settled();
      expect(ui.modal).toMatchObject({ kind: 'forward', messageIds: ['reply-1'], selectionItems: [quote] });
      ui.modal!.to = 'other';
      ui.modal!.cats = ['codex'];
      await w.eval('FORMS.cafeModal()');
      await w.__settled();
      expect(action).toHaveBeenLastCalledWith('forward', {
        to: 'other',
        cats: '["codex"]',
        mids: '["reply-1"]',
        partial: 'false',
      });
      expect(ui.modal).toBeNull();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it.each(['correct', 'transfer'])('submits every entity replacement from the declared %s inputs', async (op) => {
    const { dom, w, action, errors } = await boot(undefined, (data) => {
      const block = { v: 1 as const, kind: 'card' as const, id: 'conflict', title: 'Entity conflict' };
      const item: ApprovalHubItem = {
        proposalId: 'entity-1',
        sourceFeatureId: 'F260',
        ownerUserId: 'owner',
        requesterCatId: 'codex',
        summary: 'Entity conflict',
        resolution: 'open',
        inlineApprovable: true,
        navigation: {
          state: 'anchored',
          originRef: { kind: 'message', threadId: data.threadId, messageId: 'user-1' },
          approvalCardRef: { threadId: data.threadId, messageId: 'reply-1' },
        },
        detail: {
          conflict: {
            fingerprint: 'b'.repeat(64),
            incoming: { canonicalName: 'New' },
            candidates: ['first', 'second'].map((key) => ({
              entityId: 'concept:' + key,
              canonicalName: key,
              aliases: [],
              stance: 'endorsed',
            })),
            canonicalReplacementRequiredFor: ['concept:first', 'concept:second'],
            allowedActions: ['correct', 'transfer', 'reject'],
          },
        },
        materialization: { state: 'not_started' },
        createdAt: 1,
      };
      data.memoryProposals = {
        'entity-1': {
          target: { id: 'entity-1', feature: 'F260', threadId: data.threadId, mid: 'reply-1', block },
          read: {
            item,
            status: 'pending',
            effect: false,
            evidence: {
              decisionRef: 'entity-decision',
              kind: 'approval',
              summary: item.summary,
              approval: item,
              linkedNeedsMe: [],
            },
          },
          current: true,
          refresh: vi.fn(),
        },
      };
    });
    try {
      w.document.querySelector(`[data-act="entityAction"][data-v="${op}"]`).click();
      await w.__settled();
      for (const key of ['first', 'second']) {
        const input = w.document.getElementById('entity-name-reply-1-concept:' + key);
        expect(input).not.toBeNull();
        input.value = 'Renamed ' + key;
        input.dispatchEvent(new w.Event('input', { bubbles: true }));
      }
      expect(action.mock.calls.filter(([name]) => name === 'entityResolve')).toHaveLength(0);
      w.document.querySelector('[data-go="entityName"] [data-act="fieldGo"]').click();
      await vi.waitFor(() =>
        expect(action).toHaveBeenCalledWith(
          'entityResolve',
          {
            mid: 'reply-1',
            fingerprint: 'b'.repeat(64),
            action: op,
            replacementCanonicalNames: JSON.stringify({
              'concept:first': 'Renamed first',
              'concept:second': 'Renamed second',
            }),
          },
          undefined,
        ),
      );
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it.each(['work', 'cli'] as const)('keeps %s selections quotable without offering forward', async (kind) => {
    const { dom, w, ui, action, errors } = await boot();
    try {
      if (kind === 'cli')
        ui.pop = {
          kind: 'textsel',
          mid: 'reply-1',
          text: 'Selected tool output',
          source: {
            kind: 'cli_output',
            threadId: 'pdl-test',
            messageId: 'reply-1',
            toolUseId: 'native',
            executionRef: 'turn',
            part: 'result',
          },
          selectionStart: 0,
          selectionEnd: 20,
        };
      else w.eval("CS.pop={kind:'textsel',work:'owner-work',text:'Selected work body'}");
      w.clowderChat.update();
      await w.__settled();
      const pop = w.document.querySelector('[data-pop="chat.pop"]');
      expect(pop.querySelector('[data-v="fwd"]')).toBeNull();
      const quote = pop.querySelector('[data-v="ctx"]');
      expect(quote).not.toBeNull();
      quote.click();
      await vi.waitFor(() =>
        expect(action).toHaveBeenCalledWith(
          kind === 'cli' ? 'cliQuote' : 'workFileQuote',
          kind === 'cli' ? {} : { quote: 'Selected work body' },
          undefined,
        ),
      );
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('opens real member candidates at the caret and chooses one without sending or losing the input suffix', async () => {
    const { dom, w, data, ui, action, errors } = await boot();
    action.mockImplementation(async (name, args) => {
      if (name === 'compose') {
        data.input = args.v;
        ui.pop = composerTrigger(args.v, Number(args.pos));
      }
    });
    try {
      const input = w.document.getElementById('chat-input');
      input.focus();
      input.value = 'before @co tail';
      input.setSelectionRange(10, 10);
      input.dispatchEvent(new w.Event('input', { bubbles: true }));
      await w.__settled();
      expect(w.document.querySelector('[data-pop="chat.pop"]')?.textContent).toContain('Codex');
      w.document
        .getElementById('chat-input')
        .dispatchEvent(new w.KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));
      await w.__settled();
      expect(data.input).toBe('before @codex  tail');
      expect(action.mock.calls.some(([name]) => name === 'send')).toBe(false);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('anchors mention candidates before drawing them and shows the member catalog and breed groups without a single-character history ghost', async () => {
    const { dom, w, data, ui, push, action, port, errors } = await boot(undefined, (data) => {
      const member = data.cats[0];
      data.cats = ['codex', 'sonnet', 'opus', 'siamese'].map((id, i) => ({
        ...member,
        id,
        displayName: ['Codex', 'Sonnet', 'Opus', 'Siamese'][i],
        mentionPatterns: ['@' + id],
        breedId: i < 3 ? 'maine-coon' : 'siamese',
        breedDisplayName: i < 3 ? '缅因猫' : '暹罗猫',
        defaultModel: ['GPT', 'Sonnet model', 'Opus model', 'Gemini'][i],
        roster: { family: 'test', roles: [], lead: false, available: true, evaluation: '' },
      }));
      data.cats.push({
        ...data.cats[0],
        id: 'disabled',
        displayName: 'Disabled member',
        mentionPatterns: ['@disabled'],
        roster: { family: 'test', roles: [], lead: false, available: false, evaluation: '' },
      });
      data.historyEntries = ['@opencode-glm hi'];
    });
    action.mockImplementation(async (name, args) => {
      if (name === 'compose') {
        data.input = args.v;
        const pop = composerTrigger(args.v, Number(args.pos));
        if (pop || ui.pop?.typed) ui.pop = pop;
      }
    });
    try {
      let input = w.document.getElementById('chat-input');
      const stream = w.document.querySelector('[data-stream] > [data-mid="reply-1"]');
      // counts whole-page passes: a composer-only redraw (the local sub-view path) is not one
      w.eval(
        'window.mentionRenders=0; var r1=renderAll; window.renderAll=function(){window.mentionRenders++; return r1.apply(this, arguments);}',
      );
      input.focus();
      input.value = '@';
      input.setSelectionRange(1, 1);
      input.dispatchEvent(new w.Event('input', { bubbles: true }));
      await w.__settled();
      input = w.document.getElementById('chat-input');
      const host = w.document.querySelector('[data-pop="chat.pop"]'),
        popup = host.querySelector('.pop.up'),
        spot = w.document.querySelector('[data-spot="caret"]');
      expect(ui.pop).toMatchObject({ typed: true, input: 'chat-input', up: true, span: 5, i: 0 });
      expect(w.eval('VM.chatPop().pos')).toEqual({ up: true, span: 5, fit: false });
      expect(host.style.getPropertyValue('--u-anchor')).toBe(spot.getAttribute('data-aname'));
      expect(host.style.getPropertyValue('--u-anchor')).not.toBe('');
      expect(popup.style.getPropertyValue('--u-w')).toBe('var(--span-5)');
      expect(popup.textContent).toContain('召唤猫猫');
      expect(popup.textContent).toContain('缅因猫 · Codex · GPT @codex');
      expect(popup.textContent).toContain('Codex · GPT');
      expect(popup.textContent).toContain('@全体缅因猫');
      expect(popup.textContent).toContain('3 只缅因猫');
      expect(popup.querySelectorAll('[data-act="cafeTypedPick"]')).toHaveLength(7);
      expect(popup.textContent).not.toContain('Disabled member');
      expect(w.eval('VM.chatComposer().input.value')).toBe('@');
      expect(w.document.querySelector('.composer').textContent).not.toContain('opencode-glm hi');
      const needed = new Set<string>();
      for (const [{ added, removed }] of port.needed.mock.calls) {
        removed.forEach((source: string) => needed.delete(source));
        added.forEach((source: string) => needed.add(source));
      }
      expect([...needed].some((source) => source.startsWith('chat.cats.'))).toBe(true);
      const renders = w.mentionRenders;
      input.dispatchEvent(new w.Event('input', { bubbles: true }));
      await w.__settled();
      expect(w.mentionRenders).toBe(renders);
      input.value = '@o';
      input.setSelectionRange(2, 2);
      input.dispatchEvent(new w.Event('input', { bubbles: true }));
      await w.__settled();
      expect(w.eval('VM.chatComposer().input.history[0]')).toBe('@opencode-glm hi');
      input = w.document.getElementById('chat-input');
      input.value = '@';
      input.setSelectionRange(1, 1);
      input.dispatchEvent(new w.Event('input', { bubbles: true }));
      await w.__settled();
      data.cats = [
        ...data.cats,
        { ...data.cats[3], id: 'new-member', displayName: 'New member', mentionPatterns: ['@new'] },
      ];
      push();
      await w.__settled();
      input = w.document.getElementById('chat-input');
      expect(w.eval('VM.chatPop().mentions').some((item: { name: string }) => item.name === 'New member')).toBe(true);
      expect(w.eval('VM.runtimeConnection()')).toEqual(w.eval('VM.chatPage().connection'));
      expect(w.eval('WHO_DATA.members()').some((member: { id: string }) => member.id === 'new-member')).toBe(true);
      expect(w.document.querySelector('[data-stream] > [data-mid="reply-1"]')).toBe(stream);
      input.value = '@nothing-matches';
      input.setSelectionRange(input.value.length, input.value.length);
      input.dispatchEvent(new w.Event('input', { bubbles: true }));
      await w.__settled();
      expect(w.document.querySelector('[data-pop="chat.pop"]').textContent).toContain('没有匹配的猫猫。');
      input = w.document.getElementById('chat-input');
      input.value = '';
      input.setSelectionRange(0, 0);
      input.dispatchEvent(new w.Event('input', { bubbles: true }));
      await w.__settled();
      expect(w.document.querySelector('[data-pop="chat.pop"]')).toBeNull();
      input = w.document.getElementById('chat-input');
      const plainRenders = w.mentionRenders;
      for (const char of 'hello world') {
        input.value += char;
        input.setSelectionRange(input.value.length, input.value.length);
        input.dispatchEvent(new w.Event('input', { bubbles: true }));
        await w.__settled();
      }
      expect(w.mentionRenders).toBeLessThanOrEqual(plainRenders + 1);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('loads the real QR src and retains it while the same authorization operation polls', async () => {
    const { dom, w, action, errors } = await boot();
    const field = {
      key: 'auth',
      label: 'Authorize',
      kind: 'operation',
      operation: 'login',
      actions: [
        { id: 'qr', label: 'QR', render: 'button', resultRender: 'img', next: 'poll' },
        { id: 'poll', label: 'Wait', render: 'polling', timeout: 60 },
      ],
    };
    action.mockImplementation(async (name, args) =>
      args.action === 'qr'
        ? { ok: true, render: 'img', data: { url: 'data:image/png;base64,b3duZXI=' }, label: 'Scan owner code' }
        : { ok: true, render: 'polling', data: { status: 'pending' } },
    );
    w.qrField = field;
    try {
      w.eval(
        "pcfModel('qr-owner',{plugin:'dev.owner',fields:[qrField],refresh:function(){return Promise.resolve();}})",
      );
      await w.eval("pcfRun('qr-owner',qrField,'qr')");
      expect(w.eval("pcfOpVM('qr-owner',qrField).last.data.url")).toBe('data:image/png;base64,b3duZXI=');
      await new Promise((resolve) => setTimeout(resolve, 1600));
      expect(w.eval("pcfOpVM('qr-owner',qrField).last.data.url")).toBe('data:image/png;base64,b3duZXI=');
      expect(action.mock.calls.filter(([name]) => name === 'pluginOperation')).toHaveLength(2);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('renders canonical sidebar groups and keeps organize drafts on owner rejection before submitting the original snapshot', async () => {
    const project = {
      sidebarOwner: {
        classification: { phase: 'idle', suggestions: [], newLabels: [], error: '' },
        preferences: {
          groups: [
            { id: 'attention_owner', name: 'Owner group', threadIds: ['pdl-test', 'other'] },
            // a group this change does not touch is not part of the snapshot the owner compares
            { id: 'attention_unrelated', name: 'Unrelated group', threadIds: ['third', 'fourth'] },
          ],
          aliases: {},
          open: {},
        },
        labels: [],
        runningThreadIds: [],
      },
    };
    const { dom, w, action, errors } = await boot(
      undefined,
      (data) => {
        data.threads.push({ ...data.threads[0], id: 'other', title: 'Other owner thread' });
        data.threads.push({ ...data.threads[0], id: 'third', title: 'Third thread' });
        data.threads.push({ ...data.threads[0], id: 'fourth', title: 'Fourth thread' });
      },
      undefined,
      project,
    );
    try {
      expect(w.document.querySelector('[data-sec="grp:attention_owner"]')?.textContent).toContain('Owner group');
      await w.eval('A.cafeAutoClassify()');
      expect(w.eval('VM.chatModal().view')).toBe('modal.classify');
      expect(action).toHaveBeenLastCalledWith('clSuggest', { ids: '' }, undefined);
      expect(action.mock.calls.filter(([name]) => name === 'sidebarLabels' || name === 'sidebarGroupWrite')).toEqual(
        [],
      );
      w.eval('CS.modal=null;render(true)');
      declaredMenu(w, 'modal', '[data-sec="grp:attention_owner"] ');
      w.document.querySelector('[data-pop="menu"] [data-v="org"]').click();
      await w.__settled();
      expect(w.eval('VM.chatModal().view')).toBe('modal.org');
      expect(w.document.querySelector('[data-pop="chat.modal"]')?.textContent).toContain('Other owner thread');
      w.document.querySelector('[data-pop="chat.modal"] [data-act="pick"][data-id="pdl-test"]').click();
      action.mockImplementationOnce(async () => {
        throw new Error('Group changed on owner');
      });
      await w.eval('FORMS.cafeModal()');
      await w.__settled();
      expect(w.eval('CS.modal.sel')).toEqual({ 'pdl-test': true });
      expect(w.document.querySelector('[data-pop="chat.modal"]')?.textContent).toContain('Group changed on owner');
      action.mockImplementationOnce(async () => undefined);
      await w.eval('FORMS.cafeModal()');
      await w.__settled();
      expect(action).toHaveBeenLastCalledWith('sidebarGroupWrite', {
        value: JSON.stringify({
          action: 'organize',
          threadIds: ['pdl-test'],
          expectedGroups: [{ id: 'attention_owner', threadIds: ['pdl-test', 'other'] }],
          groupId: 'attention_owner',
        }),
      });
      expect(w.eval('CS.modal')).toBeNull();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('renders native update state in the declared system section and waits for the install owner', async () => {
    const prompt = { kind: 'ready-to-install', version: '1.3.0' };
    const project = {
      desktopAvailable: true,
      desktopUpdateState: { load: '', prompt, progress: null, settings: { autoCheck: true } },
      desktopSystem: {
        load: '',
        app: { desktop: true, version: '1.2.0' },
        desktopAuto: true,
        update: {
          version: '1.3.0',
          state: '',
          canDownload: false,
          canInstall: true,
          sections: { progress: false },
          progress: [],
        },
      },
    };
    const { dom, w, action, errors } = await boot(undefined, undefined, undefined, project);
    action.mockImplementation(async (name) =>
      name === 'pushClientRead'
        ? { isSupported: false, permission: 'unsupported', isSubscribed: false, worker: 'unsupported' }
        : undefined,
    );
    try {
      w.eval("go('system')");
      await w.__settled();
      expect(w.document.getElementById('sys-update')?.textContent).toContain('1.2.0');
      await w.eval("A.desktopUpdate({op:'check'})");
      expect(action).toHaveBeenLastCalledWith('desktop:check', {}, undefined);
      await w.eval("A.toggle({path:'s.desktopUpdate.settings.autoCheck'})");
      expect(action).toHaveBeenLastCalledWith('desktop:autoCheck', { autoCheck: false }, undefined);
      w.eval("A.desktopUpdate({op:'install'})");
      expect(action).not.toHaveBeenCalledWith('desktop:action', expect.anything());
      action.mockImplementationOnce(async () => {
        throw new Error('native owner refused install');
      });
      await w.eval('dialogSubmit(S.dialog)');
      expect(w.document.querySelector('.dialog')?.textContent).toContain('native owner refused install');
      await w.eval('dialogSubmit(S.dialog)');
      await w.__settled();
      expect(action).toHaveBeenLastCalledWith('desktop:action', { action: 'install', version: '1.3.0' });
      expect(w.document.querySelector('.dialog')).toBeNull();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('renders one expandable paired tool row from existing details and metadata, actual group icons and live following', async () => {
    const { dom, w, errors } = await boot(undefined, (data, ui) => {
      ui.execOpen['reply-1'] = true;
      Object.assign(data.messages[1], {
        isStreaming: true,
        thinking: 'Owner thought',
        toolEvents: [
          {
            id: 'use',
            type: 'tool_use',
            toolUseId: 'native',
            executionRef: 'turn',
            toolName: 'read_file',
            label: 'Read source',
            detail: '{"path":"src/owner.ts"}',
            timestamp: 1,
          },
          {
            id: 'result',
            type: 'tool_result',
            toolUseId: 'native',
            executionRef: 'turn',
            label: 'Result',
            detail: '<script>literal owner output</script>',
            resultMeta: 'Owner metadata',
            status: 'error',
            timestamp: 2,
          },
        ],
      });
    });
    try {
      const rows = [...w.document.querySelectorAll('.lr')].filter((row) =>
        row.querySelector('.lr-head')?.textContent.includes('read_file'),
      );
      expect(rows).toHaveLength(1);
      rows[0].querySelector('.lr-head').click();
      await w.__settled();
      expect(w.document.querySelector('[data-mid="reply-1"]').textContent).toContain('src/owner.ts');
      const record = w.document.querySelector('[data-mid="reply-1"]');
      expect(record.textContent).toContain('Owner metadata');
      expect(record.textContent).toContain('<script>literal owner output</script>');
      expect(record.querySelector('script')).toBeNull();
      const parts = w.eval(
        'chatMessageVM(chatRead("chatStream").items.find(function(m){return m.mid==="reply-1";})).exec.groups[2].items[0].details',
      );
      expect(parts.map((p: { source: { part: string } }) => p.source.part)).toEqual([
        'call',
        'input',
        'result',
        'meta',
      ]);
      expect(parts[2].source).toMatchObject({
        kind: 'cli_output',
        toolUseId: 'native',
        executionRef: 'turn',
        part: 'result',
      });
      expect(record.querySelector('.stick-end')).not.toBeNull();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('uses the shared recent-work view below component-owned recent tabs and opens command details in exec', async () => {
    const source = {
      home: fixtureHomeSource(),
      recentWorks: {
        projectId: '/project',
        load: '',
        artifacts: [
          {
            navigationId: 'owner-work',
            name: 'Recent owner work',
            type: 'file',
            catId: 'codex',
            createdAt: 1,
            threadTitle: 'Source',
          },
        ],
      },
    };
    const { dom, w, action, errors } = await boot(undefined, undefined, undefined, {}, undefined, {}, source);
    try {
      w.eval("ENGINE_PARTS.openTab('panel','home')");
      await w.__settled();
      expect(w.document.querySelector('.panel-body').textContent).toContain('Recent owner work');
      expect(w.document.querySelector('.panel-body').textContent).toContain('本对话');
      expect(w.eval('REGION_TABS.panel.order')).toBeUndefined();
      w.eval("ENGINE_PARTS.tabPin('panel','preview')");
      expect(w.eval("rtItemPinned('panel','preview')")).toBe(true);
      expect(JSON.parse(w.localStorage.getItem('clowder-proto3:rtMenu')).panel.pins).toContain('preview');
      await w.eval("A.execOpen({k:'managed'})");
      await w.__settled();
      expect(w.eval("rtCur('panel')")).toBe('exec');
      expect(w.eval("navArg('sub', navTabKey('panel','exec'))")).toBe('task:managed');
      expect(action).toHaveBeenCalledWith('homeExecOpen', { k: 'managed' }, undefined);
      // The task homeExecOpen chose is the page: the host is not asked to open a run for it.
      expect(action.mock.calls.filter(([name]) => name === 'execOpen')).toEqual([]);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('loads a src-only plugin workbench tool from its declared entry metadata without a route or another painter', async () => {
    const plugin = {
      pluginId: 'dev.pdl-tool',
      displayName: 'Plugin Tool',
      icon: 'code',
      artifact: 'installed',
      intent: 'enabled',
      actions: {},
      source: { kind: 'local-archive' },
    };
    const fragment = {
      id: 'pdl-tool',
      inserts: [
        {
          id: 'srcTool',
          anchor: 'panel.tools',
          at: 'inside',
          node: { title: 'Source tool', icon: 'code', group: 'code', open: { node: 'test.toolFrame' } },
        },
      ],
      views: { 'test.toolFrame': { type: 'frame', src: 'https://tool.test/client/' } },
    };
    const { dom, w, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
      const original = port.get;
      port.get = async (path, params) =>
        path === '/api/plugin-manager/plugins'
          ? { plugins: [plugin] }
          : path === '/api/plugin-manager/pdl/' + plugin.pluginId + '/index'
            ? { fragment }
            : original(path, params);
    });
    try {
      expect(w.eval('PANEL_VIEWS["test.toolFrame"].slice(0,2)')).toMatchObject(['Source tool', 'code']);
      w.eval("ENGINE_PARTS.openTab('panel','test.toolFrame')");
      await w.__settled();
      expect(w.document.querySelector('iframe[src="https://tool.test/client/"]')).not.toBeNull();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('opens a later healthy plugin while one index is pending and retries only the failed entry', async () => {
    const fourth = Promise.withResolvers<void>();
    const prefix = '/api/plugin-manager/pdl/';
    const plugins = Array.from({ length: 22 }, (_, index) => ({
      pluginId: 'dev.pdl-slot-' + String(index + 1).padStart(2, '0'),
      displayName: 'Synthetic plugin ' + (index + 1),
      packageDigest: 'fixture-' + index,
      artifact: 'installed',
      intent: 'enabled',
      config: 'ready',
      actions: {},
      source: { kind: 'local-archive' },
    }));
    const ids = plugins.map(({ pluginId }) => pluginId);
    const fourthId = ids[3]!;
    const lastId = ids[21]!;
    const withPdl = new Set([ids[0], ids[1], fourthId, ids[13], ids[18], lastId]);
    const reads: string[] = [];
    const subtrees: string[] = [];
    let active = 0;
    let peak = 0;
    const { dom, w, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
      const original = port.get;
      port.get = async (path, params) => {
        if (path === '/api/plugin-manager/plugins') return { plugins };
        if (path.startsWith(prefix) && path.endsWith('/index')) {
          const id = path.slice(prefix.length, -'/index'.length);
          reads.push(id);
          peak = Math.max(peak, ++active);
          try {
            if (id === fourthId && reads.filter((read) => read === id).length === 1) await fourth.promise;
            if (!withPdl.has(id)) return { fragment: null };
            return {
              fragment: {
                id,
                inserts: [
                  {
                    id: 'entry',
                    anchor: 'rail.top',
                    at: 'inside',
                    node: {
                      title: id,
                      icon: 'box',
                      open: { node: id + '.view' },
                    },
                  },
                ],
                views: { [id + '.view']: { type: 'frame', route: id, src: 'https://plugin.test/' + id } },
              },
            };
          } finally {
            active--;
          }
        }
        if (path.startsWith(prefix)) {
          subtrees.push(path.slice(prefix.length));
          return {};
        }
        if (path.startsWith('/api/plugin-manager/plugins/')) {
          return { plugin: { ...plugins[3], configFields: [], capabilities: [] } };
        }
        return original(path, params);
      };
    });
    const entry = (id: string) => w.document.querySelector('[data-entry="plugin:' + id + '/entry"]');
    try {
      await vi.waitFor(() => expect(entry(lastId)).not.toBeNull());
      expect(reads).toHaveLength(22);
      expect(peak).toBe(2);
      expect(active).toBe(1);
      expect(entry(fourthId)).toBeNull();
      (entry(lastId) as HTMLElement).click();
      await vi.waitFor(() =>
        expect(w.document.querySelector('iframe[src="https://plugin.test/' + lastId + '"]')).not.toBeNull(),
      );
      expect(subtrees).toContain(lastId);
      expect(active).toBe(1);

      fourth.reject(new Error('synthetic archive failure'));
      w.eval("go('extItem-" + fourthId + "')");
      await vi.waitFor(() => {
        expect(w.document.querySelector('[data-act="pluginPdlRetry"]')).not.toBeNull();
      });
      const retry = w.document.querySelector('[data-act="pluginPdlRetry"]') as HTMLElement;
      retry.click();
      await vi.waitFor(() => expect(entry(fourthId)).not.toBeNull());
      expect(reads.slice(22)).toEqual([fourthId]);
      expect(entry(lastId)).not.toBeNull();
      expect(w.eval('PDL_PLUGINS.slice()')).toEqual(ids.filter((id) => withPdl.has(id)));
      expect(errors).not.toHaveBeenCalled();
    } finally {
      fourth.resolve();
      dom.window.close();
    }
  });
  it.each([
    ['sys:1', 'waiting'],
    ['sys:1', 'elsewhere'],
    ['sys:1', 'returned'],
    ['pkg:test-overlay', 'waiting'],
    ['pkg:test-overlay', 'elsewhere'],
    ['pkg:test-overlay', 'returned'],
  ])('handles a deferred plugin deep link in %s (navigation: %s)', async (theme, navigation) => {
    const inventory = Promise.withResolvers<void>();
    const indexRequested = vi.fn();
    const index = Promise.withResolvers<void>();
    const plugin = {
      pluginId: 'dev.pdl-late',
      displayName: 'Late plugin',
      packageDigest: 'fixture-deep-link',
      artifact: 'installed',
      intent: 'enabled',
      actions: {},
      source: { kind: 'local-archive' },
    };
    const { dom, w, errors } = await boot(
      undefined,
      undefined,
      async () => '',
      {},
      (port) => {
        const original = port.get;
        port.get = async (path, params) => {
          if (path === '/api/config/console-themes') return { themes: { active: theme, customs: [] } };
          if (path === '/api/plugin-manager/plugins') {
            await inventory.promise;
            return { plugins: [plugin] };
          }
          if (path === '/api/plugin-manager/pdl/dev.pdl-late/index') {
            indexRequested();
            await index.promise;
            return {
              fragment: {
                id: 'late-plugin',
                inserts: [
                  {
                    id: 'late-entry',
                    anchor: 'rail.top',
                    at: 'inside',
                    node: { title: 'Late plugin', icon: 'box', open: { node: 'late.frame' } },
                  },
                ],
                views: { 'late.frame': { type: 'frame', route: 'plug-dev.pdl-late', src: 'https://plugin.test/late' } },
              },
            };
          }
          return original(path, params);
        };
      },
      {},
      {},
      '#plug-dev.pdl-late',
    );
    try {
      expect(w.document.querySelector('iframe[src="https://plugin.test/late"]')).toBeNull();
      expect(w.eval('PACK_LOADED')).toBe(theme === 'pkg:test-overlay' ? 'test-overlay' : null);
      const fallbackHash = w.location.hash;
      expect(fallbackHash).toBe('#chat-pdl-test');
      if (navigation !== 'waiting') {
        w.eval("go('members')");
        expect(w.location.hash).not.toBe(fallbackHash);
      }
      if (navigation === 'returned') {
        w.eval("go('chat')");
        expect(w.location.hash).toBe(fallbackHash);
      }
      const chosenHash = w.location.hash;
      inventory.resolve();
      await vi.waitFor(() => expect(indexRequested).toHaveBeenCalledOnce(), { timeout: 10_000 });
      expect(w.document.querySelector('iframe[src="https://plugin.test/late"]')).toBeNull();
      index.resolve();
      await vi.waitFor(() => expect(w.eval("PDL_PLUGINS.includes('dev.pdl-late')")).toBe(true));
      await w.__settled();
      if (navigation !== 'waiting') {
        expect(w.location.hash).toBe(chosenHash);
        expect(w.document.querySelector('iframe[src="https://plugin.test/late"]')).toBeNull();
      } else {
        expect(w.location.hash).toBe('#plug-dev.pdl-late');
        expect(w.document.querySelector('iframe[src="https://plugin.test/late"]')).not.toBeNull();
      }
      expect(errors).not.toHaveBeenCalled();
    } finally {
      inventory.resolve();
      index.resolve();
      dom.window.close();
    }
  });
  it('opens a declared plugin frame from a route and reads its declared request', async () => {
    const pluginId = 'dev.frame-projection';
    const route = 'frame-projection';
    const view = { type: 'frame', route, src: { request: 'document' } };
    const { dom, w, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
      const original = port.get;
      port.get = async (path, params) => {
        if (path === '/api/plugin-manager/plugins')
          return {
            plugins: [{ pluginId, displayName: 'Projection', artifact: 'installed', intent: 'enabled', actions: {} }],
          };
        if (path === `/api/plugin-manager/pdl/${pluginId}/index`)
          return { fragment: { views: { 'projection.frame': view } } };
        if (path === `/api/plugin-manager/pdl/${pluginId}`)
          return { views: { 'projection.frame': view }, requests: { document: { path: 'document' } } };
        if (path === `/api/plugins/${pluginId}/document`) return { html: '<p>Declared projection</p>' };
        return original(path, params);
      };
    });
    try {
      await vi.waitFor(() => expect(w.eval("!!PDL_VIEWS['projection.frame']")).toBe(true));
      w.eval(`go('${route}')`);
      const lookup = () => w.document.querySelector('iframe[data-frame-key="projection.frame"]');
      await vi.waitFor(() => expect(lookup()?.getAttribute('srcdoc') ?? '').toContain('<p>Declared projection</p>'));
      const frame = lookup();
      expect(frame?.getAttribute('src')).toBeNull();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });

  it('re-registers a plugin package when it is updated and removes it when it is uninstalled', async () => {
    const plugin = {
      pluginId: 'dev.pdl-tool',
      displayName: 'Plugin Tool',
      icon: 'code',
      artifact: 'installed',
      intent: 'enabled',
      actions: {},
      source: { kind: 'local-archive' },
    };
    const declared = (title: string) => ({
      id: 'pdl-tool',
      inserts: [
        {
          id: 'srcTool',
          anchor: 'panel.tools',
          at: 'inside',
          node: { title, icon: 'code', group: 'code', open: { node: 'test.toolFrame' } },
        },
      ],
      views: { 'test.toolFrame': { type: 'frame', src: 'https://tool.test/client/' } },
    });
    let revision = 'first-digest';
    let installed: Record<string, object> = { [plugin.pluginId]: declared('Source tool') };
    const { dom, w, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
      const original = port.get;
      port.get = async (path, params) =>
        path === '/api/plugin-manager/plugins'
          ? { plugins: Object.keys(installed).length ? [{ ...plugin, packageDigest: revision }] : [] }
          : path === '/api/plugin-manager/pdl/' + plugin.pluginId + '/index'
            ? { fragment: installed[plugin.pluginId] ?? null }
            : original(path, params);
    });
    const reread = async () => {
      w.clowderChat.emit('cat-cafe:plugin-operation-changed', {});
      await w.__settled();
    };
    try {
      expect(w.eval("pdlEntry('plugin:dev.pdl-tool/srcTool').title")).toBe('Source tool');
      revision = 'second-digest';
      installed = { [plugin.pluginId]: declared('Renamed tool') };
      await reread();
      expect(w.eval("pdlEntry('plugin:dev.pdl-tool/srcTool').title")).toBe('Renamed tool');
      expect(w.eval("PDL_PLUGINS.filter(function (k) { return k === 'dev.pdl-tool'; }).length")).toBe(1);
      installed = {};
      await reread();
      expect(
        w.eval(
          "[pdlEntry('plugin:dev.pdl-tool/srcTool'), PDL_VIEWS['test.toolFrame'], PDL_PLUGINS.indexOf('dev.pdl-tool')]",
        ),
      ).toEqual([null, undefined, -1]);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('rebuilds the layout once for a batch of plugin removals and retains live anchors', async () => {
    const entries = ['first', 'second', 'third'].map((id) => ({
      pluginId: 'dev.' + id,
      displayName: id,
      artifact: 'installed',
      intent: 'enabled',
      actions: {},
      source: { kind: 'local-archive' },
    }));
    let installed = entries;
    const { dom, w, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
      const original = port.get;
      port.get = async (path, params) => {
        if (path === '/api/plugin-manager/plugins') return { plugins: installed };
        const match = /^\/api\/plugin-manager\/pdl\/dev\.(\w+)\/index$/.exec(path);
        if (!match) return original(path, params);
        const node = { title: match[1], icon: 'code', open: { node: 'fixture.panel' } };
        return { fragment: { id: match[1], inserts: [{ id: 'tool', anchor: 'panel.tools', at: 'inside', node }] } };
      };
    });
    const present = () => entries.map(({ pluginId }) => w.eval(`!!pdlEntry("plugin:${pluginId}/tool")`));
    try {
      expect(present()).toEqual([true, true, true]);
      const syncs = vi.spyOn(w.eval('globalThis'), 'pdlTreeChanged');
      installed = entries.slice(1, 2);
      w.clowderChat.emit('cat-cafe:plugin-operation-changed', {});
      await w.__settled();
      expect(present()).toEqual([false, true, false]);
      expect(syncs).toHaveBeenCalledTimes(1);
      installed = entries;
      w.clowderChat.emit('cat-cafe:plugin-operation-changed', {});
      await w.__settled();
      expect(present()).toEqual([true, true, true]);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('inserts a plugin node next to a public leaf of the theme and lists an insert that found no anchor', async () => {
    const plugin = {
      pluginId: 'dev.pdl-insert',
      displayName: 'Insert',
      icon: 'code',
      artifact: 'installed',
      intent: 'enabled',
      actions: {},
      source: { kind: 'local-archive' },
    };
    const button = { type: 'button', iconOnly: true, icon: 'plus', label: 'Insert', act: 'toast', args: { t: 'x' } };
    const fragment = {
      id: 'pdl-insert',
      inserts: [
        { id: 'beside-send', anchor: 'bar.send', at: 'before', node: button },
        ...Array.from({ length: 5 }, (_, i) => ({ id: 'action-' + i, anchor: 'bar.send', at: 'after', node: button })),
        {
          id: 'dependent',
          anchor: 'missing',
          fallback: { anchor: 'plugin:dev.pdl-insert/beside-send', at: 'before' },
          node: button,
        },
        { id: 'nowhere', anchor: 'no.such.leaf', at: 'after', node: button },
      ],
    };
    const { dom, w, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
      const original = port.get;
      port.get = async (path, params) =>
        path === '/api/plugin-manager/plugins'
          ? { plugins: [plugin] }
          : path === '/api/plugin-manager/pdl/' + plugin.pluginId + '/index'
            ? { fragment }
            : original(path, params);
    });
    try {
      expect(
        w.eval(
          "(function () { var e = pdlAnchorFind(pdlTreeIndex(), { anchor: 'bar.send' })[0], i = e.list.indexOf(e.node); return e.list[i - 1].ins; })()",
        ),
      ).toBe('plugin:dev.pdl-insert/beside-send');
      // Independent actions can reuse the same theme traversal. A later action can still target an inserted node.
      expect(
        w.eval(`(() => {
          const index = pdlTreeIndex;
          let scans = 0;
          pdlTreeIndex = (...args) => { if (!args.length) scans++; return index(...args); };
          try { pdlInsertsApply(); } finally { pdlTreeIndex = index; }
          return scans;
        })()`),
      ).toBeLessThanOrEqual(3);
      expect(
        w.eval(`(() => {
          const e = pdlAnchorFind(pdlTreeIndex(), { anchor: 'bar.send' })[0];
          return e.list[e.list.indexOf(e.node) - 2].ins;
        })()`),
      ).toBe('plugin:dev.pdl-insert/dependent');
      expect(w.eval('JSON.stringify(PDL_INSERT_SKIPS["dev.pdl-insert"])')).toBe(
        JSON.stringify([{ id: 'nowhere', anchor: 'no.such.leaf', reason: 'missing' }]),
      );
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('skips unrelated plugin anchor names while preserving literals, registry ids and with conditions', async () => {
    const { dom, w } = await boot();
    try {
      expect(
        w.eval(`(() => {
          const tree = pdlTreeIndex({ kids: [
            { key: 'target', kids: [{ act: 'child' }] }, { id: 'target' }, { act: 'target' },
            { key: '@value', act: '$action' }
          ] });
          tree[0].rid = 'target';
          const names = pdlEName;
          let misses = 0;
          pdlEName = e => { misses++; return names(e); };
          try { pdlAnchorFind(pdlTreeIndex(), { anchor: 'no.such.leaf' }); } finally { pdlEName = names; }
          return [
            pdlAnchorFind(tree, { anchor: 'target' }).length,
            pdlAnchorFind(tree, { anchor: 'target', with: [{ anchors: ['child'], direction: 'down' }] }).length,
            pdlAnchorFind(tree, { anchor: '@value' }).length, pdlAnchorFind(tree, { anchor: '$action' }).length,
            misses
          ];
        })()`),
      ).toEqual([4, 1, 0, 0, 0]);
    } finally {
      dom.window.close();
    }
  });
  it.each(['enabled', 'disabled', 'uninstalled'])('keeps the official Memory sidebar safe when %s', async (state) => {
    const plugin = {
      pluginId: 'official.memory',
      displayName: 'Memory',
      artifact: 'installed',
      intent: state === 'enabled' ? 'enabled' : 'disabled',
      actions: {},
      source: { kind: 'catalog' },
    };
    const fragment = {
      inserts: [
        {
          id: 'workbench',
          anchor: 'nav.cafe',
          at: 'inside',
          part: 'kids',
          after: 'memory',
          node: { title: 'Memory Plugin', icon: 'puzzle', open: { page: 'memoryPlugin' } },
        },
      ],
    };
    const owners = ownerData();
    let workbenchLoads = 0;
    const { dom, w, errors } = await boot(
      undefined,
      undefined,
      undefined,
      {},
      (port) => {
        const original = port.get;
        port.get = async (path, params) => {
          if (path === '/api/plugin-manager/plugins') return { plugins: state === 'uninstalled' ? [] : [plugin] };
          if (path === '/api/plugin-manager/pdl/' + plugin.pluginId + '/index') {
            workbenchLoads++;
            return { fragment };
          }
          return original(path, params);
        };
      },
      {},
      owners,
    );
    try {
      const conversationHash = w.location.hash;
      const sidebar = w.document.querySelector('[data-slot="nav.cafe"]');
      const memoryEntry = sidebar.querySelector('[data-act="open"][data-entry="memory"]');
      const pluginEntry = w.document.querySelector(
        '[data-slot="nav.cafe"] [data-act="open"][data-entry="plugin:official.memory/workbench"]',
      );
      if (state !== 'enabled') {
        expect(memoryEntry).not.toBeNull();
        memoryEntry.click();
        await w.__settled();
        expect(w.location.hash).toBe(conversationHash);
        expect(w.document.querySelector('[data-lc="panel/mem"] [data-view="cafe.memory"]')).not.toBeNull();
        expect(pluginEntry).toBeNull();
        expect(workbenchLoads).toBe(0);
        expect(w.location.hash).toBe(conversationHash);
        expect(errors).not.toHaveBeenCalled();
        return;
      }
      expect(memoryEntry).toBeNull();
      expect(workbenchLoads).toBe(1);
      expect(pluginEntry).not.toBeNull();
      pluginEntry.click();
      await w.__settled();
      expect(w.location.hash).toBe('#memoryPlugin');
      expect(w.document.querySelector('[data-view="cafe.memory"]')).not.toBeNull();
      expect(w.document.querySelector('[data-view="page.ext"]')).toBeNull();
      expect(w.eval("routeSpace('memoryPlugin')")).toBe('cafe');
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it.each(['sys:1', 'pkg:v2'])('shows unpublished Taste on the default theme for theme selection %s', async (theme) => {
    const owners = ownerData();
    owners.memory.reads.taste = {
      data: { entries: [], readStatus: 'ready', publicationStatus: 'not_published' },
      loading: false,
      error: false,
    } as never;
    const { dom, w } = await boot(
      undefined,
      undefined,
      undefined,
      {},
      (port) => {
        const get = port.get;
        port.get = async (path, params) => {
          if (path === '/api/config/console-themes') return { themes: { active: theme, customs: [] } };
          if (path === '/api/accounts') return { providers: [] };
          if (path.startsWith('/api/accounts/')) return { selection: { members: [] } };
          return get(path, params);
        };
      },
      {},
      owners,
    );
    try {
      w.eval('go("memory")');
      await w.__settled();
      expect(w.eval('PACK_LOADED')).toBeNull();
      const page = w.document.querySelector('[data-view="cafe.memory"]') ?? w.document.body;
      expect(page?.textContent).toContain('还没有已发布的偏好。');
      expect(page?.querySelector('[data-act="cafeMemRetry"]')).toBeNull();
    } finally {
      dom.window.close();
    }
  });
  it('keeps a Taste outage distinct from an event read failure', async () => {
    const owners = ownerData();
    owners.memory.reads.taste = { data: null, loading: false, error: true };
    const { dom, w } = await boot(undefined, undefined, undefined, {}, undefined, {}, owners);
    try {
      w.eval('go("memory")');
      await w.__settled();
      const page = w.document.querySelector('[data-view="cafe.memory"]');
      expect(page?.textContent).toContain('暂时读不到。');
      expect(page?.textContent).not.toContain('暂时读不到事件。');
    } finally {
      dom.window.close();
    }
  });
  it('keeps a profile opening edit in the declared dialog until its actual writer succeeds and shows its rejection there', async () => {
    let finish!: () => void;
    const project = {
      cafeMemory: {
        detail: {
          profile: {
            openingReference: {
              asOf: '2026-11-03',
              excerpts: [{ kind: 'relationship', text: 'Original', source: { threadId: 't', messageId: 'm' } }],
            },
          },
        },
      },
    };
    const { dom, w, action, errors } = await boot(undefined, undefined, undefined, project);
    try {
      w.eval("A.cafeMemAct({op:'opening',id:'profile-one',expectedRevision:'rev-1'})");
      action.mockImplementationOnce(async () => {
        throw new Error('owner revision rejected');
      });
      await w.eval('dialogSubmit(S.dialog)');
      expect(w.document.querySelector('.dialog')?.textContent).toContain('owner revision rejected');
      expect(w.document.getElementById('memory-excerpt0')?.value).toBe('Original');
      action.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      const saving = w.eval('dialogSubmit(S.dialog)');
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      expect(w.eval('S.dialog')).toBeNull(); // closed while its owner works; the trigger shows progress
      expect(action).toHaveBeenLastCalledWith('profileOpening', {
        op: 'edit',
        id: 'profile-one',
        expectedRevision: 'rev-1',
        asOf: '2026-11-03',
        texts: ['Original'],
      });
      finish();
      await saving;
      await w.__settled();
      expect(w.document.querySelector('.dialog')).toBeNull();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('uses declared member rows, subset order, one owner color and template dropdown with account-owned Codex credentials', async () => {
    const metadata = {
      accounts: [{ id: 'oauth-one', displayName: 'Codex Account', authType: 'oauth', models: [] }],
      templates: [{ id: 'maine', name: 'Maine' }],
      blank: initialState(),
      codex: { sandboxMode: 'workspace-write', approvalPolicy: 'on-request', authMode: 'api_key' },
      strategies: [],
      runtimes: [],
      libraries: [],
      clients: CLIENT_OPTIONS.map((client) => ({
        id: client.value,
        label: client.label,
        carriers: carrierOptionsForClient(client.value).map((row) => [row.value, row.label]),
        accounts: ['oauth-one'],
      })),
    };
    const { dom, w, action, errors } = await boot(
      undefined,
      (data) => {
        Object.assign(data.cats[0], {
          clientId: 'openai',
          carrier: 'app_server',
          name: 'Codex',
          nickname: 'C',
          roleDescription: 'Code',
          personality: '',
          accountRef: 'oauth-one',
          configurationRevision: 'rev-1',
        });
        Object.assign(data.me, {
          name: 'Owner',
          aliases: ['Owner'],
          nickname: 'Partner',
          mentionPatterns: ['@owner', '@partner'],
          avatar: '/avatars/owner.png',
          color: { primary: '#527b99', secondary: '#abcdef' },
        });
      },
      undefined,
      {},
      (port) => {
        const previous = port.action;
        port.action = async (name, args, element) =>
          name === 'membersRead' ? metadata : name === 'memberSave' ? { id: 'codex' } : previous(name, args, element);
      },
    );
    try {
      w.eval("go('members')");
      await vi.waitFor(() => expect(w.document.querySelector('[data-order-act="umOrder"]')).not.toBeNull());
      await w.eval("A.umOrder({keys:['codex']})");
      expect(action).toHaveBeenCalledWith('umOrder', { keys: ['codex'] }, undefined);
      expect(w.eval('WHO_DATA.me()')).toMatchObject({
        color: { primary: '#527b99', secondary: '#abcdef' },
        avatar: '/avatars/owner.png',
      });
      expect(w.eval("whoInfo({kind:'user',userId:'owner'}).color")).toBe(
        w.eval("'oklch(from var(--name-1) l c ' + senderHue('#527b99') + ')'"),
      );
      w.eval('A.ownerOpen()');
      expect(w.document.querySelectorAll('.dialog .color-wrap')).toHaveLength(1);
      w.eval("A.chipAdd({for:'ow-alias',kind:'',v:'Second'}); A.chipDel({for:'ow-alias',v:'Owner'});");
      await w.eval('S.dialog.on()');
      const saved = JSON.parse(action.mock.calls.find(([name]) => name === 'ownerSave')![1].value);
      expect(saved).toEqual({
        name: 'Owner',
        aliases: ['Second'],
        mentionPatterns: ['@owner', '@partner'],
        avatar: '/avatars/owner.png',
        color: { primary: '#527b99', secondary: '#abcdef' },
      });
      w.eval("S.dialog.fields.find(f => f.id === 'ow-nickname').value='New partner'");
      await w.eval('S.dialog.on()');
      expect(JSON.parse(action.mock.calls.filter(([name]) => name === 'ownerSave').at(-1)![1].value).nickname).toBe(
        'New partner',
      );
      w.eval("S.dialog.fields.find(f => f.id === 'ow-nickname').value=''");
      await w.eval('S.dialog.on()');
      expect(
        JSON.parse(action.mock.calls.filter(([name]) => name === 'ownerSave').at(-1)![1].value).nickname,
      ).toBeNull();
      w.eval("S.dialog=null; go('member-codex')");
      await vi.waitFor(() => expect(w.document.getElementById('f-cxSandbox')).not.toBeNull());
      expect(w.document.getElementById('f-cxApproval')).not.toBeNull();
      expect(w.document.getElementById('f-cxCred')).toBeNull();
      expect(w.document.getElementById('f-authMode')).toBeNull();
      w.eval("go('memberNew')");
      await vi.waitFor(() => expect(w.document.getElementById('mn-tpl')).not.toBeNull());
      expect(w.eval('VM.memberNew().templates')).toEqual(metadata.templates);
      expect(w.document.querySelector('[data-act="pickAvatar"]')).toBeNull();
      await w.__settled();
      let uploaded!: (url: string) => void;
      action.mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            uploaded = resolve;
          }),
      );
      const upload = w.document.querySelector('#mform .ava-up input');
      Object.defineProperty(upload, 'files', { value: [new w.File(['avatar'], 'avatar.png', { type: 'image/png' })] });
      upload.dispatchEvent(new w.Event('change', { bubbles: true }));
      await vi.waitFor(() => expect(uploaded).toBeTypeOf('function'));
      w.eval("go('member-codex')");
      uploaded('/uploads/new-member-avatar.png');
      await w.__settled();
      expect(w.eval('VM.member().form.d.avatarPath')).toBe('');
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('keeps unknown agent identities from their own from name or id without borrowing another member', async () => {
    const { dom, w, errors } = await boot(undefined, (data) => {
      const source = data.messages.find((message) => message.type === 'assistant')!;
      source.catId = 'removed-member';
      source.from = Object.assign(
        { kind: 'agent' as const, catId: 'removed-member' },
        { name: 'Recorded member name' },
      );
    });
    try {
      expect(w.eval("whoInfo({kind:'agent',catId:'removed-member',name:'Recorded member name'}).name")).toBe(
        'Recorded member name',
      );
      expect(w.eval("whoInfo({kind:'agent',catId:'other-missing'}).name")).toBe('other-missing');
      expect(w.document.querySelector('[data-mid="reply-1"]')?.textContent).toContain('Recorded member name');
      expect(w.eval("WHO_DATA.member('codex','Old sender name').name")).toBe('Codex');
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('registers admitted plugin entries, placement and view or src spaces and refreshes enable intent from the owner', async () => {
    const plugin = {
      pluginId: 'dev.clowder.spaces',
      displayName: 'Spaces',
      icon: 'box',
      artifact: 'installed',
      intent: 'enabled',
      installedVersion: '1.0.0',
      availableVersion: null,
      lifecycleRevision: 4,
      source: { kind: 'local-archive' },
      actions: { setEnabled: true, uninstall: true },
    };
    const fragments = {
      [plugin.pluginId]: {
        id: 'spaces',
        inserts: ['client', 'view'].map((key) => ({
          id: key,
          anchor: 'rail.top',
          at: 'inside',
          node: {
            icon: 'box',
            title: key === 'client' ? 'Client space' : 'View space',
            open: { node: key === 'client' ? 'spaces.client' : 'spaces.body' },
          },
        })),
        views: {
          'spaces.client': {
            type: 'frame',
            route: 'plug-dev.clowder.spaces',
            src: 'https://client.test/?hostOrigin=https%3A%2F%2Fpdl.test',
          },
          'spaces.body': {
            route: 'plugin-view',
            // Plugins read host data only through the public host sources (E22), never a host view model.
            sources: { header: 'host:currentThread' },
            blocks: [{ type: 'text', text: 'Plugin-owned declaration' }],
          },
        },
      },
    };
    const writes: unknown[] = [];
    let digest = 'original-fixture';
    const { dom, w, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
      const original = port.get;
      port.get = async (path) =>
        path === '/api/plugin-manager/plugins'
          ? { plugins: [{ ...structuredClone(plugin), packageDigest: digest }] }
          : path === '/api/plugin-manager/pdl/' + plugin.pluginId + '/index'
            ? { fragment: structuredClone(fragments[plugin.pluginId]) }
            : path === '/api/plugin-manager/plugins/' + plugin.pluginId
              ? { plugin: { ...structuredClone(plugin), configFields: [], capabilities: [] } }
              : original(path);
      port.post = async (path, _params, body) => {
        writes.push({ path, body });
        plugin.intent = (body as { enabled: boolean }).enabled ? 'enabled' : 'disabled';
        plugin.lifecycleRevision++;
      };
    });
    try {
      expect(w.document.querySelector('[data-entry="plugin:dev.clowder.spaces/client"]')).not.toBeNull();
      w.document.querySelector('[data-entry="plugin:dev.clowder.spaces/client"]').click();
      await w.__settled();
      expect(w.document.querySelector('[data-view="page.plug"] iframe')?.getAttribute('src')).toContain(
        'https://client.test/',
      );
      expect(w.location.hash).toBe('#plug-dev.clowder.spaces');
      await w.eval("A.togglePlugin({k:'dev.clowder.spaces'})");
      await w.__settled();
      expect(w.document.querySelector('[data-entry="plugin:dev.clowder.spaces/client"]')).toBeNull();
      expect(w.document.querySelector('[data-view="page.plug"] iframe')).toBeNull();
      expect(writes[0]).toEqual({
        path: '/api/plugin-manager/plugins/dev.clowder.spaces/set-enabled',
        body: { enabled: false, expectedRevision: 4 },
      });
      digest = 'updated-fixture';
      fragments[plugin.pluginId]!.views['spaces.client'].src = 'https://new-client.test/';
      await w.eval("A.togglePlugin({k:'dev.clowder.spaces'})");
      w.eval("A.open({ref:'plugin:dev.clowder.spaces/view'})");
      await w.__settled();
      expect(w.document.querySelector('[data-view="spaces.body"]')?.textContent).toContain('Plugin-owned declaration');
      w.eval("go('plug-dev.clowder.spaces')");
      await w.__settled();
      expect(w.document.querySelector('[data-view="page.plug"] iframe')?.getAttribute('src')).toBe(
        'https://new-client.test/',
      );
      w.eval("go('extItem-dev.clowder.spaces')");
      await w.__settled();
      expect(w.document.querySelector('[data-view="page.ext"]')?.textContent).toContain('Spaces');
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('keeps appearance preferences in the local store and saves complete custom theme documents to the owner preferences', async () => {
    const { dom, w, action, port, errors } = await boot(undefined, undefined, undefined, {}, undefined, {
      tweaks: { theme: 'dark', compact: false },
      layout: 'two',
      'background-v1': { home: 'none', homeTr: 72, images: [] },
    });
    try {
      w.eval("A.open({page:'appearance'})");
      await w.__settled();
      expect(w.document.querySelector('[data-view="page.theme"]')).not.toBeNull();
      expect(w.eval('S.tweaks.theme')).toBe('dark');
      expect(w.eval('S.layout')).toBe('two');
      expect(w.eval('VM.themeBg().home')).toBe('none');
      w.eval("A.set({path:'s.tweaks.theme',v:'light'})");
      expect(JSON.parse(w.localStorage.getItem('clowder-proto3:tweaks')).theme).toBe('light');
      w.document.querySelector('[data-entity="style"][data-field="readSize"][data-v="17"]').click();
      await w.__settled();
      w.eval("themeValsEdit(S.tweaks.skin,function(v){v.light.accent='#527b99'});applyThemeVals()");
      const saves = (port.post as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([path]) => path === '/api/config/console-themes',
      );
      const themes = (
        saves.at(-1)?.[2] as {
          themes: {
            customs: { full: { style: { readSize: string }; tokens: { cream: { light: { accent: string } } } } }[];
          };
        }
      ).themes;
      expect(w.localStorage.getItem('clowder-proto3:pdl-themes-v1')).toBeNull();
      expect(themes.customs[0].full.style.readSize).toBe('17');
      expect(themes.customs[0].full.tokens.cream.light.accent).toBe('#527b99');
      w.eval("CHANGES.bgPick({target:{value:'bg.night'}}); INPUTS.bgOp({target:{value:'42'}})");
      w.document.querySelector('[data-input="bgOp"]').dispatchEvent(new w.Event('change', { bubbles: true }));
      expect(JSON.parse(w.localStorage.getItem('clowder-proto3:background-v1'))).toMatchObject({
        home: 'bg.night',
        homeTr: 58,
      });
      expect(action).not.toHaveBeenCalledWith('appearanceSave', expect.anything());
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('exposes retained per-thread background data for v2 while the default theme intentionally reads only the local global choice', async () => {
    const legacy = {
      threads: {
        'pdl-test': {
          kind: 'image',
          url: '/uploads/private.png',
          name: 'Private',
          placement: 'fill',
          opacity: { light: 0.1, dark: 0.1 },
          recommendedOpacity: { light: 0.1, dark: 0.1 },
        },
      },
    };
    const { dom, w, port, errors } = await boot(
      undefined,
      undefined,
      undefined,
      {},
      (port) => {
        const get = port.get;
        port.get = (path, params) =>
          path === '/api/config/chat-background' ? Promise.resolve(legacy) : get(path, params);
      },
      { 'background-v1': { home: 'none', homeTr: 72, images: [] } },
    );
    try {
      expect(w.eval('VM.chatBackgrounds()')).toBeNull();
      w.eval(
        'const backgroundConsumer=VM.chatStream; VM.chatStream=function(){VM.chatBackgrounds();return backgroundConsumer();};render(true);',
      );
      await w.__settled();
      expect(w.eval('VM.chatBackgrounds()')).toEqual(legacy);
      expect(w.eval('VM.themeBg().home')).toBe('none');
      expect(JSON.stringify(w.eval('bgState()'))).not.toContain('private.png');
      expect(port.post).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('keeps memory drill-down and confirmed forgetting in the declared side panel after the trigger expires', async () => {
    const project = {
      memoryState: { view: 'all', cat: 'profile' },
      memoryRecallSources: [],
      cafeMemory: { all: null, detail: { id: 'owner', title: 'Owner detail', fields: [], sections: {} } },
    };
    const { dom, w, action, errors } = await boot(undefined, undefined, undefined, project);
    try {
      w.eval(
        "pdlNodeSet('memory',{open:{page:'memory',node:'mem',anchor:'panel',as:'beside'}}); render(true); go('memory')",
      );
      await w.__settled();
      const main = w.eval('navTop(ctPages()).id');
      for (const family of ['profile', 'person', 'event', 'entity', 'taste', 'document']) {
        w.family = family;
        await w.eval(
          'ACT_FROM=document.querySelector(\'[data-lc="panel/mem"] [data-view="cafe.memory"]\'); var opened=A.memOpen({family:window.family,id:\'owner\'}); ACT_FROM=null; opened',
        );
        await w.__settled();
        expect(w.eval("navArg('detail','panel/mem')")).toEqual({ family, id: 'owner' });
        expect(w.eval('navTop(ctPages()).id')).toBe(main);
        expect(w.document.querySelector('[data-lc="panel/mem"] [data-view="cafe.memory"]')?.textContent).toContain(
          'Owner detail',
        );
        w.eval("navBack('panel/mem')");
      }
      await w.eval("A.memoryGroupOpen({target:'person',id:'owner'})");
      expect(w.eval("navArg('detail','panel/mem')")).toEqual({ family: 'person', id: 'owner' });
      w.eval(
        "ACT_FROM=document.querySelector('[data-lc=\"panel/mem\"] [data-view=\"cafe.memory\"]'); A.personForget({id:'owner',expectedRevision:'r1',requestId:'forget-owner'}); ACT_FROM=null",
      );
      const checkbox = w.document.querySelector('#dlg-ck') as HTMLInputElement;
      checkbox.checked = true;
      await w.eval('S.dialog.on()');
      expect(action).toHaveBeenCalledWith('personForget', expect.objectContaining({ id: 'owner', confirmed: true }));
      expect(w.eval("navDepth('panel/mem')")).toBe(1);
      expect(w.eval('navTop(ctPages()).id')).toBe(main);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('opens memory recall sources and chat cards in a closed declared side panel and preserves rejected reads', async () => {
    const { dom, w, action } = await boot();
    try {
      w.eval("pdlNodeSet('memory',{open:{page:'memory',node:'mem',anchor:'panel',as:'beside'}}); render(true)");
      const main = w.eval('navTop(ctPages()).id');
      action.mockImplementation(async (name) => (name === 'memoryOpen' ? false : undefined));
      await w.eval("A.memOpen({family:'person',id:'denied'})");
      expect(w.eval("navArg('detail','panel/mem')")).toBeUndefined();
      expect(w.eval("rtCur('panel')")).not.toBe('mem');
      action.mockImplementation(async () => undefined);
      await w.eval("A.recallSource({anchor:'source',collection:'library'})");
      expect(w.eval("rtCur('panel')")).toBe('mem');
      expect(w.eval("navArg('detail','panel/mem')")).toEqual({
        family: 'document',
        id: 'source',
        collection: 'library',
      });
      expect(w.eval('navTop(ctPages()).id')).toBe(main);
      w.eval("navBack('panel/mem')");
      await w.eval("A.memoryGroupOpen({target:'matter',id:'matter-owner'})");
      expect(w.eval("rtCur('panel')")).toBe('mem');
      expect(w.eval('navTop(ctPages()).id')).toBe(main);
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('restores the memory list after native back while retaining the held detail for forward', async () => {
    const profile = {
      id: 'profile-owner',
      title: 'Shared profile',
      type: 'profile',
      layer: 'corpus',
      content: 'Profile body',
      revision: 'r0',
      status: 'active',
    };
    const initial = ownerData().memory;
    const raw = {
      ...initial,
      reads: { ...initial.reads, profile: { data: { entries: [profile] }, loading: false, error: false } },
      detail: {
        id: profile.id,
        family: 'profile',
        entry: profile,
        source: { status: 'not_recorded', sources: [] },
        sources: {},
        correctionCards: {},
      },
      document: null as { collection: string; title: string; content: string } | null,
    };
    const { dom, w, errors } = await boot(
      undefined,
      undefined,
      undefined,
      { memoryState: { view: 'all', cat: 'profile' } },
      undefined,
      {},
      { memory: raw },
    );
    try {
      w.eval(
        "pdlNodeSet('memory',{open:{page:'memory',node:'mem',anchor:'panel',as:'beside'}}); render(true); go('memory')",
      );
      await w.eval("A.memOpen({family:'profile',id:'profile-owner'})");
      expect(w.document.querySelector('[data-lc="panel/mem"] [data-view="cafe.memory"]')?.textContent).toContain(
        'Profile body',
      );
      w.eval("A.back({c:'panel/mem'})");
      expect(
        w.document.querySelector('[data-lc="panel/mem"] [data-act="memOpen"][data-id="profile-owner"]'),
      ).not.toBeNull();
      w.eval("navForward('panel/mem')");
      expect(w.document.querySelector('[data-lc="panel/mem"] [data-view="cafe.memory"]')?.textContent).toContain(
        'Profile body',
      );
      await w.eval(
        "ACT_FROM=document.querySelector('[data-lc=\"panel/mem\"] [data-view=\"cafe.memory\"]'); A.set({path:'cs.m.cat',v:'person'}); ACT_FROM=null",
      );
      await w.__settled();
      expect(w.eval("navArg('detail','panel/mem')")).toBeUndefined();
      expect(w.eval("navDepth('panel/mem')")).toBe(1);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('keeps another page detail out of the memory history reader', async () => {
    const { dom, w, action } = await boot();
    try {
      action.mockClear();
      w.eval("navOpen({f:'members',a:{detail:{family:'person',id:'member-detail'}},into:ctPages(),push:true})");
      await w.__settled();
      expect(action.mock.calls.filter(([name]) => name === 'memoryOpen')).toEqual([]);
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('aligns each memory history layer with its owner and preserves the browse origin', async () => {
    const initial = ownerData().memory;
    const entry = (id: string) => ({
      id,
      title: id,
      content: 'Body ' + id,
      status: 'active',
      layer: 'corpus',
      type: 'profile',
      revision: 'r0',
    });
    const raw = { ...initial, detail: null as object | null, document: null as object | null };
    const { dom, w, action, port, errors } = await boot(
      undefined,
      undefined,
      undefined,
      { memoryState: { view: 'library', cat: 'profile' } },
      undefined,
      {},
      { memory: raw },
    );
    try {
      w.eval(
        "pdlNodeSet('memory',{open:{page:'memory',node:'mem',anchor:'panel',as:'beside'}}); render(true); go('memory')",
      );
      const page = () => w.document.querySelector('[data-lc="panel/mem"] [data-view="cafe.memory"]');
      action.mockImplementation(async (name, args) => {
        if (name !== 'memoryOpen') return;
        raw.detail =
          args.family === 'document'
            ? null
            : {
                family: args.family,
                id: args.id,
                entry: entry(args.id),
                source: { status: 'not_recorded', sources: [] },
                sources: {},
                correctionCards: {},
              };
        raw.document =
          args.family === 'document'
            ? {
                anchor: args.id,
                collection: args.collection ?? 'inferred',
                title: args.collection,
                content: 'Document ' + args.collection,
              }
            : null;
        port.data = { ...port.data, project: { ...(port.data.project as object), memory: { ...raw } } };
      });
      await w.eval("A.memOpen({family:'profile',id:'A'})");
      expect(page()?.textContent).toContain('Body A');
      await w.eval("A.memOpen({family:'profile',id:'B'})");
      expect(page()?.textContent).toContain('Body B');
      w.eval("A.back({c:'panel/mem'})");
      await vi.waitFor(() => expect(page()?.textContent).toContain('Body A'));
      expect(page()?.textContent).not.toContain('Body B');
      w.eval("A.forward({c:'panel/mem'})");
      await vi.waitFor(() => expect(page()?.textContent).toContain('Body B'));
      await w.eval("A.memOpen({family:'document',id:'same-anchor',collection:'one'})");
      await w.eval("A.memOpen({family:'document',id:'same-anchor',collection:'two'})");
      w.eval("A.back({c:'panel/mem'})");
      await vi.waitFor(() => expect(page()?.textContent).toContain('Document one'));
      expect(w.eval("navArg('detail','panel/mem').collection")).toBe('one');
      await w.eval("A.memOpen({family:'document',id:'inferred-anchor'})");
      expect(w.eval("navArg('detail','panel/mem').collection")).toBe('inferred');
      w.eval("navSwitchC('panel/mem','mem',{});");
      expect(w.eval("navWith('panel/mem',navTop('panel/mem'),function(){return VM.cafeMemory().view;})")).toBe(
        'library',
      );
      await w.eval("A.memOpen({family:'profile',id:'A'})");
      w.eval("A.back({c:'panel/mem'})");
      await w.__settled();
      await w.eval(
        "ACT_FROM=document.querySelector('[data-lc=\"panel/mem\"] [data-view=\"cafe.memory\"]'); A.set({path:'cs.m.cat',v:'person'}); ACT_FROM=null",
      );
      expect(w.eval("navForward('panel/mem')")).toBe(false);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it.each(['panel', 'main'])('leaves memory details for search and matter entry points in %s', async (layout) => {
    const { dom, w, action, errors } = await boot();
    try {
      w.eval(
        layout === 'panel'
          ? "pdlNodeSet('memory',{open:{page:'memory',node:'mem',anchor:'panel',as:'beside'}});render(true)"
          : "pdlNodeSet('memory',{open:{page:'memory',node:'mem',anchor:'main',as:'cover'}});render(true)",
      );
      w.eval("go('memory')");
      await w.__settled();
      const sk = layout === 'panel' ? 'panel/mem' : w.eval('ctPages()');
      const main = w.eval('navTop(ctPages()).id');
      w.memoryTestContainer = sk;
      action.mockImplementation(async (name, args) => {
        if (name === 'memorySearch' && args.q.trim()) w.eval("CS.m.view='search'");
      });
      for (const family of ['profile', 'document']) {
        for (const entry of ['form', 'handoff', 'matter', 'limit']) {
          w.memoryTestFamily = family;
          w.eval("CS.m.view='all'");
          await w.eval("A.memOpen({family:window.memoryTestFamily,id:'old-selection'})");
          expect(w.eval("navArg('detail',window.memoryTestContainer)")).toBeDefined();
          if (entry === 'form') {
            w.eval("CS.m.q='   '");
            await w.eval(
              'FORMS.cafeMemQ(document.querySelector(\'[data-lc="\'+window.memoryTestContainer+\'"] form[data-form="cafeMemQ"]\'))',
            );
            expect(w.eval("navArg('detail',window.memoryTestContainer)")).toBeDefined();
            w.eval("CS.m.q='new query'");
            await w.eval(
              'FORMS.cafeMemQ(document.querySelector(\'[data-lc="\'+window.memoryTestContainer+\'"] form[data-form="cafeMemQ"]\'))',
            );
          } else if (entry === 'handoff') {
            await w.eval("A.set({path:'cs.m.searched',v:'from chat'})");
          } else if (entry === 'matter') {
            await w.eval("A.memoryGroupOpen({target:'matter',id:'matter-owner'})");
          } else if (entry === 'limit') {
            await w.eval(
              "ACT_FROM=document.querySelector('[data-lc=\"'+window.memoryTestContainer+'\"] [data-view=\"cafe.memory\"]'); var browseChanged=A.set({path:'cs.m.limits.profile',v:CS.m.limits.profile===10?11:10}); ACT_FROM=null; browseChanged",
            );
          }
          await w.__settled();
          expect(w.eval("navArg('detail',window.memoryTestContainer)"), family + ':' + entry).toBeUndefined();
          expect(w.eval('navForward(window.memoryTestContainer)')).toBe(false);
          expect(
            w.eval(
              'navWith(window.memoryTestContainer,navTop(window.memoryTestContainer),function(){return VM.cafeMemory().view})',
            ),
          ).toBe(entry === 'matter' ? 'matters' : entry === 'form' || entry === 'handoff' ? 'search' : 'all');
          expect(action).toHaveBeenCalledWith('memoryBrowse', expect.anything(), undefined);
          if (layout === 'panel') expect(w.eval('navTop(ctPages()).id')).toBe(main);
        }
      }
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it.each([
    'panel',
    'main',
  ])('returns from confirmed non-person forgetting in %s and preserves failed writes', async (layout) => {
    const { dom, w, action, errors } = await boot();
    try {
      w.eval(
        layout === 'panel'
          ? "pdlNodeSet('memory',{open:{page:'memory',node:'mem',anchor:'panel',as:'beside'}});render(true)"
          : "pdlNodeSet('memory',{open:{page:'memory',node:'mem',anchor:'main',as:'cover'}});render(true)",
      );
      w.eval("go('memory')");
      await w.__settled();
      const sk = layout === 'panel' ? 'panel/mem' : w.eval('ctPages()');
      const main = w.eval('navTop(ctPages()).id');
      w.memoryTestContainer = sk;
      for (const family of ['taste', 'profile', 'entity', 'event']) {
        w.memoryTestFamily = family;
        await w.eval("A.memOpen({family:window.memoryTestFamily,id:'forget-owner'})");
        w.eval(
          "ACT_FROM=document.querySelector('[data-lc=\"'+window.memoryTestContainer+'\"] [data-view=\"cafe.memory\"]'); A.cafeMemAct({op:'forget',family:window.memoryTestFamily,id:'forget-owner'}); ACT_FROM=null",
        );
        const checkbox = w.document.querySelector('#dlg-ck') as HTMLInputElement;
        checkbox.checked = true;
        action.mockImplementation(async (name) => (name === 'cafeMemAct' ? false : undefined));
        expect(await w.eval('S.dialog.on()')).toBe(false);
        expect(w.eval("navArg('detail',window.memoryTestContainer).id")).toBe('forget-owner');
        action.mockImplementation(async () => true);
        await w.eval('S.dialog.on()');
        await w.__settled();
        expect(w.eval("navArg('detail',window.memoryTestContainer)")).toBeUndefined();
        expect(w.eval('navForward(window.memoryTestContainer)')).toBe(false);
        if (layout === 'panel') expect(w.eval('navTop(ctPages()).id')).toBe(main);
      }
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('renders actual profile opening modes and usage types through the existing memory detail without mutating owner data', async () => {
    let project = {
      memoryState: { view: 'all', cat: 'profile', q: '', limits: { profile: 20 } },
      cafeMemory: {
        all: null,
        detail: {
          id: 'profile-owner',
          title: 'Owner profile',
          fields: [],
          sections: {},
          profile: {
            usage: { openingMode: 'enabled' },
            usageCounts: [],
            usageRows: [{ id: 'owner-event', title: 'read', kind: 'read', at: 'Owner time', act: '' }],
          },
        },
      },
    };
    const { dom, w, errors, port } = await boot(undefined, undefined, undefined, () => project);
    try {
      w.eval("pdlNodeSet('memory',{open:{page:'memory',node:'mem',anchor:'main',as:'cover'}});go('memory')");
      await w.eval("A.memOpen({ family:'profile',id:'profile-owner'})");
      for (const mode of ['enabled', 'on_demand']) {
        project = {
          ...project,
          cafeMemory: {
            ...project.cafeMemory,
            detail: {
              ...project.cafeMemory.detail,
              profile: { ...project.cafeMemory.detail.profile, usage: { openingMode: mode } },
            },
          },
        };
        port.data = { ...port.data };
        w.clowderChat.update(port);
        await w.__settled();
        const view = w.eval('VM.cafeMemory()');
        expect(view.detail.profile.usage.openingMode).toBe(mode);
        expect(view.detail.profile.usageRows[0]).toMatchObject({ kind: 'read', at: 'Owner time' });
        expect(w.document.querySelector('[data-view="cafe.memory"] .kvg')?.textContent).toContain(
          mode === 'enabled' ? '启用' : '按需回看',
        );
      }
      expect(project.cafeMemory.detail.fields).toEqual([]);
      expect(project.cafeMemory.detail.profile.usageRows[0].title).toBe('read');
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });
  it('renders only the declared restore action and waits for its owner before removing a trash row', async () => {
    const project = {
      cafeTrash: {
        items: [{ id: 'deleted-owner', title: null, time: 'Owner deletion time', ctx: { id: 'deleted-owner' } }],
      },
    };
    const { dom, w, action, errors, port } = await boot(undefined, undefined, undefined, project);
    try {
      w.eval("go('trash')");
      await w.__settled();
      const page = w.document.querySelector('[data-view="cafe.trash"]');
      expect(page.textContent).toContain(w.eval("tc('chat.thread.trash.untitled')"));
      expect(page.textContent).not.toContain(w.eval("tc('trash.desc')"));
      expect(page.querySelector('[data-entity="trash"]')).toBeNull();
      const restore = page.querySelector('[data-act="remove"][data-entity="trashRestore"]');
      expect(restore).not.toBeNull();
      let acknowledge!: () => void;
      action.mockImplementation(async (name, args) => {
        if (name !== 'trashRestore') return;
        expect(args).toEqual({ id: 'deleted-owner' });
        await new Promise<void>((resolve) => {
          acknowledge = resolve;
        });
        project.cafeTrash.items = [];
        w.clowderChat.update(port);
      });
      restore.click();
      await vi.waitFor(() => expect(action).toHaveBeenCalledWith('trashRestore', { id: 'deleted-owner' }, undefined));
      expect(w.document.querySelector('[data-view="cafe.trash"]').textContent).toContain('Owner deletion time');
      acknowledge();
      await vi.waitFor(() =>
        expect(w.document.querySelector('[data-view="cafe.trash"]').textContent).toContain(
          w.eval("tc('trash.isEmpty')"),
        ),
      );
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('keeps file media and Office metadata and opens the declared document surfaces', async () => {
    const media = {
      id: 'file:/project/owner.png',
      kind: 'image',
      src: 'https://api.test/api/workspace/file/raw?worktreeId=wt&path=owner.png',
      label: 'owner.png',
      marks: [],
    };
    const file = {
      path: 'owner.png',
      absolutePath: '/project/owner.png',
      binary: true,
      mime: 'image/png',
      content: '',
      sha256: 'owner-image',
    };
    const bench = {
      ...fixtureWorkbenchSource(),
      opened: { worktreeId: 'wt', file },
      workspace: {
        worktreeId: 'wt',
        worktrees: [{ id: 'wt', root: '/project' }],
        tree: [],
        loading: false,
        error: null,
      },
    };
    const { dom, w, errors } = await boot(undefined, undefined, undefined, {}, undefined, {}, { workbench: bench });
    try {
      await w.eval("A.wsFile({ p:'owner.png',w:'wt'})");
      await w.__settled();
      const page = () => w.document.querySelector('[data-view="file.body"]');
      expect(page()).not.toBeNull();
      expect(page().querySelector('img')?.getAttribute('src')).toBe(media.src);
      expect(page().querySelector('pre')).toBeNull();
      await w.eval("A.wsFile({ p:'owner.pptx',w:'wt'})");
      w.clowderChat.pushProject({
        workbench: {
          ...bench,
          opened: {
            worktreeId: 'wt',
            file: {
              ...file,
              path: 'owner.pptx',
              absolutePath: '/project/owner.pptx',
              mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
              size: 2048,
              pageCount: 3,
              pageUnit: 'slides',
            },
          },
        },
      });
      await w.__settled();
      expect(page().querySelector('iframe')?.getAttribute('src')).toBe(
        '/workspace-document?worktreeId=wt&path=owner.pptx',
      );
      expect(page().textContent).toContain(w.eval("tc('workbench.fileInfoField.size')"));
      expect(page().textContent).toContain(w.eval("tc('workbench.fileInfoField.slides')"));
      expect(page().textContent).toContain('2 KB');
      expect(page().querySelector('pre,video,audio,img')).toBeNull();
      await w.eval("A.wsFile({ p:'owner.docx',w:'wt'})");
      w.clowderChat.pushProject({
        workbench: {
          ...bench,
          opened: {
            worktreeId: 'wt',
            file: {
              ...file,
              path: 'owner.docx',
              absolutePath: '/project/owner.docx',
              mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            },
          },
        },
      });
      await w.__settled();
      expect(page().querySelector('iframe')?.getAttribute('src')).toBe(
        '/workspace-document?worktreeId=wt&path=owner.docx',
      );
      page().querySelector('[data-act="fileOffice"]').click();
      await w.__settled();
      expect(page().querySelector('iframe')?.getAttribute('src')).toBe(
        '/workspace-document?worktreeId=wt&path=owner.docx&mode=edit',
      );
      page().querySelector('[data-act="fileOffice"]').click();
      await w.__settled();
      expect(page().querySelector('iframe')?.getAttribute('src')).toBe(
        '/workspace-document?worktreeId=wt&path=owner.docx',
      );
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('groups real thread project paths through the existing sidebar declaration and preserves literal collapse keys', async () => {
    const alpha = '/project/alpha.owner';
    const beta = '/project/beta';
    const prepare = (data: ReturnType<typeof fixtureData>, state: ReturnType<typeof fixtureUi>) => {
      state.group = 'project';
      data.threads[0].projectPath = alpha;
      data.threads[0].labels = ['selected'];
      data.threads.push(
        { ...data.threads[0], id: 'alpha-2', labels: [], title: 'Another Alpha' },
        { ...data.threads[0], id: 'beta', labels: [], projectPath: beta, title: 'Beta owner' },
        { ...data.threads[0], id: 'deleted', deletedAt: 1, title: 'Deleted owner' },
        { ...data.threads[0], id: 'system', systemKind: 'memory_ops', title: 'System owner' },
      );
    };
    const first = await boot(undefined, prepare);
    let savedProjectOpen: Record<string, boolean> | undefined;
    try {
      const { w, ui, errors } = first;
      const sections = () => w.eval('VM.navThreads().sections');
      expect(w.eval('VM.cafeNavShell().byProject')).toBe(true);
      expect(sections().map((s: { head: { id: string; n: number } }) => [s.head.id, s.head.n])).toEqual([
        [alpha, 2],
        [beta, 1],
      ]);
      const toggle = w.document.querySelector(`[data-path="cs.projOpen.{id}"][data-id="${alpha}"]`);
      expect(toggle).not.toBeNull();
      toggle.click();
      await w.__settled();
      expect(ui.projOpen?.[alpha]).toBe(false);
      const drawn = () =>
        [...w.document.querySelectorAll('section.gsec[data-sec^="proj:"]')].map((s) =>
          s.hasAttribute('data-collapsed'),
        );
      expect(drawn()).toEqual([true, false]);
      expect(Object.keys(ui.projOpen!)).toEqual([alpha, beta]);
      // #DEF-003: the collapse is durable before the next reload, not only in the CS object.
      savedProjectOpen = JSON.parse(w.localStorage.getItem('clowder-proto3:sidebar-project-open')!);
      expect(savedProjectOpen?.[alpha]).toBe(false);
      w.document.querySelector('[data-path="cs.projAll"][data-v="1"]').click();
      await w.__settled();
      expect(drawn()).toEqual([false, false]);
      w.document.querySelector('[data-path="cs.projAll"][data-v="0"]').click();
      await w.__settled();
      expect(drawn()).toEqual([true, true]);
      expect(JSON.parse(w.localStorage.getItem('clowder-proto3:sidebar-project-open')!)).toMatchObject({
        [alpha]: false,
        [beta]: false,
      });
      w.eval("A.set({path:'cs.tag',v:'selected'})");
      await w.__settled();
      expect(sections()).toHaveLength(1);
      expect(sections()[0].head.n).toBe(1);
      w.eval("A.set({path:'cs.group',v:'recent'})");
      await w.__settled();
      expect(w.eval('VM.cafeNavShell().byProject')).toBe(false);
      expect(ui.projOpen?.[alpha]).toBe(false);
      expect(errors).not.toHaveBeenCalled();
      savedProjectOpen = JSON.parse(w.localStorage.getItem('clowder-proto3:sidebar-project-open')!);
    } finally {
      first.dom.window.close();
    }

    // A fresh runtime boot is the hard reload: the stored project collapse must be rehydrated.
    const next = await boot(undefined, prepare, undefined, {}, undefined, {
      'sidebar-group-mode': 'project',
      'sidebar-project-open': savedProjectOpen,
    });
    try {
      expect(next.ui.group).toBe('project');
      expect(next.w.eval('VM.cafeNavShell().byProject')).toBe(true);
      expect(
        [...next.w.document.querySelectorAll('section.gsec[data-sec^="proj:"]')].map((s) =>
          s.hasAttribute('data-collapsed'),
        ),
      ).toEqual([true, true]);
      expect(next.errors).not.toHaveBeenCalled();
    } finally {
      next.dom.window.close();
    }
  });

  it('groups a historical default-workspace path with the default sentinel', async () => {
    const defaultPath = '/project/default-workspace';
    const first = await boot(undefined, (data, ui) => {
      ui.group = 'project';
      data.defaultWorkspace = { name: '默认工作区', path: defaultPath };
      data.threads[0].projectPath = 'default';
      data.threads.push({
        ...data.threads[0],
        id: 'legacy-default-path',
        labels: [],
        projectPath: defaultPath,
        title: 'Legacy default',
      });
    });
    try {
      const sections = () => first.w.eval('VM.navThreads().sections') as Array<{ head: { id: string; n: number } }>;
      expect(sections().map((section) => [section.head.id, section.head.n])).toEqual([['default', 2]]);
      expect(first.errors).not.toHaveBeenCalled();
    } finally {
      first.dom.window.close();
    }
  });

  it('reads project pins and display names from the real preference snapshot and dispatches their existing writers', async () => {
    const first = '/project/unpinned.owner',
      pinned = '/project/pinned.owner';
    const { dom, w, data, action, errors } = await boot(undefined, (data, ui) => {
      ui.group = 'project';
      data.threads[0].projectPath = first;
      data.threads.push({ ...data.threads[0], id: 'pinned-thread', projectPath: pinned });
      data.projectPins = new Set([pinned]);
      data.projectNames = new Map([[pinned, 'Owner project name']]);
    });
    try {
      const sections = () => w.eval('VM.navThreads().sections');
      expect(
        sections().map((section: { head: { id: string; fixed: boolean } }) => [section.head.id, section.head.fixed]),
      ).toEqual([
        [pinned, true],
        [first, false],
      ]);
      expect(w.document.querySelector('[data-view="nav.threads"]').textContent).toContain('Owner project name');
      w.eval(`S.menuTarget=${JSON.stringify(pinned)}`);
      expect(declaredMenu(w, 'reveal', '[data-view="nav.threads"] ')).toMatchObject([
        { act: 'setStatus', data: { entity: 'proj', id: pinned, field: 'pinned' } },
        { act: 'reveal', data: { path: pinned } },
        { act: 'rename', data: { entity: 'proj', id: pinned } },
        { act: 'remove', data: { entity: 'proj', id: pinned } },
      ]);
      await w.eval(`A.setStatus({entity:'proj',id:${JSON.stringify(pinned)},field:'pinned'})`);
      await w.__settled();
      expect(action).toHaveBeenCalledWith('projectPin', { id: pinned, v: 'false' }, undefined);
      // UI follows the owner snapshot, not entity-object mutation or menu clicks alone.
      expect(sections()[0].head.fixed).toBe(true);
      data.projectPins = new Set();
      w.clowderChat.pushSidebar(fixtureSidebar(data));
      await w.__settled();
      expect(
        sections().map((section: { head: { id: string; fixed: boolean } }) => [section.head.id, section.head.fixed]),
      ).toEqual([
        [first, false],
        [pinned, false],
      ]);
      await w.eval(`ENT.proj.rename(ENT.proj.get(${JSON.stringify(pinned)}),'Renamed by owner')`);
      expect(action).toHaveBeenCalledWith('projectRename', { id: pinned, v: 'Renamed by owner' }, undefined);
      data.projectNames = new Map([[pinned, 'Renamed by owner']]);
      w.clowderChat.pushSidebar(fixtureSidebar(data));
      await w.__settled();
      expect(sections()[1].head.name).toBe('Renamed by owner');
      expect(data.threads[1].projectPath).toBe(pinned);
      expect(data.threads[1].title).toBe('对话绑定验收');
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('opens the owner source thread from the declared task row action and respects rejected navigation', async () => {
    const source = {
      id: 'source-task',
      kind: 'work',
      threadId: 'owner-thread',
      sourceMessageId: 'owner-message',
      subjectKey: null,
      title: 'Task with owner source',
      status: 'todo',
      why: 'Owner instruction',
      ownerCatId: null,
      createdBy: 'user',
      createdAt: 1,
      updatedAt: 1,
    };
    const { dom, w, action, errors } = await boot(
      undefined,
      undefined,
      undefined,
      { workbenchState: { tkF: 'all' } },
      undefined,
      {},
      { workbench: { ...fixtureWorkbenchSource(), tasks: [source] } },
    );
    try {
      w.eval("ENGINE_PARTS.openTab('panel', 'tasks')");
      await w.__settled();
      const trigger = w.document.querySelector('[data-act="sourceOpen"]');
      expect(trigger).not.toBeNull();
      trigger.click();
      await vi.waitFor(() => expect(action).toHaveBeenCalledWith('thread', { id: 'owner-thread' }, undefined));
      expect(w.eval('S.route')).toBe('chat');
      action.mockClear();
      w.eval("go('system')");
      await w.__settled();
      action.mockResolvedValueOnce(false);
      await w.eval("A.sourceOpen({ t:'unreadable-thread'})");
      expect(action).toHaveBeenCalledWith('thread', { id: 'unreadable-thread' }, undefined);
      expect(w.eval('S.route')).toBe('system');
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('opens the real author member card through r124 declarations and inserts its actual handle', async () => {
    const { dom, w, ui, action, errors } = await boot(undefined, (data) => {
      data.cats[0].nickname = 'Owner nickname';
      data.cats[0].breedDisplayName = 'Owner breed';
      data.cats[0].roleDescription = 'Owner role';
      data.cats[0].defaultModel = 'Owner model';
      data.cats[0].mentionPatterns = ['@owner-handle'];
    });
    try {
      for (const key of ['memberCard', 'chat.pop', 'media', 'clip.preview', 'theater']) {
        expect(w.eval(`POPUPS[${JSON.stringify(key)}]`)).toBeUndefined();
        expect(w.eval(`PDL_POPUPS[${JSON.stringify(key)}].view`)).toBeTruthy();
      }
      const trigger = w.document.querySelector('[data-mid="reply-1"] [data-hover="memberCard"][data-who="codex"]');
      expect(trigger).not.toBeNull();
      const matches = trigger.matches.bind(trigger);
      vi.spyOn(trigger, 'matches').mockImplementation((s) => s === ':hover' || matches(s));
      trigger.dispatchEvent(new w.MouseEvent('mouseover', { bubbles: true }));
      await vi.waitFor(() => expect(ui.memberCard).toBe('codex'));
      await w.__settled();
      const card = w.document.querySelector('[data-pop="memberCard"]');
      expect(card.querySelector('[data-view="member.card"]')?.textContent).toContain('Owner nickname');
      expect(card.textContent).toContain('Owner breed');
      expect(card.textContent).toContain('@owner-handle');
      expect(card.textContent).toContain('Owner model');
      expect(card.textContent).toContain('Owner role');
      expect(card.querySelector('[role="dialog"]').getAttribute('aria-label')).toBe('Owner nickname');
      card.querySelector('[data-act="mention"]').click();
      await vi.waitFor(() =>
        expect(action).toHaveBeenCalledWith('compose', { v: '@owner-handle ', pos: '14', composing: '0' }),
      );
      expect(ui.memberCard).toBeNull();
      expect(w.document.querySelector('[data-pop="memberCard"]')).toBeNull();
      await w.eval("A.memberCard({ who:'codex'})");
      await w.__settled();
      expect(w.document.querySelector('[data-pop="memberCard"]')).not.toBeNull();
      w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await w.__settled();
      expect(ui.memberCard).toBeNull();
      expect(w.document.querySelector('[data-pop="memberCard"]')).toBeNull();
      await w.eval("A.memberCard({ who:'no-owner'})");
      await w.__settled();
      expect(w.document.querySelector('[data-pop="memberCard"]')).toBeNull();
      expect(errors).not.toHaveBeenCalled();
      expect(w.eval('TOAST_LOG')).toEqual([]);
    } finally {
      dom.window.close();
    }
  });
  it('renders two independently selectable screenings and dispatches the result comparison through the copied film view', async () => {
    const primaryId = 'film:project:old',
      referenceId = 'film:project:new:reference';
    const film = contentRuntimeFilm();
    const state = {
      film: { layout: 'list', tab: 'review', assets: {}, compare: 'new', opinion: null },
      canon: { reason: '', target: '', bindingChoices: {} },
    };
    const { dom, w, action, errors } = await boot(
      undefined,
      undefined,
      undefined,
      { workbenchState: state },
      undefined,
      {},
      { film, canon: { threadId: 'pdl-test', reference: { contentRef: 'project', ownerRevision: 1 }, load: '' } },
    );
    const filmProject = w.eval('VM.filmProject()');
    try {
      w.eval("ENGINE_PARTS.openTab('panel', 'clips')");
      await w.__settled();
      w.document.querySelector('[data-view="cafe.ws.clips"] [data-act="filmOpen"]').click();
      await vi.waitFor(() =>
        expect(action).toHaveBeenCalledWith('filmOpen', expect.objectContaining({ id: 'project' }), undefined),
      );
      await w.__settled();
      await vi.waitFor(() => expect(w.document.querySelectorAll('[data-view="film.project"] video')).toHaveLength(2));
      await w.__settled();
      const left = w.document.querySelector(`[data-media="${primaryId}"]`),
        right = w.document.querySelector(`[data-media="${referenceId}"]`);
      expect(w.document.querySelectorAll('[data-view="film.project"] video')).toHaveLength(2);
      expect(JSON.parse(left.dataset.pick).args).toEqual({ id: 'project', screening: 'old', mediaId: primaryId });
      expect(JSON.parse(right.dataset.pick).args).toEqual({ id: 'project', screening: 'new', mediaId: referenceId });
      expect(left.dataset.mediaGroup).toBe('project');
      expect(right.dataset.mediaGroup).toBe('project');
      expect(left.hasAttribute('data-sync')).toBe(false);
      expect(right.hasAttribute('data-sync')).toBe(false);
      const leftVideo = left.querySelector('video'),
        rightVideo = right.querySelector('video'),
        leftPlay = vi.spyOn(leftVideo, 'play').mockResolvedValue(undefined),
        rightPlay = vi.spyOn(rightVideo, 'play').mockResolvedValue(undefined),
        leftPause = vi.spyOn(leftVideo, 'pause').mockImplementation(() => {}),
        rightPause = vi.spyOn(rightVideo, 'pause').mockImplementation(() => {});
      expect(leftVideo.controls).toBe(true);
      expect(rightVideo.controls).toBe(true);
      expect(rightVideo.muted).toBe(false);
      leftVideo.currentTime = 1;
      rightVideo.currentTime = 8;
      leftVideo.dispatchEvent(new w.Event('play', { bubbles: true }));
      leftVideo.dispatchEvent(new w.Event('timeupdate', { bubbles: true }));
      leftVideo.dispatchEvent(new w.Event('pause', { bubbles: true }));
      expect(rightVideo.currentTime).toBe(8);
      expect(rightPlay).not.toHaveBeenCalled();
      expect(rightPause).not.toHaveBeenCalled();
      w.document.querySelector('[data-act="mediaGroup"][data-op="play"]').click();
      expect(leftPlay).toHaveBeenCalledTimes(1);
      expect(rightPlay).toHaveBeenCalledTimes(1);
      expect(leftVideo.currentTime).toBe(1);
      expect(rightVideo.currentTime).toBe(8);
      w.document.querySelector('[data-act="mediaGroup"][data-op="pause"]').click();
      expect(leftPause).toHaveBeenCalledTimes(1);
      expect(rightPause).toHaveBeenCalledTimes(1);
      const point = w.document.querySelector('select[data-change="mediaGroupPoint"]');
      expect(point.dataset.group).toBe('project');
      expect([...point.options].map((o: HTMLOptionElement) => o.value)).toEqual(['', 'scene-1']);
      point.value = 'scene-1';
      point.dispatchEvent(new w.Event('change', { bubbles: true }));
      expect(leftVideo.currentTime).toBe(0.5);
      expect(rightVideo.currentTime).toBe(2.5);
      expect(point.value).toBe('');
      expect(leftPlay).toHaveBeenCalledTimes(1);
      expect(rightPlay).toHaveBeenCalledTimes(1);
      expect(leftPause).toHaveBeenCalledTimes(1);
      expect(rightPause).toHaveBeenCalledTimes(1);
      expect(w.eval('VM.filmProject().canon')).toBe(true);
      w.eval("A.set({path:'ws.film.tab',v:'review'})");
      await w.__settled();
      w.document.querySelector('[data-l="film-opinions"][data-k="opinion-old"]').click();
      await w.__settled();
      const compare = w.document.querySelector('[data-act="filmOpinionCompare"]');
      expect(compare?.textContent).toBe(w.eval("tc('films.compareResult')"));
      compare.click();
      await vi.waitFor(() =>
        expect(action).toHaveBeenCalledWith(
          'filmOpinionCompare',
          expect.objectContaining({ id: 'opinion-old', from: 'old', to: 'new' }),
          undefined,
        ),
      );
      const selection = {
        ...JSON.parse(right.dataset.pick).args,
        at: 2.5,
        x: 100,
        y: 100,
        width: 200,
        height: 100,
      };
      w.filmSelection = selection;
      w.filmSelectionElement = w.document.querySelector(`[data-media="${referenceId}"]`);
      w.eval('A.filmSelect(window.filmSelection, window.filmSelectionElement)');
      await w.__settled();
      expect(w.eval('CS.pop.film')).toEqual(selection);
      expect(w.document.querySelector(`[data-media="${primaryId}"] .media-marks rect`)).toBeNull();
      expect(w.document.querySelectorAll(`[data-media="${referenceId}"] .media-marks rect`)).toHaveLength(1);
      w.clowderChat.update();
      await w.__settled();
      expect(w.document.querySelectorAll(`[data-media="${referenceId}"] .media-marks rect`)).toHaveLength(1);
      expect(filmProject.media.marks).toEqual([]);
      expect(filmProject.comparison.marks).toEqual([]);
      await w.eval("A.cafeSel({v:'anno'})");
      expect(action).toHaveBeenCalledWith('filmMark', selection, undefined);
      expect(w.eval('CS.pop')).toBeNull();
      expect(w.eval('TOAST_LOG')).toEqual([]);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('uses the r124 media and clip popup declarations, retaining a preview-only selection on its own media', async () => {
    const state = {
      clipPreview: null as unknown,
      film: { layout: 'list', tab: 'story', assets: {}, compare: '', opinion: null },
    };
    const film = contentRuntimeFilm('owner', 'screening');
    const { dom, w, ui, action, errors } = await boot(
      undefined,
      (data) => {
        data.messages[1].extra = {
          rich: {
            v: 1,
            blocks: [
              {
                v: 1,
                id: 'gallery-owner',
                kind: 'media_gallery',
                items: [{ url: '/uploads/owner.png', alt: 'Owner image' }],
              },
            ],
          },
        };
      },
      undefined,
      { workbenchState: state },
      undefined,
      {},
      { film },
    );
    try {
      await w.eval("A.mediaOpen({ mid:'reply-1',block:'gallery-owner',i:0})");
      await w.__settled();
      expect(ui.lb).toMatchObject({ mid: 'reply-1', block: 'gallery-owner', i: 0 });
      expect(
        w.document.querySelector('[data-pop="media"] img[src="https://api.test/uploads/owner.png"]'),
      ).not.toBeNull();
      w.document.querySelector('[data-pop="media"] [data-act="close"]').click();
      await w.__settled();
      expect(ui.lb).toBeNull();
      expect(w.document.querySelector('[data-pop="media"]')).toBeNull();
      state.clipPreview = {
        title: 'Owner film',
        sub: 'Frozen screening',
        url: 'https://api.test/screening.mp4',
        markArgs: { id: 'owner', screening: 'screening' },
        media: {
          id: 'film:owner:screening:preview',
          kind: 'video',
          src: 'https://api.test/screening.mp4',
          label: 'Frozen screening',
        },
      };
      w.clowderChat.update();
      await w.__settled();
      const preview = w.eval('VM.filmPreview()');
      const host = w.document.querySelector('[data-pop="clip.preview"]');
      expect(host.textContent).toContain('Old input');
      const media = host.querySelector('[data-media]');
      const selection = { ...JSON.parse(media.dataset.pick).args, at: 2.5, x: 10, y: 20, width: 30, height: 40 };
      w.previewSelection = selection;
      w.previewSelectionElement = media;
      w.eval('A.filmSelect(window.previewSelection, window.previewSelectionElement)');
      await w.__settled();
      expect(w.document.querySelectorAll('[data-pop="clip.preview"] .media-marks rect')).toHaveLength(1);
      expect(preview.media.marks).toEqual([]);
      await w.eval("A.cafeSel({v:'anno'})");
      expect(action).toHaveBeenCalledWith('filmMark', selection, undefined);
      state.clipPreview = null;
      w.clowderChat.update();
      await w.__settled();
      expect(w.document.querySelector('[data-pop="clip.preview"]')).toBeNull();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('opens the verified recall source and its original reply through the r135 inline actions', async () => {
    const events = recallSourceRecords(
      [
        {
          id: 'recall-owner',
          catId: 'codex',
          messageId: 'reply-1',
          query: 'Owner query',
          timestamp: 1,
          results: [{ title: 'Owner profile', href: '/memory?family=profile&memoryId=corpus&revision=rev-owner' }],
        },
      ],
      [],
    );
    const bench = fixtureWorkbenchSource();
    const { dom, w, action } = await boot(
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      {},
      { workbench: { ...bench, recall: { ...bench.recall, events } } },
    );
    try {
      w.eval("ENGINE_PARTS.openTab('panel', 'recall')");
      await w.__settled();
      const view = w.document.querySelector('[data-view="cafe.ws.recall"]');
      const source = view.querySelector('[data-act="memOpen"][data-family="profile"]');
      expect(source.dataset).toMatchObject({ family: 'profile', id: 'corpus', revision: 'rev-owner' });
      view.querySelector('[data-act="msgJump"][data-mid="reply-1"]').click();
      await w.__settled();
      expect(action).toHaveBeenCalledWith(
        'jump',
        expect.objectContaining({ mid: 'reply-1', t: 'pdl-test', thread: 'pdl-test' }),
        undefined,
      );
    } finally {
      dom.window.close();
    }
  });
  it('reprojects recall metadata after a settings-space visit when the held recall receipt changes', async () => {
    const data = fixtureData(),
      bench = fixtureWorkbenchSource();
    const events = recallSourceRecords(
      [
        {
          id: 'stored-recall',
          catId: 'codex',
          messageId: 'reply-1',
          query: 'Stored evidence',
          timestamp: data.messages[1].timestamp,
        },
      ],
      data.messages,
    );
    const read = {
      ...bench,
      recall: { threadId: data.threadId, load: '', page: { readStatus: 'ready', nextCursor: null }, events },
    };
    const { dom, w, port, errors, buildModels } = await boot(
      undefined,
      undefined,
      undefined,
      {},
      (port) => {
        const original = port.action;
        port.action = async (name, args, el) =>
          name === 'membersRead'
            ? {
                accounts: [],
                templates: [],
                blank: initialState(),
                codex: {},
                strategies: [],
                runtimes: [],
                libraries: [],
                clients: [],
              }
            : original(name, args, el);
      },
      {},
      { workbench: read },
    );
    try {
      expect(w.document.querySelector('[data-mid="reply-1"] [data-act="recallOpen"]')).not.toBeNull();
      expect(() => w.eval('spaceOpen("settings")'), 'switch to settings').not.toThrow();
      await w.__settled();
      port.data.project = {
        workbench: { ...read, recall: { ...read.recall, load: 'loading', page: null, events: [] } },
      };
      w.clowderChat.update(port);
      expect(w.eval('chatRead("chatStream").items[1].meta')).toBeNull();
      expect(() => w.eval('spaceOpen("cafe")'), 'return to conversation').not.toThrow();
      await w.__settled();
      expect(w.document.querySelector('[data-mid="reply-1"] [data-act="recallOpen"]') === null).toBe(true);
      port.data.project = { workbench: read };
      w.clowderChat.update(port);
      await w.__settled();
      w.document.querySelector('[data-mid="reply-1"] [data-act="recallOpen"]').click();
      await w.__settled();
      expect(w.eval('S.ws.recallFor')).toBe('reply-1');
      expect(w.eval('S.ws.recallExpected')).toBe(1);
      expect(w.eval('VM.cafeWsRecall().groups[0].key')).toBe('reply-1');
      expect(w.eval('VM.cafeWsRecall().raw.events[0].id')).toBe('stored-recall');
      expect(w.eval('VM.cafeWsRecall().threadId')).toBe(data.threadId);
      w.eval("S.ws.recallSource='push'");
      expect(w.eval('VM.cafeWsRecall().sourceFilter')).toBe('push');
      expect(errors).not.toHaveBeenCalled();
      expect(buildModels).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });
  it('filters one reply group, clears the filter and continues the r135 event cursor', async () => {
    const data = fixtureData();
    const older = { ...data.messages[1], extra: { stream: { turnInvocationId: 'older' } }, timestamp: 10 };
    const newer = { ...older, id: 'newer', timestamp: 20, extra: { stream: { turnInvocationId: 'newer' } } };
    older.toolEvents = ['older-call', 'second-older-call'].map((id, i) => ({
      id,
      type: 'tool_use',
      label: 'search_evidence',
      detail: JSON.stringify({ query: 'older evidence' }),
      timestamp: 12 + i,
      executionRef: 'older',
      toolUseId: id,
    }));
    newer.toolEvents = [
      {
        id: 'newer-call',
        type: 'tool_use',
        label: 'search_evidence',
        detail: JSON.stringify({ query: 'newer evidence' }),
        timestamp: 22,
        executionRef: 'newer',
        toolUseId: 'newer-call',
      },
    ];
    const events = recallSourceRecords(
      [
        { id: 'older-call', catId: 'codex', invocationId: 'older', query: 'older evidence', timestamp: 12 },
        { id: 'second-older-call', catId: 'codex', invocationId: 'older', query: 'more older evidence', timestamp: 13 },
        { id: 'newer-call', catId: 'codex', invocationId: 'newer', query: 'newer evidence', timestamp: 22 },
      ],
      [older, newer],
    );
    const groups = consoleValue('recallGroups(__events,__data)', { __events: events, __data: data }) as {
      key: string;
    }[];
    const state = { recallFor: null, recallExpected: 0 };
    const {
      dom,
      w,
      action,
      data: chatData,
      port,
    } = await boot(
      undefined,
      (chatData) => {
        chatData.messages = [chatData.messages[0], older, newer];
      },
      undefined,
      { workbenchState: state },
      undefined,
      {},
      {
        workbench: {
          ...fixtureWorkbenchSource(),
          recall: {
            threadId: data.threadId,
            load: '',
            page: { readStatus: 'ready', nextCursor: 'owner-event-cursor' },
            events,
          },
        },
      },
    );
    try {
      const recallButton = [...w.document.querySelectorAll('[data-mid="reply-1"] [data-act="recallOpen"]')].find(
        (button: Element) => button.textContent === w.eval("tc('wsRecall.summary.count',2)"),
      );
      expect(recallButton).toBeDefined();
      recallButton.click();
      await w.__settled();
      expect(state.recallFor).toBe('reply-1');
      expect(state.recallExpected).toBe(2);
      const view = w.document.querySelector('[data-view="cafe.ws.recall"]');
      expect(view.textContent).toContain('older evidence');
      expect(view.textContent).not.toContain('newer evidence');
      expect(w.eval('VM.cafeWsRecall().groups').map((group: { key: string }) => group.key)).toEqual(['reply-1']);
      expect(view.querySelector('[data-act="recallEventsMore"]')).toBeNull();
      view.querySelector('[data-act="set"][data-path="ws.recallFor"]').click();
      await w.__settled();
      expect(action).toHaveBeenCalledWith('recallBrowse', {}, undefined);
      expect(w.eval('VM.cafeWsRecall().groups').map((group: { key: string }) => group.key)).toEqual(
        groups.map((group) => group.key),
      );
      const olderButton = w.document.querySelector('[data-view="cafe.ws.recall"] [data-act="recallEventsMore"]');
      expect(olderButton).toBeDefined();
      olderButton.click();
      await w.__settled();
      expect(action).toHaveBeenCalledWith(
        'recallEventsMore',
        expect.objectContaining({ cursor: 'owner-event-cursor' }),
        undefined,
      );
      expect(w.eval('TOAST_LOG')).toEqual([]);
      chatData.threadId = 'another-thread';
      port.threadId = chatData.threadId;
      port.data = fixtureInput(chatData);
      port.sidebarData = fixtureSidebar(chatData);
      w.clowderChat.update(port);
      await w.__settled();
      expect(state.recallFor).toBeNull();
    } finally {
      dom.window.close();
    }
  });
  it('keeps the other panels and shows no toast while an owner read fails with an API error envelope, before and after recovery', async () => {
    vi.mocked(apiFetch).mockImplementation(async () => new Response(JSON.stringify({ error: 'Owner unavailable' })));
    let result = await request('/api/owner').catch((error: Error) => error);
    const bench = fixtureWorkbenchSource();
    const { dom, w, errors } = await boot(
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      {},
      {
        workbench: {
          ...bench,
          tasks: [
            {
              id: 'healthy-task',
              title: 'Healthy owner task',
              kind: 'work',
              threadId: 'pdl-test',
              status: 'todo',
              createdAt: 1,
              updatedAt: 1,
              createdBy: 'user',
            },
          ],
        },
        readFailures: { terminal: result },
      },
    );
    try {
      w.eval("ENGINE_PARTS.openTab('panel', 'tasks')");
      await w.__settled();
      expect(w.document.querySelector('textarea')).not.toBeNull();
      expect(w.document.body.textContent).toContain('Healthy owner task');
      expect(w.eval('TOAST_LOG.length')).toBe(0);
      result = await request('/api/owner').catch((error: Error) => error);
      w.clowderChat.pushProject({ readFailures: { terminal: result } });
      await w.__settled();
      expect(w.eval('TOAST_LOG.length')).toBe(0);
      vi.mocked(apiFetch).mockImplementation(async () => new Response('{}'));
      result = await request('/api/owner');
      w.clowderChat.pushProject({ readFailures: {} });
      await w.__settled();
      vi.mocked(apiFetch).mockImplementation(async () => new Response(JSON.stringify({ error: 'Owner unavailable' })));
      result = await request('/api/owner').catch((error: Error) => error);
      w.clowderChat.pushProject({ readFailures: { terminal: result } });
      await w.__settled();
      expect(errors).not.toHaveBeenCalled();
      expect(w.eval('TOAST_LOG.length')).toBe(0);
    } finally {
      dom.window.close();
    }
  });
  it('isolates errors in r118 pdlView and sidebar VM reads without a host error boundary', async () => {
    const { dom, w, errors } = await boot();
    try {
      w.eval("VM.cafeWsOps = function () { throw new Error('ops projection'); }; ENGINE_PARTS.openTab('panel', 'ops')");
      await w.__settled();
      await vi.waitFor(() =>
        expect(w.document.querySelector('.panel-body')?.textContent).toContain(w.eval("tc('common.viewError')")),
      );
      expect(w.document.querySelector('textarea')).not.toBeNull();
      w.eval("VM.cafeNavShell = function () { throw new Error('sidebar projection'); }; render(true)");
      await w.__settled();
      expect(w.eval('TOAST_LOG.length')).toBe(0);
      expect(w.document.querySelector('textarea')).not.toBeNull();
      expect(errors).toHaveBeenCalled();
      w.clowderChat.update();
      await w.__settled();
      expect(w.eval('TOAST_LOG.length')).toBe(0);
    } finally {
      dom.window.close();
    }
  });
  it('opens a live child trajectory through the declared run opener and the existing execution view', async () => {
    const bench = fixtureWorkbenchSource();
    const source = {
      ...bench,
      execution: {
        ...bench.execution,
        detail: {
          invocationId: 'child-owner',
          summary: {
            catId: 'codex',
            keyMessages: ['Exact live child'],
            sessionSeq: 0,
            startedAt: 1,
            status: 'running',
          },
          events: [],
          timelineRows: [],
        },
      },
    };
    const { dom, w, action } = await boot(
      undefined,
      undefined,
      undefined,
      {
        workbenchState: { tjMode: 'timeline' },
      },
      undefined,
      {},
      { workbench: source },
    );
    try {
      await w.eval("A.runOpen({ k:'child-owner'})");
      await w.__settled();
      expect(action).toHaveBeenCalledWith('execOpen', { k: 'exec', v: 'child-owner' }, undefined);
      expect(w.document.querySelector('[data-view="ws.exec"]')?.textContent).toContain('Exact live child');
      expect(w.eval('TOAST_LOG')).toEqual([]);
    } finally {
      dom.window.close();
    }
  });
  it('retains the existing owner read-error component once without adding a toast', async () => {
    const { dom, w } = await boot(undefined, undefined, undefined, {
      cafeWsOps: { load: 'error' },
    });
    try {
      w.eval("ENGINE_PARTS.openTab('panel', 'ops')");
      await w.__settled();
      const error = w.eval("tc('wsOps.load.error')");
      expect(w.document.querySelector('[data-view="cafe.ws.ops"]')?.textContent).toContain(error);
      // no in-place retry (the error text says reopen or refresh)
      expect(w.document.querySelector('[data-act="viewRetry"]')).toBeNull();
      expect(w.eval('TOAST_LOG')).toEqual([]);
      expect(w.document.querySelectorAll('[data-view="cafe.ws.ops"]')).toHaveLength(1);
    } finally {
      dom.window.close();
    }
  });
  it.each([
    'home',
    'ops',
    'replay',
  ])('keeps the shell and other owner data when the %s binding is absent, without a global toast', async (panel) => {
    const failure = new Error('projection failure');
    const { dom, w } = await boot(
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      {},
      {
        workbench: {
          ...fixtureWorkbenchSource(),
          tasks: [
            {
              id: 'healthy-task',
              title: 'Healthy owner task',
              kind: 'work',
              threadId: 'pdl-test',
              status: 'todo',
              createdAt: 1,
              updatedAt: 1,
              createdBy: 'user',
            },
          ],
        },
        readFailures: { [panel]: failure },
      },
    );
    try {
      w.eval(`ENGINE_PARTS.openTab('panel', '${panel}')`);
      await w.__settled();
      expect(w.eval('TOAST_LOG.length')).toBe(0);
      // The panel that read the failed owner says so in place with its own error (home's launcher reads no owner data).
      const own = { ops: 'wsOps', replay: 'wsReplay' }[panel];
      if (own)
        expect(w.document.querySelector('.panel-body')?.textContent).toContain(w.eval(`tc('${own}.load.error')`));
      expect(w.document.querySelector('textarea')).not.toBeNull();
      expect(w.document.body.textContent).not.toContain('Application error');
      w.eval("ENGINE_PARTS.openTab('panel', 'tasks')");
      await w.__settled();
      expect(w.document.body.textContent).toContain('Healthy owner task');
      w.clowderChat.pushProject({ readFailures: { [panel]: failure } });
      await w.__settled();
      w.clowderChat.pushProject({ readFailures: {} });
      await w.__settled();
      w.clowderChat.pushProject({ readFailures: { [panel]: failure } });
      await w.__settled();
      expect(w.eval('TOAST_LOG.length')).toBe(0);
    } finally {
      dom.window.close();
    }
  });
  it('does not show the history marker or load-older action for a new empty thread (r116)', async () => {
    const { dom, w } = await boot(undefined, (data) => {
      data.messages = [];
      data.hasMore = false;
    });
    try {
      expect(w.document.body.textContent).not.toContain('已到最早');
      expect(w.document.querySelector('[data-act="streamOlder"]')).toBeNull();
      expect(w.document.querySelector('textarea')).not.toBeNull();
    } finally {
      dom.window.close();
    }
  });
  it('draws a two-row Works toolbar and distinct actions for an empty conversation and filtered results', async () => {
    const { dom, w } = await boot(undefined, undefined, undefined, {}, undefined, {}, ownerData(), 'thread/pdl-test');
    try {
      const doc: Document = w.document;
      const section = doc.createElement('div');
      w.eval(`const priorWorks = VM.works;
        VM.works = function () {
          return Object.assign({}, priorWorks(), { load: '', emptyThread: !S.wkQ, filteredEmpty: !!S.wkQ, items: [] });
        };`);
      section.innerHTML = w.eval("pdlView('ws.works')");
      expect(section.querySelectorAll('#ws-works-toolbar, #ws-works-filters')).toHaveLength(2);
      expect(section.querySelectorAll('#ws-works-toolbar > .btn-icon')).toHaveLength(2);
      expect(section.querySelector('[data-act="wsView"][data-v="global"][data-primary]')).not.toBeNull();
      expect(section.textContent).toContain('这条对话还没有作品。');
      expect(section.textContent).toContain('请让成员保存为作品');
      for (const kind of ['html', 'text', 'office', 'image', 'audio', 'video']) {
        const filter = ['image', 'audio', 'video'].includes(kind) ? kind : 'file';
        expect(w.eval(`workMatch({type:'file',sourceFacts:{content:{kind:'${kind}'}}},'${filter}')`)).toBe(true);
      }
      expect(section.querySelector('[data-act="worksResetFilters"]')).toBeNull();

      w.eval("S.wkQ='no matching works'");
      section.innerHTML = w.eval("pdlView('ws.works')");
      expect(section.textContent).toContain('没有符合条件的作品。');
      expect(section.querySelector('[data-act="worksResetFilters"]')).not.toBeNull();
      expect(section.querySelector('[data-act="wsView"][data-v="global"][data-primary]')).toBeNull();
    } finally {
      await closeUxFixture(dom);
    }
  });

  it('opens the existing all-works page with its global owner and reuses the current work controls', async () => {
    const reading = { page: false, q: '', f: 'all', view: 'list', scope: 'thread', group: 'none', cat: '' };
    const reviews = contentRuntimeReviews();
    reviews.global.works[0].navigationId = 'global-work';
    Object.assign(reviews.global.works[0], {
      name: 'Global owner work',
      type: 'pr',
      ref: 'owner/repo#7',
      url: '',
      sourceFacts: undefined,
    });
    const { dom, w, action } = await boot(
      undefined,
      undefined,
      undefined,
      { worksState: reading },
      undefined,
      {},
      { reviews: { ...reviews, openedWork: null } },
    );
    try {
      action.mockImplementation((name: string, args: Record<string, string>) => {
        if (name === 'worksPage') reading.page = args.v === 'true';
      });
      w.eval('go("works");render(true)');
      await vi.waitFor(() => expect(action).toHaveBeenCalledWith('worksPage', { v: 'true' }, undefined));
      await w.__settled();
      expect(w.document.body.textContent).toContain('Global owner work');
      expect(w.document.querySelector('.vw-letter-tile')?.textContent).toBe('PR');
      expect(w.document.body.textContent).not.toContain(w.eval("tc('common.viewError')"));
      expect(w.eval("pvPart({tile:'$.x'}, {}, {x:'<svg>tail'})")).toContain('&lt;svg');
      expect(
        w.eval("pvParts({parts:[{text:'$.x'},{text:'$.y'},{text:'$.z'}],sep:' · '}, {}, {x:'Kind',y:' ',z:'Profile'})"),
      ).toBe('Kind · Profile');
      const target = w.document.querySelector('[data-act="workOpen"][data-id="global-work"]');
      expect(target).not.toBeNull();
      target.click();
      await vi.waitFor(() =>
        expect(action).toHaveBeenCalledWith('workOpen', expect.objectContaining({ id: 'global-work' }), undefined),
      );
    } finally {
      dom.window.close();
    }
  });

  it('uses the r114 report collection and actual telemetry condition without sample facts', async () => {
    const detail = {
      id: 'article-owner',
      title: 'Owner article',
      body: 'Owner body',
      reports: [] as { title: string; sub: string }[],
    };
    const obs = {
      views: [],
      stats: [],
      secs: [],
      cfg: [{ name: 'OWNER_CONFIG', value: 'Owner configuration', set: true, description: '' }],
      telemetryOff: false,
    };
    const { dom, w, port } = await boot(undefined, undefined, undefined, {
      workbenchState: { sigDetail: null },
      cafeWsSignals: { detail },
      cafeWsOps: { cur: 'obs', sections: [], obs },
    });
    try {
      const host = w.document.createElement('div');
      w.document.body.append(host);
      host.innerHTML = runInContext("pdlView('signal.article')", dom.getInternalVMContext());
      const title = runInContext("tc('wsSignals.report')", dom.getInternalVMContext());
      expect(host.textContent).not.toContain(title);
      expect(host.textContent).not.toContain('rpt_2b81');
      detail.reports = [{ title: 'Owner research report', sub: 'ready · 2026-11-03' }];
      w.clowderChat.update(port);
      await w.__settled();
      host.innerHTML = runInContext("pdlView('signal.article')", dom.getInternalVMContext());
      expect(host.textContent).toContain('Owner research report');
      host.innerHTML = runInContext("pdlView('cafe.ws.ops')", dom.getInternalVMContext());
      host.querySelector('[data-k="obs-cfg"]').click();
      host.innerHTML = runInContext("pdlView('cafe.ws.ops')", dom.getInternalVMContext());
      expect(host.textContent).toContain('Owner configuration');
      expect(host.querySelector('.notice')).toBeNull();
      obs.telemetryOff = true;
      w.clowderChat.update(port);
      await w.__settled();
      host.innerHTML = runInContext("pdlView('cafe.ws.ops')", dom.getInternalVMContext());
      expect(host.textContent).toContain(w.eval("tc('wsOps.telemetryOff')"));
    } finally {
      dom.window.close();
    }
  });

  it('mounts the r114 preview frame and forwards only its own raw message source to the application', async () => {
    const { dom, w, action } = await boot(
      undefined,
      undefined,
      undefined,
      {
        previewState: {
          tabs: [{ id: 'preview-owner', port: '3011', path: '/owner' }],
          console: [],
          active: 'preview-owner',
          consoleOpen: false,
          filter: 'all',
          warn: '',
        },
      },
      undefined,
      {},
      {
        preview: {
          gateway: { load: '', port: 4100 },
          discovered: { load: '', services: [] },
          health: { key: 'pdl-test:3011', reachable: true },
          pending: null,
          hmr: 'connected',
          receipt: null,
          console: [],
          warn: '',
          pendingAuto: null,
          target: undefined,
          src: 'https://preview.test/owner',
          ready: true,
          capturing: false,
          threadId: 'pdl-test',
        },
      },
    );
    try {
      runInContext("ENGINE_PARTS.openTab('panel','preview')", dom.getInternalVMContext());
      await w.__settled();
      const frame = w.document.querySelector('iframe[data-frame-on-message="pvFrameMessage"]');
      expect(frame.src).toBe('https://preview.test/owner');
      expect(frame.hasAttribute('srcdoc')).toBe(false);
      expect(frame.dataset.frameKey).toBe('preview');
      const post = vi.spyOn(frame.contentWindow, 'postMessage').mockImplementation(() => {});
      for (const [v, op] of [
        ['back', 'back'],
        ['fwd', 'forward'],
        ['reload', 'reload'],
      ]) {
        const button = w.document.querySelector(`[data-act="pvNav"][data-v="${v}"]`);
        expect(button).not.toBeNull();
        button.click();
        await vi.waitFor(() =>
          expect(post).toHaveBeenLastCalledWith(
            {
              source: 'cat-cafe-preview',
              type: 'navigate',
              op,
            },
            '*',
          ),
        );
      }
      expect(post).toHaveBeenCalledTimes(3);
      w.eval('render(true)');
      await w.__settled();
      expect(w.document.querySelector('iframe[data-frame-key="preview"]')).toBe(frame);
      frame.dispatchEvent(new w.Event('load'));
      expect(frame.src).toBe('https://preview.test/owner');
      expect(post).toHaveBeenCalledTimes(3);
      const mounted = action.mock.calls.find((c) => c[0] === 'previewFrame');
      expect(mounted?.[1]).toEqual({});
      expect(mounted?.[2] === frame).toBe(true);
      action.mockClear();
      const data = { source: 'cat-cafe-bridge', type: 'console', level: 'log', args: ['Owner frame'], timestamp: 1 };
      w.dispatchEvent(new w.MessageEvent('message', { data, origin: 'https://preview.test', source: w }));
      await Promise.resolve();
      expect(action.mock.calls.some((c) => c[0] === 'pvFrameMessage')).toBe(false);
      const event = new w.MessageEvent('message', {
        data,
        origin: 'https://preview.test',
        source: frame.contentWindow,
      });
      w.dispatchEvent(event);
      await vi.waitFor(() =>
        expect(action.mock.calls.some((c) => c[0] === 'pvFrameMessage' && c[1].event === event && c[2] === frame)).toBe(
          true,
        ),
      );
    } finally {
      dom.window.close();
    }
  });
  it('passes raw ANSI output through the copied terminal io to the platform and returns control input without replacing its screen', async () => {
    const bench = fixtureWorkbenchSource(),
      terminalSource = fixtureTerminalSource();
    bench.workspace.worktreeId = 'wt';
    const { dom, w, action, terminals } = await boot(
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      {},
      {
        workbench: bench,
        terminal: terminalSource,
      },
    );
    try {
      runInContext("ENGINE_PARTS.openTab('panel','terminal')", dom.getInternalVMContext());
      await new Promise((resolve) => setTimeout(resolve, 0));
      const screen = w.document.querySelector('[data-terminal="pty-real"]');
      expect(screen).not.toBeNull();
      terminalSource.mine.output += '\u001b[31';
      w.clowderChat.emit('terminal:output', { id: 'pty-real', data: '\u001b[31' });
      terminalSource.mine.output += 'mprogress\rOK\u001b[K';
      w.clowderChat.emit('terminal:output', { id: 'pty-real', data: 'mprogress\rOK\u001b[K' });
      const terminal = terminals.get('pty-real')!;
      expect(terminal.write.mock.calls.slice(-2)).toEqual([['\u001b[31'], ['mprogress\rOK\u001b[K']]);
      terminal.data!('\u0003');
      terminal.resize!({ cols: 100, rows: 30 });
      await vi.waitFor(() =>
        expect(action).toHaveBeenCalledWith('terminal:resize', { id: 'pty-real', cols: 100, rows: 30 }),
      );
      await vi.waitFor(() =>
        expect(
          action.mock.calls.some(
            ([name, args]) => name === 'terminal:input' && args.id === 'pty-real' && args.data === '\u0003',
          ),
        ).toBe(true),
      );
      expect(w.document.querySelector('[data-terminal="pty-real"]')).toBe(screen);
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });

  it('closes the task dialog while its owner works and reopens it with the draft on failure', async () => {
    const { dom, w, action } = await boot();
    let done!: (value: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      done = resolve;
    });
    action.mockImplementation((name) => (name === 'taskCreate' ? pending : undefined));
    try {
      runInContext("A.dialog({kind:'task'})", dom.getInternalVMContext());
      w.document.getElementById('dlg-in').value = 'Owner task';
      w.document
        .querySelector('[data-form="dialog"]')
        .dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
      expect(w.eval('S.dialog')).toBeNull();
      done(false);
      await pending;
      await vi.waitFor(() => expect(w.document.querySelector('[data-form="dialog"]')).not.toBeNull());
      expect(w.document.getElementById('dlg-in').value).toBe('Owner task');
    } finally {
      done(false);
      await pending;
      await w.__settled();
      dom.window.close();
    }
  });

  it('closes entity removal confirmation while the real terminal owner is pending', async () => {
    const bench = fixtureWorkbenchSource();
    bench.workspace.worktreeId = 'wt';
    const { dom, w, action } = await boot(
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      {},
      {
        workbench: bench,
        terminal: fixtureTerminalSource(),
      },
    );
    let done!: () => void;
    const pending = new Promise<void>((resolve) => {
      done = resolve;
    });
    action.mockImplementation((name) => (name === 'terminal:close' ? pending : undefined));
    try {
      const host = w.document.createElement('div');
      host.innerHTML = runInContext("pdlView('ws.terminal')", dom.getInternalVMContext());
      w.document.body.append(host);
      host.querySelector('[data-act="remove"][data-entity="term"]').click();
      w.document
        .querySelector('[data-form="dialog"]')
        .dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
      expect(w.eval('S.dialog')).toBeNull();
    } finally {
      done();
      await pending;
      await new Promise((resolve) => setTimeout(resolve, 0));
      await w.__settled();
      dom.window.close();
    }
  });

  it.each([
    'sys:1',
    'pkg:test-overlay',
  ])('renders partial replay, retry and existing player controls in %s', async (theme) => {
    const state = { sigView: 'sources', sigSel: {}, teamSub: null };
    const replayData = fixtureData();
    const replayEvents = replayData.messages.map((message, index) => ({
      index,
      eventNo: index,
      timestamp: message.timestamp,
      type: 'message',
      role: message.type,
      catId: message.catId,
      content: message.content,
    }));
    const { dom, w, data, action } = await boot(
      undefined,
      (data) => {
        data.threads[0].title = 'Owner replay';
      },
      undefined,
      {
        workbenchState: state,
        signalArticles: [],
        signalSources: [{ id: 'source-owner', enabled: true }],
        cafeWsSignals: {
          load: '',
          views: [],
          sources: {
            fetchRes: {
              newArticles: 2,
              fetchedArticles: 3,
              duplicateArticles: 1,
              errors: [{ source: 'source-owner', message: 'Owner fetch error' }],
            },
            groups: [
              {
                tier: 1,
                rows: [
                  {
                    id: 'source-owner',
                    name: 'Owner research feed',
                    enabled: true,
                    type: 'rss',
                    url: 'https://owner.test/feed',
                    lastFetchedAt: null,
                    tags: [],
                  },
                ],
              },
            ],
          },
        },
      },
      (port) => {
        const get = port.get;
        port.get = async (path, params) =>
          path === '/api/config/console-themes' ? { themes: { active: theme, customs: [] } } : get(path, params);
      },
      {},
      {
        replay: {
          thread: replayData.threadId,
          source: 'thread',
          load: '',
          partial: true,
          events: replayEvents,
          engine: {
            state: 'idle',
            speed: 100,
            currentIndex: 1,
            totalEvents: replayEvents.length,
            elapsedMs: 1000,
            totalDurationMs: 1000,
            displayMode: 'cinematic',
            adaptivePacing: true,
            bulletTime: null,
          },
          typingMs: null,
          guideLanguage: 'zh',
          guideScript: [],
          guideHtml: '',
          guideTeam: {},
          messages: replayData.messages,
          chapters: [],
          features: [],
        },
      },
    );
    try {
      const host = w.document.createElement('div');
      w.document.body.append(host);
      if (theme === 'sys:1') {
        host.innerHTML = runInContext("pdlView('cafe.ws.signals')", dom.getInternalVMContext());
        expect(host.textContent).toContain('Owner research feed');
        expect(host.textContent).toContain(w.eval("tc('signals.fetchSummary',2,3,1)"));
        expect(host.textContent).toContain('Owner fetch error');
        host.querySelector('[data-entity="src"]').click();
        await vi.waitFor(() =>
          expect(action).toHaveBeenCalledWith('signalSourceStatus', { id: 'source-owner', enabled: false }, undefined),
        );
      }
      host.innerHTML = runInContext("pdlView('ws.replay')", dom.getInternalVMContext());
      expect(host.textContent).toContain(w.eval("tc('wsReplay.partial')"));
      const retry = host.querySelector('[data-act="refresh"][data-k="replay"]');
      expect(retry).not.toBeNull();
      retry.click();
      await vi.waitFor(() => expect(action).toHaveBeenCalledWith('refresh', { k: 'replay' }, undefined));
      expect(
        [...host.querySelectorAll('[data-stream="theater"] > [data-mid]')].map((e: HTMLElement) => e.dataset.mid),
      ).toEqual(data.messages.map((m) => m.id));
      host.querySelector('[data-act="rpPlay"]').click();
      await vi.waitFor(() => expect(action).toHaveBeenCalledWith('rpPlay', {}, undefined));
      host.remove();
      await w.eval("A.theater({ id:'pdl-test'})");
      await w.__settled();
      const theater = w.document.querySelector('[data-pop="theater"]');
      expect(theater.textContent).toContain('Owner replay');
      expect(
        [...theater.querySelectorAll('[data-stream="theater"] > [data-mid]')].map((m: HTMLElement) => m.dataset.mid),
      ).toEqual(data.messages.map((m) => m.id));
      expect(w.eval('POPUPS.theater')).toBeUndefined();
      theater.querySelector('[data-act="close"]').click();
      await w.__settled();
      expect(w.document.querySelector('[data-pop="theater"]')).toBeNull();
    } finally {
      dom.window.close();
    }
  });

  it('retains the file rename draft and owner rejection in the native entity dialog', async () => {
    const { dom, w, action } = await boot();
    action.mockImplementation((name) =>
      name === 'fileRename' ? Promise.reject(new Error('owner revision conflict')) : undefined,
    );
    try {
      runInContext("A.rename({ entity:'path', id:'src/original.ts' })", dom.getInternalVMContext());
      const input = w.document.querySelector('#dlg-in');
      input.value = 'renamed.ts';
      w.document
        .querySelector('[data-form="dialog"]')
        .dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
      await w.__settled();
      expect(action).toHaveBeenCalledWith('fileRename', { path: 'src/original.ts', v: 'renamed.ts' });
      expect(w.document.querySelector('[data-form="dialog"]').textContent).toContain('owner revision conflict');
      expect(w.document.querySelector('#dlg-in').value).toBe('renamed.ts');
    } finally {
      dom.window.close();
    }
  });

  it('opens and leaves Team details through the native workbench stack', async () => {
    const state = { teamSub: null as string | null, teamByThread: {}, teamV: 'roster' };
    const model = structuredClone(teamModel);
    model.resolution.snapshot.candidates[0].binding.catId = 'codex';
    model.resolution.snapshot.candidates[0].profile.revision.catId = 'codex';
    model.resolution.snapshot.candidates[0].profile.revision.relevantSignals[0].summary = 'Owner applied profile';
    const { dom, w } = await boot(undefined, undefined, undefined, { workbenchState: state }, (port) => {
      Object.assign(port, {
        data: {
          ...fixtureInput(fixtureData()),
          project: { ...ownerData(), team: { value: model, loading: false, error: null } },
        },
      });
    });
    try {
      runInContext("ENGINE_PARTS.openTab('panel','team')", dom.getInternalVMContext());
      w.document.querySelector('[data-act="wsSub"][data-k="team"]').click();
      await w.__settled();
      expect(state.teamSub).toBe('m:codex');
      expect(w.document.body.textContent).toContain('Owner applied profile');
      expect(w.document.body.textContent).not.toContain('t:');
      w.document.querySelector('[data-act="back"][data-c="panel/team"]').click();
      await w.__settled();
      expect(state.teamSub).toBeNull();
      const restored = w.document.querySelector('[data-view="cafe.ws.team"]').textContent;
      expect(restored).toContain(w.eval('VM.cafeWsTeam().roster.items[0].name'));
      expect(w.eval('VM.cafeWsTeam().roster.items[0].good')).toBe('Owner applied profile');
      expect(w.eval('VM.cafeWsTeam().detail')).toBeUndefined();
    } finally {
      dom.window.close();
    }
  });

  it('retains terminal deletion confirmation and the exact owner rejection', async () => {
    const bench = fixtureWorkbenchSource();
    bench.workspace.worktreeId = 'wt';
    const { dom, w, action } = await boot(
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      {},
      {
        workbench: bench,
        terminal: fixtureTerminalSource('pty-owner'),
      },
    );
    action.mockImplementation((name) =>
      name === 'terminal:close' ? Promise.reject(new Error('PTY owner busy')) : undefined,
    );
    try {
      const host = w.document.createElement('div');
      host.innerHTML = runInContext("pdlView('ws.terminal')", dom.getInternalVMContext());
      w.document.body.append(host);
      host.querySelector('[data-act="remove"][data-entity="term"]').click();
      w.document
        .querySelector('[data-form="dialog"]')
        .dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
      await w.__settled();
      expect(w.document.querySelector('[data-form="dialog"]').textContent).toContain('PTY owner busy');
    } finally {
      dom.window.close();
    }
  });

  it('paints the entire shell and chat from the copied theme, including rich-body platform calls', async () => {
    const { dom, w, port } = await boot();
    try {
      expect(w.document.querySelector('.rail')).not.toBeNull();
      expect(w.document.querySelector('.nav')).not.toBeNull();
      expect(w.document.querySelector('#stream')).not.toBeNull();
      expect(w.document.querySelectorAll('#stream [data-stream] > .cafe-m[data-mid]').length).toBe(2);
      expect(w.document.querySelector('#chat-input')).not.toBeNull();
      await vi.waitFor(() => expect(port.richRender).toHaveBeenCalledWith('math', 'x^2+y^2=z^2', false));
      await vi.waitFor(() => expect(w.document.querySelector('.md-rich[data-done]')).not.toBeNull());
      expect(w.document.body.textContent).not.toContain('t:');
    } finally {
      dom.window.close();
    }
  });

  it('uses the full-window export frame, exact mids and the same readonly message nodes', async () => {
    // The host binds no project data in export mode; the page still settles.
    const { dom, w } = await boot(['reply-1'], undefined, undefined, {}, (port) => {
      Object.defineProperty(port, 'data', {
        value: { ...Reflect.get(port, 'data'), project: undefined },
        writable: true,
      });
    });
    try {
      // A sender named by id resolves without the plugin list (this threw inside every render frame, so __settled never came).
      expect(w.eval("fromOf('codex').kind")).toBe('agent');
      const frame = w.document.querySelector('[data-view="thread.export"]');
      expect(frame).not.toBeNull();
      expect(
        [...frame.querySelectorAll('[data-stream="export"] > [data-mid]')].map((e: HTMLElement) => e.dataset.mid),
      ).toEqual(['reply-1']);
      expect(frame.querySelectorAll('#chat-input, .cafe-acts').length).toBe(0);
      expect(w.location.hash).toBe('#export-pdl-test');
      expect(runInContext("navStack('window').map(function(x){return x.f;})", dom.getInternalVMContext())).toEqual([
        'node:thread.export',
      ]);
    } finally {
      dom.window.close();
    }
  });

  it('preserves the typed work reference through the actual copied canon button', async () => {
    const reference = { contentRef: 'work-one', ownerRevision: 3 };
    const { dom, w, action } = await boot(
      undefined,
      (_data, ui) => {
        ui.lb = { mid: '', block: '', i: 0 };
      },
      undefined,
      {},
      undefined,
      {},
      { reviews: contentRuntimeReviews() },
    );
    try {
      const host = w.document.createElement('div');
      host.innerHTML = runInContext("pdlView('work.body')", dom.getInternalVMContext());
      w.document.body.append(host);
      const button = host.querySelector('[data-act="assetCanonRead"]');
      expect(button).not.toBeNull();
      button.click();
      await vi.waitFor(() => expect(action.mock.calls.some((args) => args[0] === 'assetCanonRead')).toBe(true));
      expect(action.mock.calls.find((args) => args[0] === 'assetCanonRead')?.[1].reference).toEqual(reference);
    } finally {
      dom.window.close();
    }
  });

  it('preserves the contracted annotationId through the actual copied review judgment button', async () => {
    const view = structuredClone(artworkReviewFixture);
    const original = view.review.rounds[0];
    original.annotations = [
      {
        id: 'annotation-one',
        body: 'Original annotation',
        state: 'open',
        author: { kind: 'human', actorId: 'operator' },
        anchor: { kind: 'image-region', x: 1, y: 1, width: 5, height: 5 },
        createdAt: original.openedAt,
        updatedAt: original.openedAt,
        replies: [],
      },
    ];
    original.state = 'superseded';
    view.review.revision = 2;
    view.review.rounds.push({
      ...original,
      number: 2,
      state: 'awaiting_human',
      asset: { ...original.asset, ownerRevision: 2 },
      annotations: [],
      responses: [{ annotationId: 'annotation-one', disposition: 'addressed', explanation: 'Owner result' }],
      responseSource: { round: 1, ownerRevision: 1, reviewRevision: 1 },
    });
    const { dom, w, action } = await boot(
      undefined,
      (_data, ui) => {
        ui.review = { work: 'work-one', round: 2, draft: null, edit: null, compare: null, markup: null };
      },
      undefined,
      {},
      undefined,
      {},
      { reviews: contentRuntimeReviews(view) },
    );
    try {
      const host = w.document.createElement('div');
      host.innerHTML = runInContext("pdlView('media.review')", dom.getInternalVMContext());
      w.document.body.append(host);
      const button = host.querySelector('[data-act="reviewJudge"]');
      expect(button).not.toBeNull();
      button.click();
      await vi.waitFor(() => expect(action.mock.calls.some((args) => args[0] === 'reviewJudge')).toBe(true));
      expect(action.mock.calls.find((args) => args[0] === 'reviewJudge')?.[1].annotationId).toBe('annotation-one');
    } finally {
      dom.window.close();
    }
  });

  it('settles only after an asynchronous rich-body render is complete (r111 contract)', async () => {
    let resolve!: (html: string) => void;
    const pending = new Promise<string>((done) => {
      resolve = done;
    });
    const { dom, w } = await boot(['reply-1'], undefined, () => pending);
    try {
      let settled = false;
      const ready = w.__settled().then(() => {
        settled = true;
      });
      await new Promise((done) => setTimeout(done, 80));
      expect(settled).toBe(false);
      resolve('<math><mi>x</mi></math>');
      await ready;
      expect(w.document.querySelector('[data-view="thread.export"] .md-rich[data-done]')).not.toBeNull();
    } finally {
      resolve('<math><mi>x</mi></math>');
      await pending;
      await new Promise((done) => setTimeout(done, 0));
      dom.window.close();
    }
  });

  it('renders rich card body, user attachments, sandbox widgets and multi-choice coordinates from r111', async () => {
    const { dom, w } = await boot(undefined, (data, ui) => {
      data.messages[0].contentBlocks = [
        { type: 'image', url: '/uploads/example.png', alt: '附件图片' },
        { type: 'file', url: '/uploads/report.pdf', fileName: 'report.pdf', mimeType: 'application/pdf', fileSize: 12 },
      ];
      data.messages[1].extra = {
        rich: {
          v: 1,
          blocks: [
            {
              id: 'body',
              v: 1,
              kind: 'card',
              title: '富卡',
              bodyMarkdown: '**卡片正文**',
              fields: [{ label: '字段', value: '值' }],
            },
            { id: 'widget', v: 1, kind: 'html_widget', title: '嵌入', html: '<p>widget</p>' },
            {
              id: 'choice',
              v: 1,
              kind: 'interactive',
              interactiveType: 'multi-select',
              options: [
                { id: 'a', label: 'A' },
                { id: 'b', label: 'B' },
              ],
            },
          ],
        },
      };
      ui.multi = true;
      ui.picked['reply-1'] = { text: false, blocks: { body: true } };
    });
    try {
      const user = w.document.querySelector('[data-stream] > [data-mid="user-1"]');
      expect(user.querySelector('img[src="https://api.test/uploads/example.png"]')).not.toBeNull();
      expect(user.textContent).toContain('report.pdf');
      const reply = w.document.querySelector('[data-stream] > [data-mid="reply-1"]');
      expect(reply.textContent).toContain('消息已接入');
      expect(reply.textContent).toContain('卡片正文');
      expect(reply.textContent).toContain('字段');
      const frame = reply.querySelector('iframe');
      expect(frame.getAttribute('srcdoc')).toContain('widget');
      expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');
      const choices = [...reply.querySelectorAll('[data-act="richPick"]')];
      expect(choices).toHaveLength(2);
      expect(choices[0].dataset).toMatchObject({ mid: 'reply-1', b: 'choice', v: 'a' });
      expect(reply.querySelector('[data-act="richRandom"]')).toBeNull();
      expect(reply.querySelector('[data-act="cafePick"][data-b="body"]')).not.toBeNull();
    } finally {
      dom.window.close();
    }
  });

  it('keeps an absent completion idle and still accepts and clears a matching completion', async () => {
    const { dom, w } = await boot();
    try {
      const input = w.document.getElementById('chat-input');
      const ghost = input.parentElement.querySelector('.ta-ghost');
      w.eval("TA_COMPLETE['chat-input']=['continue']");
      const observer = new w.MutationObserver(() => {});
      observer.observe(ghost, { childList: true, subtree: true });
      input.value = 'unmatched';
      input.setSelectionRange(input.value.length, input.value.length);
      w.eval("taGhost(document.getElementById('chat-input'))");
      expect(ghost.textContent).toBe('');
      expect(observer.takeRecords()).toHaveLength(0);
      input.focus();
      input.value = 'co';
      input.setSelectionRange(2, 2);
      w.eval("taGhost(document.getElementById('chat-input'))");
      expect(ghost.children[1].textContent).toBe('ntinue');
      expect(input.dataset.ghost).toBe('continue');
      input.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      expect(input.value).toBe('continue');
      expect(ghost.textContent).toBe('');
      expect(input.dataset.ghost).toBeUndefined();
      observer.disconnect();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });

  it('preserves the other-choice input during IME composition and further typing', async () => {
    const { dom, w, ui, data, push } = await boot(undefined, (data, state) => {
      data.messages[1].extra = {
        rich: {
          v: 1,
          blocks: [
            {
              id: 'ime-choice',
              v: 1,
              kind: 'interactive',
              interactiveType: 'select',
              options: [{ id: 'other', label: 'Other', customInput: true }],
            },
          ],
        },
      };
      state.f['pick:reply-1:ime-choice'] = ['other'];
    });
    try {
      const id = 'pick-reply-1:ime-choice-t';
      const input = w.document.getElementById(id);
      const submit = () => w.document.querySelector('[data-act="richSubmit"]');
      expect(input).not.toBeNull();
      expect(submit().disabled).toBe(true);
      input.focus();
      input.dispatchEvent(new w.CompositionEvent('compositionstart', { bubbles: true }));
      input.value = 'y';
      input.dispatchEvent(new w.InputEvent('input', { bubbles: true, data: 'y', isComposing: true }));
      expect(w.document.getElementById(id) === input).toBe(true);
      expect(w.document.activeElement === input).toBe(true);
      await w.__settled();
      w.eval(
        'window.cardInputRenders=0; var cardRender=render; render=function(){window.cardInputRenders++;return cardRender.apply(this,arguments);}; window.cardStreamReads=0; var cardStream=VM.chatStream; VM.chatStream=function(){window.cardStreamReads++;return cardStream.apply(this,arguments);};',
      );
      const changes: unknown[] = [];
      const observer = new w.MutationObserver((items: unknown[]) => changes.push(...items));
      observer.observe(w.document.body, { subtree: true, childList: true, attributes: true, characterData: true });
      input.value = 'yu';
      input.dispatchEvent(new w.InputEvent('input', { bubbles: true, data: 'u', isComposing: true }));
      input.value = '语';
      input.dispatchEvent(new w.InputEvent('input', { bubbles: true, data: '语', isComposing: true }));
      input.dispatchEvent(new w.CompositionEvent('compositionend', { bubbles: true, data: '语' }));
      expect(ui.f[id]).toBe('语');
      expect(submit().disabled).toBe(false);
      const committed = w.document.getElementById(id);
      committed.value = '语音';
      committed.dispatchEvent(new w.InputEvent('input', { bubbles: true, data: '音', isComposing: false }));
      expect(ui.f[id]).toBe('语音');
      expect(w.document.getElementById(id) === committed).toBe(true);
      await w.__settled();
      observer.disconnect();
      expect(w.cardInputRenders).toBe(0);
      expect(w.cardStreamReads).toBe(0);
      expect(changes).toHaveLength(0);
      const next = w.document.getElementById(id);
      next.focus();
      next.dispatchEvent(new w.CompositionEvent('compositionstart', { bubbles: true }));
      next.value = '语音y';
      next.dispatchEvent(new w.InputEvent('input', { bubbles: true, data: 'y', isComposing: true }));
      data.messages[0].content += ' new push';
      push();
      await w.__settled();
      expect(w.document.getElementById(id) === next).toBe(true);
      expect(next.value).toBe('语音y');
      next.value = '语音语';
      next.dispatchEvent(new w.InputEvent('input', { bubbles: true, data: '语', isComposing: true }));
      next.dispatchEvent(new w.CompositionEvent('compositionend', { bubbles: true, data: '语' }));
      expect(ui.f[id]).toBe('语音语');
      const cleared = w.document.getElementById(id);
      cleared.value = '';
      cleared.dispatchEvent(new w.InputEvent('input', { bubbles: true }));
      expect(submit().disabled).toBe(true);
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });

  it('sends input through the registered action without replacing the active textarea', async () => {
    const { dom, w, data, action } = await boot();
    try {
      const input = w.document.getElementById('chat-input');
      input.focus();
      input.value = '真实输入';
      input.dispatchEvent(new w.Event('input', { bubbles: true }));
      await vi.waitFor(() =>
        expect(action).toHaveBeenCalledWith('compose', { v: '真实输入', pos: '4', composing: '0' }),
      );
      data.input = '真实输入';
      w.clowderChat.update();
      expect(w.document.getElementById('chat-input')).toBe(input);
      input.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await vi.waitFor(() => expect(action.mock.calls.some((args) => args[0] === 'send')).toBe(true));
    } finally {
      dom.window.close();
    }
  });

  it('keeps IME composition in the textarea and commits the composed text once', async () => {
    const { dom, w, action } = await boot();
    try {
      const input = w.document.getElementById('chat-input');
      input.focus();
      input.value = 'ni';
      input.dispatchEvent(new w.CompositionEvent('compositionstart', { bubbles: true }));
      input.dispatchEvent(new w.InputEvent('input', { bubbles: true, data: 'ni', isComposing: true }));
      await vi.waitFor(() => expect(action).toHaveBeenCalledWith('compose', { v: 'ni', pos: '2', composing: '1' }));

      // A render carrying the old draft must not replace the composing textarea.
      w.eval("CS.draft['chat-input'] = ''");
      w.eval('render(true)');
      expect(w.document.getElementById('chat-input')).toBe(input);
      expect(input.value).toBe('ni');

      input.value = '你';
      input.dispatchEvent(new w.CompositionEvent('compositionend', { bubbles: true, data: '你' }));
      input.dispatchEvent(new w.InputEvent('input', { bubbles: true, data: '你', isComposing: false }));
      await vi.waitFor(() => expect(action).toHaveBeenCalledWith('compose', { v: '你', pos: '1', composing: '0' }));
      w.eval("CS.draft['chat-input'] = '你'");
      w.eval('render(true)');
      expect(input.value).toBe('你');
      await w.__settled();
    } finally {
      dom.window.close();
    }
  });

  it('replaces a composing textarea when the conversation changes without compositionend', async () => {
    const { dom, w, data, ui, port, action } = await boot(undefined, (data) => {
      data.threads.push({ ...data.threads[0], id: 'thread-after-composition' });
    });
    try {
      const input = w.document.getElementById('chat-input');
      input.focus();
      input.value = 'ni';
      input.dispatchEvent(new w.CompositionEvent('compositionstart', { bubbles: true }));
      input.dispatchEvent(new w.InputEvent('input', { bubbles: true, data: 'ni', isComposing: true }));
      await vi.waitFor(() => expect(action).toHaveBeenCalledWith('compose', { v: 'ni', pos: '2', composing: '1' }));

      ui.draft = { 'chat-input': '新会话的草稿' };
      data.threadId = 'thread-after-composition';
      port.threadId = data.threadId;
      port.data = { ...port.data, chat: fixtureInput(data).chat };
      port.sidebarData = fixtureSidebar(data);
      w.clowderChat.update(port);
      await w.__settled();
      const incoming = w.document.getElementById('chat-input');
      expect(input.isConnected).toBe(false);
      expect(incoming.value).toBe('新会话的草稿');
      expect(action.mock.calls.filter(([name]) => name === 'compose')).toHaveLength(1);
    } finally {
      dom.window.close();
    }
  });

  it('binds export filtering and file-context input through the existing VM and popup declarations', async () => {
    const { dom, w, data, ui, action, push } = await boot();
    try {
      const items = runInContext(
        "S.exportMids = ['reply-1']; VM.threadExport().items.map(function(x){ return x.mid; })",
        dom.getInternalVMContext(),
      );
      expect(Array.from(items)).toEqual(['reply-1']);
      data.contextSearch = { query: '', files: [], worktreeId: 'owner-worktree' };
      ui.pop = { kind: 'ctx' };
      push();
      await w.__settled();
      const input = w.document.getElementById('ctx-q');
      input.value = 'README';
      input.dispatchEvent(new w.Event('input', { bubbles: true }));
      await vi.waitFor(() => expect(action).toHaveBeenCalledWith('contextSearch', { q: 'README' }, undefined));
      data.contextSearch = { query: 'README', files: [{ path: 'docs/README.md' }], worktreeId: 'owner-worktree' };
      push();
      await w.__settled();
      const contextFile = w.eval('VM.chatPop().contexts.find(x=>x.path==="docs/README.md")');
      const file = w.document.querySelector('[data-act="cafeTypedPick"][data-i="' + contextFile.index + '"]');
      expect(w.eval('VM.chatPop().contexts[Number(' + file.dataset.i + ')].path')).toBe('docs/README.md');
    } finally {
      dom.window.close();
    }
  });

  it('requires an explicit receiver and forwards canonical message ids through the existing modal row control', async () => {
    const { dom, w, data, ui, action, push } = await boot();
    try {
      expect(w.eval("POPUPS['chat.modal']")).toBeUndefined();
      expect(w.eval("PDL_POPUPS['chat.modal'].view")).toBe('chat.modal');
      expect(w.eval("PDL_POPUPS['chat.modal'].when")).toBe('cs.modal');
      data.threads.push({ ...data.threads[0], id: 'target-thread', title: '接收对话' });
      ui.picked['reply-1'] = { text: true, blocks: {} };
      push();
      runInContext("A.modal({v:'forward',id:'multi'})", dom.getInternalVMContext());
      expect(w.document.querySelector('[data-pop="chat.modal"] .dialog-body')?.textContent).toContain('接收对话');
      expect(w.document.querySelector('form[data-form="cafeModal"] button[type="submit"]').disabled).toBe(true);
      const row = w.document.querySelector('[data-path="cs.modal.to"][data-v="target-thread"]');
      row.click();
      expect(ui.modal?.cats).toEqual(['codex']);
      expect(w.document.querySelector('#forward-cats')).toBeNull();
      w.document
        .querySelector('form[data-form="cafeModal"]')
        .dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
      await vi.waitFor(() =>
        expect(action).toHaveBeenCalledWith('forward', {
          to: 'target-thread',
          cats: '["codex"]',
          mids: '["reply-1"]',
          partial: 'true',
        }),
      );
      await vi.waitFor(() => expect(ui.modal).toBeNull());
    } finally {
      dom.window.close();
    }
  });

  it('keeps the declared forwarding dialog busy, shows its own owner error and retries with the same selection', async () => {
    const { dom, w, data, ui, action, push } = await boot();
    try {
      data.threads.push({ ...data.threads[0], id: 'target-thread', title: 'Owner target' });
      ui.multi = true;
      ui.picked['reply-1'] = { text: true, blocks: {} };
      push();
      w.eval("A.modal({v:'forward',id:'multi'}); A.set({path:'cs.modal.to',v:'target-thread'});");
      const submit = () => w.document.querySelector('form[data-form="cafeModal"] button[type="submit"]');
      for (const blocked of [undefined, true, false]) {
        data.forwardingBlocked = blocked;
        push();
        await w.__settled();
        expect(submit().disabled).toBe(blocked !== false);
      }
      let reject!: (error: Error) => void;
      action.mockImplementation((name) =>
        name === 'forward'
          ? new Promise((_, fail) => {
              reject = fail;
            })
          : undefined,
      );
      const form = w.document.querySelector('form[data-form="cafeModal"]');
      form.dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
      form.dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(ui.modal?.busy).toBe(true));
      expect(action.mock.calls.filter(([name]) => name === 'forward')).toHaveLength(1);
      expect(submit().disabled).toBe(true);
      reject(new Error('Owner rejected forwarding'));
      await vi.waitFor(() =>
        expect(w.document.querySelector('[data-pop="chat.modal"] .dialog-body .ws-danger')?.textContent).toBe(
          'Owner rejected forwarding',
        ),
      );
      expect(ui.modal).toMatchObject({ to: 'target-thread', cats: ['codex'], messageIds: ['reply-1'], busy: false });
      expect(ui.picked['reply-1']).toBeTruthy();
      action.mockImplementation(async (name) => (name === 'forward' ? 'owner-message-bundle' : undefined));
      submit().click();
      await vi.waitFor(() => expect(ui.modal).toBeNull());
      expect(ui.multi).toBe(false);
      expect(ui.picked).toEqual({});
      expect(action.mock.calls.filter(([name]) => name === 'forward').map(([, args]) => args)).toEqual([
        { to: 'target-thread', cats: '["codex"]', mids: '["reply-1"]', partial: 'true' },
        { to: 'target-thread', cats: '["codex"]', mids: '["reply-1"]', partial: 'true' },
      ]);
    } finally {
      dom.window.close();
    }
  });

  it('closes chat.modal through the declared cancel and Esc exits without sending', async () => {
    const { dom, w, ui, action } = await boot();
    try {
      for (const exit of ['cancel', 'esc']) {
        w.eval("A.modal({v:'forward',id:'msg',i:1})");
        await w.__settled();
        expect(ui.modal).not.toBeNull();
        if (exit === 'cancel') w.document.querySelector('[data-act="close"][data-popup="chat.modal"]').click();
        else w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await vi.waitFor(() => expect(ui.modal).toBeNull());
      }
      expect(action.mock.calls.filter(([name]) => name === 'forward')).toEqual([]);
    } finally {
      dom.window.close();
    }
  });

  it.each([
    { kind: 'queueRecallAppend', args: {} },
    { kind: 'fileOverwrite', args: { name: 'owner.txt' } },
    { kind: 'memoryWiden', args: { source: 'private', target: 'public' } },
    { kind: 'threadStorageTrash', args: { title: '会话夹具', transcript: true, worktrees: 1 } },
    {
      kind: 'routingRedirect',
      args: {
        code: 'ROUTING_CONFIRMATION_REQUIRED',
        error: 'recipient unavailable',
        unavailable: [{ catId: 'dsh', displayName: 'Unavailable member' }],
        targets: [{ catId: 'kimi', displayName: 'Suggested member' }],
      },
    },
  ])('resolves $kind only from its declared engine dialog decision', async ({ kind, args }) => {
    const { dom, w } = await boot(undefined, (data) => {
      data.input = 'Keep this draft';
    });
    try {
      const cancelled = w.clowderChat.confirm(kind, args);
      expect(w.document.querySelector('.dialog [type="submit"]')).not.toBeNull();
      if (kind === 'fileOverwrite') expect(w.document.querySelector('.dialog')?.textContent).toContain('owner.txt');
      if (kind === 'threadStorageTrash') {
        const dialog = w.document.querySelector('.dialog')?.textContent;
        expect(dialog).toContain('会话夹具');
        expect(dialog).toContain('宿主执行记录会一并移入');
        expect(dialog).toContain('关联工位继续在工位管理中单独处置');
      }
      if (kind === 'routingRedirect') {
        expect(w.document.querySelector('.dialog')?.textContent).toContain('Unavailable member');
        expect(w.document.querySelector('.dialog')?.textContent).toContain('Suggested member');
        expect(w.eval('S.dialog.args')).toEqual(args);
      }
      runInContext("A.close({path:'s.dialog'})", dom.getInternalVMContext());
      await expect(cancelled).resolves.toBe(false);
      expect(w.document.getElementById('chat-input').value).toBe('Keep this draft');
      const accepted = w.clowderChat.confirm(kind, args);
      const form = w.document.querySelector('form[data-form="dialog"]');
      expect(form).not.toBeNull();
      form.dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
      await expect(accepted).resolves.toBe(true);
    } finally {
      dom.window.close();
    }
  });

  it('leaves text paste native while forwarding image paste through the application port', async () => {
    const { dom, w, port } = await boot();
    try {
      const input = w.document.getElementById('chat-input');
      const plain = new w.Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(plain, 'clipboardData', { value: { files: [], getData: () => 'plain text' } });
      input.dispatchEvent(plain);
      expect(plain.defaultPrevented).toBe(false);
      const image = new w.File(['image'], 'image.png', { type: 'image/png' });
      const paste = new w.Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(paste, 'clipboardData', { value: { files: [image], getData: () => '' } });
      input.dispatchEvent(paste);
      expect(paste.defaultPrevented).toBe(true);
      expect(port.attach).toHaveBeenCalledWith([image]);
    } finally {
      dom.window.close();
    }
  });
});

function advancedMemberMetadata() {
  return {
    accounts: [],
    templates: [],
    blank: initialState(),
    codex: { sandboxMode: 'workspace-write', approvalPolicy: 'on-request' },
    clients: CLIENT_OPTIONS.map((client) => ({
      id: client.value,
      label: client.label,
      carriers: carrierOptionsForClient(client.value).map((row) => [row.value, row.label]),
      accounts: [],
    })),
    strategies: [] as unknown[],
    runtimes: [] as unknown[],
    libraries: [] as unknown[],
    implicitBindings: [] as { clientId: string; carrier: string; ref: string }[],
  };
}

it.each([
  { clientId: 'acp', theme: 'sys:1', binding: 'unbound' },
  { clientId: 'acp', theme: 'pkg:v2', binding: 'unbound' },
  { clientId: 'acp', theme: 'sys:1', binding: 'legacy' },
  { clientId: 'acp', theme: 'pkg:v2', binding: 'legacy' },
  { clientId: 'google', theme: 'sys:1', binding: 'implicit' },
  { clientId: 'google', theme: 'pkg:v2', binding: 'implicit' },
  { clientId: 'google', theme: 'pkg:v2', binding: 'unavailable' },
])('shows the eligible AGY accounts for $clientId ($binding) in $theme', async ({ clientId, theme, binding }) => {
  const ref = 'plugin:official.agent-agy/agy';
  const defaults = advancedMemberMetadata();
  const accounts = [
    {
      id: 'agy-ready',
      displayName: 'Fixture ready',
      authType: 'oauth',
      agy: { storage: 'cli_file' },
      agyLoginStatus: 'ready',
    },
    {
      id: 'agy-refresh',
      displayName: 'Fixture refreshable',
      authType: 'oauth',
      agy: { storage: 'cli_file' },
      agyLoginStatus: 'refreshable',
    },
    {
      id: 'agy-unlogged',
      displayName: 'Fixture offline',
      authType: 'oauth',
      agy: { storage: 'cli_file' },
      agyLoginStatus: 'not_logged_in',
    },
    { id: 'ordinary', displayName: 'Fixture generic', authType: 'oauth' },
    { id: 'agy-personal', displayName: 'Fixture personal OAuth', authType: 'oauth' },
  ];
  const runtime = {
    id: ref,
    label: 'Official AGY',
    installed: binding !== 'unavailable',
    clientId: 'google',
    memberCarriers: ['cli', 'acp'],
    isFirstParty: true,
    pluginProtocolVersion: 2,
    models: [],
    acp: { agentProvider: ref, command: 'plugin-agent', startupArgs: [] },
  } satisfies RuntimeChoice;
  const meta = {
    ...defaults,
    accounts,
    implicitBindings: [{ clientId: 'google', carrier: 'acp', ref }],
    runtimes: [{ ...runtime, form: runtimeDefaults(runtime) }],
    clients: defaults.clients.map((client) =>
      client.id === clientId
        ? {
            ...client,
            accounts: ['ordinary'],
            accountsByAgentProvider: {
              [ref]: clientId === 'google' ? ['agy-personal'] : ['agy-ready', 'agy-refresh', 'agy-unlogged'],
            },
          }
        : client,
    ),
  };
  const { dom, w } = await boot(
    undefined,
    (data) => {
      Object.assign(data.cats[0], {
        clientId,
        carrier: 'acp',
        configurationSource: clientId === 'acp' ? 'managed_account' : 'native_tool',
        accountRef: binding === 'legacy' ? 'agy-refresh' : clientId === 'acp' ? 'ordinary' : undefined,
        agentProvider: undefined,
        defaultModel: 'fixture-model',
        roleDescription: 'Existing role description',
        executionApproval: 'ask_user',
        cli: { effort: 'high' },
        acp: { command: 'fixture-acp', startupArgs: ['acp'], ...(binding === 'legacy' && { agentProvider: ref }) },
        ...(clientId === 'google' ? { agyProfile: { enabled: true, carrier: 'acp', profileId: 'fixture' } } : {}),
      });
    },
    undefined,
    {},
    (port) => {
      const { action, get } = port;
      port.get = async (path) =>
        path === '/api/config/console-themes' ? { themes: { active: theme, customs: [] } } : get(path);
      port.action = (name, args, element) => (name === 'membersRead' ? meta : action(name, args, element));
    },
  );
  try {
    expect(w.eval('PACK_LOADED')).toBeNull();
    w.eval('go("member-codex")');
    await w.__settled();
    const option = (id: string) => w.document.querySelector(`#f-acc option[value="${id}"]`) as HTMLOptionElement | null;
    expect(w.document.getElementById('f-runtime')).toBeNull();
    if (binding === 'implicit' || binding === 'legacy') {
      expect(w.eval('VM.member().form.runtimeChoice')).toBe(ref);
      expect(w.eval('VM.member().form.d')).toMatchObject({
        client: clientId,
        via: 'acp',
        acpCmd: 'fixture-acp',
        acpArgs: 'acp',
        model: 'fixture-model',
        role: 'Existing role description',
        effort: 'high',
        executionApproval: 'ask_user',
      });
      const selected = binding === 'implicit' ? 'agy-personal' : 'agy-ready';
      expect(option(selected)?.disabled).toBe(false);
      if (binding === 'implicit') {
        expect(option('agy-ready')).toBeNull();
      } else {
        expect(w.eval('VM.member().form.d.acc')).toBe('agy-refresh');
        expect(option('agy-refresh')?.disabled).toBe(false);
        expect(option('agy-unlogged')?.disabled).toBe(true);
        expect(option('agy-personal')).toBeNull();
      }
      expect(option('ordinary')).toBeNull();
      const field = w.document.getElementById('f-acc');
      field.value = selected;
      field.dispatchEvent(new w.Event('change', { bubbles: true }));
      await w.__settled();
      expect(w.eval('VM.member().form.d.acc')).toBe(selected);
      expect(w.eval('VM.member().form.configurationSource')).toBe('managed_account');
    } else {
      expect(w.eval('VM.member().form.runtimeChoice')).toBe('');
      expect(option('agy-ready')).toBeNull();
      expect(option('agy-personal')).toBeNull();
      expect(option('ordinary')?.disabled).toBe(false);
    }
  } finally {
    dom.window.close();
  }
});

it('keeps an empty member name in the editor until a real name is supplied', async () => {
  const meta = advancedMemberMetadata();
  const { dom, w, action } = await boot(undefined, undefined, undefined, {}, (port) => {
    const previous = port.action;
    port.action = (name, args, element) => (name === 'membersRead' ? meta : previous(name, args, element));
  });
  try {
    w.eval('go("member-codex")');
    await w.__settled();
    const editName = (value: string) => {
      const name = w.document.querySelector('input[data-k="breed"]');
      name.value = value;
      name.dispatchEvent(new w.Event('input', { bubbles: true }));
      expect(w.eval('VM.member().form.d.breed')).toBe(value);
    };
    for (const value of ['', '   ']) {
      editName(value);
      await w.eval('FORMS.member()');
      expect(action).not.toHaveBeenCalledWith('memberSave', expect.anything(), undefined);
      expect(w.document.getElementById('savebar')?.textContent).toContain(
        w.eval("tc('settings.notifications.nameRequired')"),
      );
    }
    editName('New name');
    expect(w.eval('VM.member().form.save.error')).toBeFalsy();
    await w.eval('FORMS.member()');
    expect(action).toHaveBeenCalledWith(
      'memberSave',
      expect.objectContaining({ value: expect.stringContaining('"name":"New name"') }),
      undefined,
    );
  } finally {
    dom.window.close();
  }
});

it('keeps the member save error and uncertain write in the declared save bar and checks before retrying', async () => {
  const meta = advancedMemberMetadata(),
    form = initialState(fixtureData().cats[0]);
  let finish!: (value: unknown) => void;
  const { dom, w, action } = await boot(undefined, undefined, undefined, {}, (port) => {
    const previous = port.action;
    port.action = (name, args, element) => {
      if (name === 'membersRead') return meta;
      if (name === 'memberSave')
        return new Promise((resolve) => {
          finish = resolve;
        });
      return previous(name, args, element);
    };
  });
  try {
    w.eval('go("member-codex")');
    await w.__settled();
    const name = w.document.getElementById('f-name');
    name.value = 'Edited name';
    name.dispatchEvent(new w.Event('input', { bubbles: true }));
    const saving = w.eval('FORMS.member()');
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    expect(w.eval('VM.member().form.save.state')).toBe('saving');
    expect(w.document.getElementById('savebar')?.textContent).toContain(w.eval("tc('memberForm.save.saving')"));
    const pendingWrite = { catId: 'codex', create: false, form, payload: {}, context: {} };
    await w.clowderChat.emit('member:save', {
      key: 'codex',
      state: 'idle',
      error: 'member_write_unconfirmed',
      baselineForm: form,
      draft: { form, baseline: null, pendingWrite },
    });
    finish(Promise.reject(new Error('reply lost')));
    await saving;
    await w.__settled();
    expect(w.eval('VM.member().form.save')).toMatchObject({
      state: 'idle',
      error: 'member_write_unconfirmed',
      pendingWrite,
    });
    expect(w.document.querySelector('.field-err[data-for="member-save"]')?.textContent).toContain(
      w.eval("tc('memberForm.save.unconfirmed')"),
    );
    expect(w.document.getElementById('f-name').value).toBe('Edited name');
    const checking = w.eval('FORMS.member()');
    expect(w.eval('VM.member().form.save.state')).toBe('checking');
    expect(w.document.getElementById('savebar')?.textContent).toContain(w.eval("tc('memberForm.save.checking')"));
    finish({ ...fixtureData().cats[0], name: 'Edited name', configurationRevision: 'new-revision' });
    await checking;
    await w.__settled();
    expect(action.mock.calls.filter(([name]) => name === 'toast')).toEqual([]);
  } finally {
    dom.window.close();
  }
});

it('keeps context policy and reference audio in the current member draft until their actual writers acknowledge them', async () => {
  const meta = advancedMemberMetadata();
  const strategy = {
    strategy: 'handoff',
    statusStrategy: 'handoff',
    warnThreshold: '70',
    actionThreshold: '90',
    maxCompressions: '2',
    source: 'config_file',
    revision: 'policy-one',
    changedAt: 1,
    executionStatus: { status: 'degraded', missingCapabilities: ['observesCompression'] },
  };
  meta.strategies = [{ id: 'codex', form: strategy }];
  let reject = true,
    finishUpload!: (value: unknown) => void;
  const policies: Record<string, string>[] = [],
    memberWrites: Record<string, string>[] = [];
  const { dom, w } = await boot(undefined, undefined, undefined, {}, (port) => {
    const previous = port.action;
    port.action = (name, args, element) => {
      if (name === 'membersRead') return meta;
      if (name === 'memberSave') {
        memberWrites.push(args);
        return { ...fixtureData().cats[0], configurationRevision: 'cat-confirmed' };
      }
      if (name === 'memberStrategySave') {
        policies.push(args);
        if (reject) return Promise.reject(new Error('policy owner rejected'));
        const form = {
          ...JSON.parse(args.value),
          statusStrategy: 'hybrid',
          revision: 'policy-confirmed',
          executionStatus: { status: 'active', missingCapabilities: [] },
        };
        meta.strategies = [{ id: 'codex', form }];
        return form;
      }
      if (name === 'memberRefAudioUpload') {
        expect((element as HTMLInputElement).files?.[0].name).toBe('reference.wav');
        return new Promise((resolve) => {
          finishUpload = resolve;
        });
      }
      return previous(name, args, element);
    };
  });
  try {
    w.eval('go("member-codex")');
    await w.__settled();
    const select = w.document.getElementById('f-ctxStrat');
    select.value = 'hybrid';
    select.dispatchEvent(new w.Event('change', { bubbles: true }));
    const count = w.document.getElementById('f-ctxMax');
    count.value = '3';
    count.dispatchEvent(new w.Event('input', { bubbles: true }));
    expect(w.eval('VM.member().form.save.n')).toBe(2);
    await w.eval('FORMS.member()');
    await w.__settled();
    expect(w.document.getElementById('f-ctxMax').value).toBe('3');
    expect(w.document.body.textContent).toContain('policy owner rejected');
    reject = false;
    await w.eval('FORMS.member()');
    await w.__settled();
    expect(memberWrites[1].expectedRevision).toBe('cat-confirmed');
    expect(JSON.parse(policies[1].value)).toMatchObject({ strategy: 'hybrid', maxCompressions: '3' });
    expect(w.eval('VM.member().form.ctxDirty')).toBe(false);
    expect(w.document.querySelector('#ms-context')?.textContent).toContain(
      w.eval("tc('memberForm.fields.savedSettings')"),
    );
    const upload = w.document.querySelector('input[type="file"][data-k="vRef"]');
    Object.defineProperty(upload, 'files', { value: [new w.File(['audio'], 'reference.wav', { type: 'audio/wav' })] });
    upload.dispatchEvent(new w.Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(finishUpload).toBeTypeOf('function'));
    finishUpload({ url: '/uploads/reference.wav' });
    await w.__settled();
    expect(w.document.querySelector('#ms-voice')?.textContent).toContain('/uploads/reference.wav');
    await w.eval('FORMS.member()');
    expect(JSON.parse(memberWrites.at(-1)!.value).voiceRefAudio).toBe('/uploads/reference.wav');
  } finally {
    dom.window.close();
  }
});

it.each(['sys:1', 'pkg:test-overlay'])('selects DeepSeek Harness and checks the saved binding in %s', async (theme) => {
  const meta = {
    ...advancedMemberMetadata(),
    dshMembers: ['codex'],
  };
  const command = 'C:/DSH/resources/runtime/cli/bin/dsh.cmd';
  const savedArgs = ['--profile', 'acp', '--patch', 'member.patch.yml'];
  const savedEnv = { DSH_HOME: 'C:/isolated/member', OTHER: 'kept' };
  const model = JSON.stringify(['deepseek-official', 'deepseek-flash']);
  const calls = vi.fn<FixtureApi['action']>();
  const partner = {
    id: 'dsh',
    roleLabel: 'Architect',
    supplemental: false,
    selected: true,
    selectable: true,
    creationRequestKey: 'new-dsh',
    runtime: { id: 'dsh', dshDesktop: true, installed: true, selectable: true, label: 'DSH Desktop' },
    form: {
      ...initialState(),
      displayName: 'Dsh',
      mentionPatterns: '@dsh',
      clientId: 'acp',
      carrier: 'acp',
      acpCommand: command,
    },
  };
  meta.runtimes = [
    {
      id: 'dsh',
      label: 'DSH Desktop',
      dshDesktop: true,
      dshSetupSupported: true,
      installed: true,
      models: [],
      form: {
        clientId: 'acp',
        carrier: 'acp',
        configurationSource: 'native_tool',
        accountRef: '',
        acpCommand: command,
        acpStartupArgs: '--profile acp',
        acpTransport: 'stdio',
        defaultModel: '',
        cliEffort: '',
      },
    },
  ];
  const { dom, w } = await boot(
    undefined,
    (data) => {
      Object.assign(data.cats[0], {
        clientId: 'acp',
        carrier: 'acp',
        configurationSource: 'native_tool',
        accountRef: '',
        defaultModel: model,
        env: savedEnv,
        acp: { command, startupArgs: savedArgs, transport: 'stdio' },
      });
    },
    undefined,
    {},
    (port) => {
      const { action, get } = port;
      port.get = async (path) => {
        if (path === '/api/config/console-themes') return { themes: { active: theme, customs: [] } };
        if (path === '/api/accounts') return { providers: [] };
        if (path.startsWith('/api/accounts/')) return { selection: { members: [] } };
        return get(path);
      };
      port.action = (name, args, element) => {
        calls(name, args, element);
        if (name === 'membersRead') return meta;
        if (name === 'nativeDetect')
          return { roleSlots: [structuredClone(partner)], detectedRuntimes: [partner.runtime] };
        if (name === 'nativePrepare')
          return { ...JSON.parse(args.value).form, acpStartupArgs: savedArgs.join(' '), env: savedEnv };
        if (name === 'nativeCreate') return { id: 'new-dsh' };
        if (name === 'memberRuntimeModels' || name === 'qsRuntimeModels') {
          const quick = name === 'qsRuntimeModels' ? JSON.parse(args.value || '{}') : undefined;
          if (quick)
            return {
              slot: quick.slot,
              capabilities: { modelOptions: [{ value: model, label: 'Flash' }], effortOptions: null },
            };
          return { status: 'configured', models: [{ value: model, label: 'Flash' }] };
        }
        if (name === 'memberDshRead') return { state: 'unchecked' };
        if (name === 'memberDshCheck') return { state: 'passed' };
        if (name === 'memberSave') return { id: args.id, configurationRevision: 'saved', form: JSON.parse(args.value) };
        return action(name, args, element);
      };
    },
  );
  try {
    expect(w.eval('PACK_LOADED')).toBe(theme === 'pkg:test-overlay' ? 'test-overlay' : null);
    w.eval("go('memberNew')");
    await w.__settled();
    const client = () => w.document.getElementById('f-client') as HTMLSelectElement;
    expect([...client().options].map((option) => option.textContent)).toEqual(
      expect.arrayContaining(['DeepSeek Harness（DSH Desktop）', 'ACP Client']),
    );
    client().value = 'dsh';
    client().dispatchEvent(new w.Event('change', { bubbles: true }));
    await w.__settled();
    expect(client().value).toBe('dsh');
    expect(w.eval('VM.memberNew().form.d.acpArgs')).toBe('--profile acp');
    client().value = 'acp';
    client().dispatchEvent(new w.Event('change', { bubbles: true }));
    expect(client().value).toBe('acp');
    expect(w.eval('VM.memberNew().form.d.acpArgs')).toBe('');

    w.eval("go('member-codex')");
    await w.__settled();
    expect(client().value).toBe('dsh');
    expect(w.eval('VM.member().form.d.acpArgs')).toBe(savedArgs.join(' '));
    client().value = 'acp';
    client().dispatchEvent(new w.Event('change', { bubbles: true }));
    expect(w.eval('VM.member().form.d.acpArgs')).toBe('');
    client().value = 'dsh';
    client().dispatchEvent(new w.Event('change', { bubbles: true }));
    expect(w.eval('VM.member().form.d.acpArgs')).toBe(savedArgs.join(' '));
    const check = w.document.querySelector('[data-act="memberDshCheck"]') as HTMLButtonElement;
    expect(check).not.toBeNull();
    const runtimeSection = () => w.document.getElementById('ms-runtime')?.textContent;
    expect(runtimeSection()).toContain(w.eval("tc('runtime.dshCheck.unchecked')"));
    check.click();
    await w.__settled();
    expect(calls.mock.calls.find(([name]) => name === 'memberDshCheck')?.[1]).toMatchObject({ id: 'codex' });
    expect(runtimeSection()).toContain(w.eval("tc('runtime.dshCheck.passed')"));
    w.eval("INPUTS.md({type:'input',target:{dataset:{k:'name'},value:'Renamed DSH'}})");
    await w.eval('FORMS.member()');
    const save = calls.mock.calls.find(([name]) => name === 'memberSave')?.[1];
    expect(save?.id).toBe('codex');
    expect(JSON.parse(save?.value ?? '{}')).toMatchObject({
      nickname: 'Renamed DSH',
      clientId: 'acp',
      carrier: 'acp',
      acpCommand: command,
      acpStartupArgs: savedArgs.join(' '),
      defaultModel: model,
      env: savedEnv,
    });

    w.eval("go('members')");
    await w.__settled();
    const detect = [...w.document.querySelectorAll('button')].find(
      (button) => button.getAttribute('data-entry') === 'members.detect',
    );
    expect(detect).toBeDefined();
    detect?.click();
    await w.__settled();
    expect(calls.mock.calls.some(([name]) => name === 'nativeDetect')).toBe(true);
    const create = w.document.querySelector('[data-act="nativeCreate"]') as HTMLButtonElement;
    expect(create).not.toBeNull();
    expect(create.disabled).toBe(false);
    create.click();
    await w.__settled();
    const creation = calls.mock.calls.find(([name]) => name === 'nativeCreate')?.[1];
    expect(JSON.parse(creation?.value ?? '{}').form).toMatchObject({
      clientId: 'acp',
      acpCommand: command,
      acpStartupArgs: savedArgs.join(' '),
      env: savedEnv,
    });
  } finally {
    dom.window.close();
  }
});

it.each([
  'legacy native',
  'legacy native after a roster refresh',
  'official adapter after a roster refresh',
  'official adapter',
  'official adapter unavailable',
  'legacy Host with a saved adapter',
])('uses the same DSH source for model choices, save and reopen (%s)', async (source) => {
  const adapter = 'plugin:official.agent-dsh/dsh';
  const legacyHost = source.startsWith('legacy');
  const refreshRoster = source.endsWith('after a roster refresh');
  const agentProvider = source.startsWith('legacy native') ? undefined : adapter;
  const adapterReady = source === 'official adapter' || source === 'official adapter after a roster refresh';
  const inspectionTargets: string[] = [];
  const { readMemberRuntimeModels, readMemberSettings, saveMember } = await import('../member-actions');
  const command = 'C:/DSH/resources/runtime/cli/bin/dsh.cmd';
  const bridgeOnly = source === 'legacy Host with a saved adapter';
  const savedCommand = bridgeOnly ? 'plugin-agent' : command;
  const startupArgs = bridgeOnly ? [] : ['--profile', 'acp', '--patch', 'member.patch.yml'];
  const preparedStartupArgs = ['--profile', 'acp', '--patch', 'member-next.patch.yml'];
  const env = { DSH_HOME: 'C:/isolated/member', OTHER: 'kept' };
  const cli = { effort: 'high' as const, serviceTier: 'standard' as const };
  const fleetDefault = { provider: 'deepseek-official', model: 'deepseek-flash' };
  const alternate = { provider: 'other-provider', model: 'alternate' };
  const route = JSON.stringify([alternate.provider, alternate.model]);
  const stored = JSON.stringify(['magpie-devin', 'devin/swe-2']);
  const binding = { clientId: 'acp', carrier: 'acp', configurationSource: 'native_tool', accountRef: '' };
  const native = {
    id: 'dsh',
    label: 'DSH Desktop',
    clientId: 'acp',
    dshDesktop: true,
    installed: true,
    models: [],
    acp: { command, startupArgs: ['--profile', 'acp'], transport: 'stdio' },
  };
  const adapterCandidate = { ...native, id: adapter, acp: { ...native.acp, agentProvider: adapter } };
  const prepared = vi.fn();
  const patched = vi.fn();
  const { dom, w, data, push } = await boot(
    undefined,
    (data) => {
      Object.assign(data.cats[0], {
        ...binding,
        agentProvider,
        defaultModel: stored,
        env,
        cli,
        configurationRevision: 'before',
        acp: { command: savedCommand, startupArgs, transport: 'stdio' },
      });
    },
    undefined,
    {},
    (port) => {
      const previous = port.action;
      port.action = (name, args, element) => {
        if (name === 'membersRead') return readMemberSettings().then((meta) => ({ ...meta, dshMembers: ['codex'] }));
        if (name === 'memberRuntimeModels') return readMemberRuntimeModels(args.value);
        if (name === 'memberSave') return saveMember(JSON.parse(args.value), data.cats[0]!, args.expectedRevision);
        return previous(name, args, element);
      };
    },
  );
  vi.stubGlobal('window', w);
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/accounts') return Response.json({ providers: [], projectPath: 'isolated' });
    if (path === '/api/cats') return Response.json({ cats: data.cats });
    if (path === '/api/cat-templates') return Response.json({ templates: [] });
    if (path === '/api/config') return Response.json({ config: { cli: {} } });
    if (path === '/api/config/session-strategy') return Response.json({ cats: [] });
    if (path === '/api/cats/l0-budget') return Response.json({ referenceTokens: 0, members: [] });
    if (path === '/api/agent-providers')
      return Response.json({
        libraries: [
          { pluginId: 'official.agent-dsh', clients: [{ ref: adapter, name: 'DSH', available: adapterReady }] },
        ],
      });
    if (path === '/api/agent-access/v1/detect') {
      expect(init?.method).toBe('POST');
      return legacyHost
        ? new Response(null, { status: 404 })
        : Response.json({ readiness: { state: 'ready' }, candidates: adapterReady ? [adapterCandidate] : [native] });
    }
    if (path === '/api/cats/native-runtimes') return Response.json({ runtimes: [native] });
    // The model catalog never opens the privileged Desktop inspector: plugin-backed clients use
    // the plugin contract, a legacy native Desktop uses the runtime catalog route.
    if (path === '/api/agent-providers/models' || path === '/api/cats/runtime-models') {
      return Response.json({
        status: 'configured',
        models: [
          { value: JSON.stringify([fleetDefault.provider, fleetDefault.model]), label: 'Flash · deepseek-official' },
          { value: route, label: 'Alternate · other-provider' },
        ],
      });
    }
    if (path === '/api/cats/dsh-setup/inspect') {
      const { runtimeId } = JSON.parse(String(init?.body));
      inspectionTargets.push(runtimeId);
      if (runtimeId !== (adapterReady ? adapter : 'dsh')) return new Response(null, { status: 422 });
      return Response.json({
        ...fleetDefault,
        revision: 'desktop',
        providers: [
          { id: fleetDefault.provider, credential: 'configured', models: [{ id: fleetDefault.model, label: 'Flash' }] },
          { id: alternate.provider, credential: 'configured', models: [{ id: alternate.model, label: 'Alternate' }] },
        ],
      });
    }
    if (path === '/api/cats/dsh-setup/prepare') {
      const body = JSON.parse(String(init?.body));
      prepared(body);
      return Response.json({
        provider: body.provider,
        model: body.model,
        command,
        startupArgs: preparedStartupArgs,
        env,
      });
    }
    expect([path, init?.method]).toEqual(['/api/cats/codex', 'PATCH']);
    const patch = JSON.parse(String(init?.body));
    patched(patch);
    const cat = Object.assign(data.cats[0]!, patch, { configurationRevision: 'after' });
    return Response.json({ cat });
  });

  try {
    const model = () => w.document.querySelector('input#f-model') as HTMLInputElement;
    w.eval("go('member-codex')");
    await w.__settled();
    expect(model().value).toBe('devin/swe-2 · magpie-devin');
    model().value = route;
    model().dispatchEvent(new w.Event('input', { bubbles: true }));
    if (agentProvider && !adapterReady) {
      expect(inspectionTargets).toEqual([]);
      model().dispatchEvent(new w.Event('change', { bubbles: true }));
      w.document
        .getElementById('savebar')
        .closest('form')
        .dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
      await w.__settled();
      if (bridgeOnly) {
        // A legacy Host keeps the saved adapter behind the `plugin-agent` bridge and resolves it at
        // launch, not at save: the member form is accepted without any DSH inspection or preparation.
        expect(w.eval('VM.member().form.save.error')).toBeFalsy();
        expect(inspectionTargets).toEqual([]);
        expect(prepared).not.toHaveBeenCalled();
        return;
      }
      expect(w.eval('VM.member().form.save.error')).toBeTruthy();
      expect(inspectionTargets).toEqual([]);
      expect(prepared).not.toHaveBeenCalled();
      expect(patched).not.toHaveBeenCalled();
      expect(data.cats[0]).toMatchObject({
        defaultModel: stored,
        agentProvider,
        env,
        cli,
        acp: { command: savedCommand, startupArgs },
      });
      return;
    }
    expect(model().value).toBe('Alternate · other-provider');
    model().dispatchEvent(new w.Event('change', { bubbles: true }));
    expect.soft(w.eval('VM.member().form.d.model'), 'committing typed input keeps the route').toBe(route);
    if (adapterReady) {
      // A committed model opens a new plugin catalog. Wait for its choices before opening the menu.
      await w.__settled();
      const catalogs = vi
        .mocked(apiFetch)
        .mock.calls.flatMap(([path, init]) =>
          path === '/api/agent-providers/models' ? [JSON.parse(String(init?.body))] : [],
        );
      expect(catalogs).toContainEqual(expect.objectContaining({ ref: adapter, model: route }));
    }
    model().value = '';
    model().dispatchEvent(new w.Event('input', { bubbles: true }));
    expect.soft(w.eval('VM.member().form.d.model'), 'typing can clear the previous choice').toBe('');
    await w.__settled();
    (w.document.querySelector('[data-act="comboOpen"][data-for="f-model"]') as HTMLElement).click();
    const item = (Array.from(w.document.querySelectorAll('[data-act="comboPick"]')) as HTMLElement[]).find(
      (item) => item.dataset.v === route,
    );
    expect(item).toBeDefined();
    item!.click();
    await w.__settled();
    expect.soft(w.eval('VM.member().form.d.model')).toBe(route);
    expect.soft(model().value).toBe('Alternate · other-provider');

    if (refreshRoster) {
      Object.assign(data.cats[0]!, { configurationRevision: 'refreshed', nickname: 'Updated elsewhere' });
      push();
      await w.__settled();
      await w.eval('FORMS.member()');
      expect(w.eval('VM.member().form.save.error')).toBe('configuration_revision_conflict');
      expect(w.document.querySelector('.field-err[data-for="member-save"]')?.textContent).toContain(
        w.eval("tc('memberForm.save.changed')"),
      );
      expect(w.eval('VM.member().form.d.model')).toBe(route);
      expect(model().value).toBe('Alternate · other-provider');
      expect(prepared).not.toHaveBeenCalled();
      expect(patched).not.toHaveBeenCalled();
    }

    w.document
      .getElementById('savebar')
      .closest('form')
      .dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(patched).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(w.eval('VM.member().form.save')).toMatchObject({ state: 'idle', error: '', n: 0 }));
    await w.__settled();
    expect(prepared).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...alternate, memberId: 'codex', runtimeId: agentProvider ?? 'dsh' }),
    );
    expect(inspectionTargets).not.toHaveLength(0);
    expect(new Set(inspectionTargets)).toEqual(new Set([agentProvider ?? 'dsh']));
    expect(patched).toHaveBeenCalledExactlyOnceWith({
      defaultModel: route,
      expectedRevision: refreshRoster ? 'refreshed' : 'before',
      acp: { command, startupArgs: preparedStartupArgs },
      ...(!agentProvider ? { agentProvider: null } : {}),
    });
    if (refreshRoster) expect(data.cats[0]?.nickname).toBe('Updated elsewhere');
    expect(data.cats[0]).toMatchObject({
      defaultModel: route,
      agentProvider: agentProvider ?? null,
      env,
      cli,
      acp: { command, startupArgs: preparedStartupArgs },
    });

    w.eval("go('members')");
    await w.__settled();
    w.eval("go('member-codex')");
    await w.__settled();
    expect(w.eval('VM.member().form.d.model')).toBe(route);
    expect(w.eval('VM.member().form.save.n')).toBe(0);
    expect(model().value).toBe('Alternate · other-provider');
  } finally {
    vi.mocked(apiFetch).mockReset();
    vi.unstubAllGlobals();
    dom.window.close();
  }
}, 30_000);

it.each(['desktop error', 'CLI only'])('keeps DSH member setup usable with %s', async (scenario) => {
  const meta = advancedMemberMetadata();
  const cli = scenario === 'CLI only';
  const command = cli ? 'dsh' : 'C:/DSH/resources/runtime/cli/bin/dsh.cmd';
  const form = {
    clientId: 'acp',
    carrier: 'acp',
    configurationSource: 'native_tool',
    accountRef: '',
    acpCommand: command,
    acpStartupArgs: '--profile acp',
    acpTransport: 'stdio',
    cliConfigArgs: [],
  };
  const desktop = { id: 'dsh', label: 'DSH Desktop', dshDesktop: true, installed: !cli, models: [], form };
  const runtime = cli ? { id: 'acp:dsh-cli', label: 'DSH CLI', installed: true, models: [], form } : desktop;
  meta.runtimes = cli
    ? [
        { ...runtime, dshSetupSupported: true },
        { ...desktop, form: { ...form, acpCommand: '' } },
      ]
    : [desktop];
  const reads = vi.fn();
  const { dom, w } = await boot(undefined, undefined, undefined, {}, (port) => {
    const previous = port.action;
    port.action = (name, args, element) => {
      if (name === 'membersRead') return meta;
      if (name === 'memberRuntimeModels') {
        reads(JSON.parse(args.value));
        return { status: 'unavailable', models: [], message: 'dsh_setup_unavailable' };
      }
      return previous(name, args, element);
    };
  });
  try {
    w.eval("go('memberNew')");
    await w.__settled();
    w.eval(`CHANGES.memberRuntime({target:{value:${JSON.stringify(runtime.id)}}})`);
    await w.__settled();
    if (cli) {
      expect(w.document.getElementById('f-client').value).toBe('acp');
      expect(w.document.querySelector('#ms-model [data-k="dsh-provider"]')).not.toBeNull();
      expect(reads).toHaveBeenCalledWith(expect.objectContaining({ runtimeId: 'acp:dsh-cli' }));
    } else {
      const text = w.document.querySelector('#ms-model')?.textContent;
      expect(text).toContain(w.eval("tc('runtime.dshSetupError.default')"));
      expect(text).not.toContain('runtime.dshSetupError.');
    }
  } finally {
    dom.window.close();
  }
});

it('binds DSH inspection, exact revision preparation and optional test, then invalidates the receipt after a manual launch edit', async () => {
  const meta = advancedMemberMetadata();
  meta.runtimes = [
    {
      id: 'dsh',
      dshSetupSupported: true,
      label: 'DSH',
      installed: true,
      models: [],
      form: { clientId: 'acp', carrier: 'acp', acpCommand: 'dsh', acpStartupArgs: 'acp' },
    },
  ];
  const calls: { op: string; value: Record<string, unknown> }[] = [];
  const catalogReads: unknown[] = [];
  const { dom, w } = await boot(
    undefined,
    (data) => {
      Object.assign(data.cats[0], {
        clientId: 'acp',
        carrier: 'acp',
        configurationSource: 'native_tool',
        accountRef: '',
        acp: { command: 'dsh', startupArgs: ['acp'] },
      });
    },
    undefined,
    {},
    (port) => {
      const previous = port.action;
      port.action = (name, args, element) => {
        if (name === 'membersRead') return meta;
        if (name === 'memberRuntimeModels') {
          catalogReads.push(JSON.parse(args.value).model);
          return {
            status: 'live',
            models: [{ value: 'catalog-model', label: 'Owner model' }],
            defaultModel: 'catalog-model',
            effortOptions: [{ value: 'high', label: 'High' }],
          };
        }
        if (name === 'memberProviderSetup') {
          calls.push({ op: args.op, value: JSON.parse(args.value) });
          if (calls.length === 1)
            return Promise.reject(Object.assign(new Error('dsh_setup_profile_required'), { profiles: ['work'] }));
          if (args.op === 'inspect')
            return {
              revision: 'owner-revision',
              profiles: ['acp', 'work'],
              active: { provider: 'route', model: 'model' },
              source: { providers: [{ id: 'route', models: [{ id: 'model', label: 'Owner model' }] }] },
            };
          if (args.op === 'prepare')
            return {
              id: 'owner-receipt',
              launch: {
                acpCommand: 'dsh',
                acpStartupArgs: '--profile "work profile" acp',
                defaultModel: '',
                cliEffort: '',
              },
            };
          return { ok: true };
        }
        return previous(name, args, element);
      };
    },
  );
  try {
    w.eval('go("member-codex")');
    await w.__settled();
    w.document.querySelector('#ms-model [data-k="dsh-provider"]').click();
    expect(w.document.querySelector('#rt-dsh-profile')).not.toBeNull();
    expect(w.eval("COMBO['f-model'].map(function (c) { return c.v; })")).toEqual(['', 'catalog-model']);
    const reads = catalogReads.length,
      model = w.document.getElementById('f-model') as HTMLInputElement;
    for (const value of ['o', 'ow', 'own'])
      w.eval(
        `INPUTS.md({ type: 'input', target: Object.assign(document.getElementById('f-model'), { value: '${value}' }) })`,
      );
    await w.__settled();
    expect(catalogReads.length).toBe(reads);
    expect(w.document.getElementById('f-model')).not.toBeNull();
    model.value = '';
    w.eval("INPUTS.md({ type: 'input', target: document.getElementById('f-model') })");
    expect(w.eval('VM.member().form.preferences.catalog.models[0]')).toEqual({
      value: 'catalog-model',
      label: 'Owner model',
    });
    expect(w.eval('VM.member().form.d.effort')).toBe('');
    expect(w.document.getElementById('f-effort').value).toBe('');
    expect(calls).toEqual([]);
    await w.eval('A.memberProviderSetup({op:"inspect"})');
    expect(w.eval('VM.member().form.model.provider.error')).toBe('dsh_setup_profile_required');
    expect(w.document.querySelector('[data-for="rt-dsh-profile"][role="alert"]')?.textContent).toBe(
      '无法准备 Desktop 配置。请检查 DSH Desktop 的模型和认证设置后重试，当前配置已保留。',
    );
    const profile = w.document.getElementById('rt-dsh-profile');
    profile.value = 'work';
    profile.dispatchEvent(new w.Event('change', { bubbles: true }));
    await w.eval('A.memberProviderSetup({op:"inspect"})');
    expect(w.document.querySelector('[data-for="rt-dsh-profile"][role="alert"]')).toBeNull();
    await w.eval('A.memberProviderSetup({op:"prepare"})');
    expect(calls[2]).toEqual({
      op: 'prepare',
      value: { runtimeId: 'dsh', sourceProfile: 'work', revision: 'owner-revision', provider: 'route', model: 'model' },
    });
    expect(w.document.getElementById('f-acpArgs').value).toBe('--profile "work profile" acp');
    await w.eval('A.memberProviderSetup({op:"test"})');
    expect(calls[3]).toEqual({ op: 'test', value: { id: 'owner-receipt' } });
    const launch = w.document.getElementById('f-acpArgs');
    launch.value = '--profile changed acp';
    launch.dispatchEvent(new w.Event('input', { bubbles: true }));
    expect(w.document.querySelector('[data-act="memberProviderSetup"][data-op="test"]')).toBeNull();
  } finally {
    dom.window.close();
  }
});

it('renders names, model defaults and runtime details in the first-show receipt', async () => {
  const { dom, w } = await boot();
  try {
    const content = w.document.createElement('template') as HTMLTemplateElement;
    content.innerHTML = w.eval(`pdlViewOf('chat.quickStartShowcase', { cats: [
      { name: '<Architect & Co>', model: 'gpt-5.4', effort: 'high', speed: 'Fast' },
      { name: 'Reviewer', effort: 'medium' },
    ], relay: [{ id: 'codex', name: '<Architect & Co>' }, { id: 'opus', name: 'Reviewer' }],
      workspacePath: 'G:/isolated', workspaceConnected: true,
    })`);
    const receipt = content.content.querySelector('[data-note="quick-start-team"]');
    expect(Array.from(receipt?.querySelectorAll('.vw-strong') ?? [], (name) => name.textContent)).toEqual([
      '<Architect & Co>',
      'Reviewer',
    ]);
    expect(receipt?.textContent).toContain('<Architect & Co> · gpt-5.4 · high · Fast');
    expect(receipt?.textContent).toContain(`Reviewer · ${w.eval("tc('memberForm.runtime.follow')")} · medium`);
    const relay = content.content.querySelector('[data-note="quick-start-relay"]');
    expect(relay?.querySelectorAll('.avatar')).toHaveLength(2);
    expect(
      Array.from(
        relay?.querySelectorAll('[data-note="quick-start-relay-member"] .lr-text') ?? [],
        (name) => name.textContent,
      ),
    ).toEqual(['<Architect & Co>', 'Reviewer']);
    const workspace = content.content.querySelector('[data-note="quick-start-workspace"]');
    expect(workspace?.textContent).toContain('G:/isolated');
    expect(workspace?.querySelector('[data-act="qsBrowseWorkspace"]')).toBeTruthy();
  } finally {
    dom.window.close();
  }
});

it('uses the first-show launch readiness boolean to enable or disable its button', async () => {
  const { dom, w } = await boot();
  try {
    const content = w.document.createElement('template') as HTMLTemplateElement;
    for (const startDisabled of [false, true]) {
      content.innerHTML = w.eval(`pdlViewOf('chat.quickStartShowcase', { startDisabled: ${startDisabled} })`);
      const heading = content.content.querySelector('h1[data-title]');
      expect(heading?.getAttribute('aria-label')).toBe('一起做出第一个 HTML 作品');
      expect(heading?.querySelector('.help-q')?.getAttribute('aria-label')).toBeTruthy();
      const launch = content.content.querySelector<HTMLButtonElement>('[data-act="qsStartCollab"]');
      expect(launch?.disabled).toBe(startDisabled);
    }
  } finally {
    dom.window.close();
  }
});

it('opens the first-show HTML when it appears between assistant messages', async () => {
  const { dom, w } = await boot();
  try {
    await w.eval(`
      S.thread = 'first-show';
      S.quickStartShowcase = {
        threadId: S.thread, launched: true, project: 'G:/isolated',
        output: 'clowder-first-show-deadbeef.html', previewUntil: Date.now() + 10_000,
      };
      window.__previewTest = { sourceChecks: 0, output: undefined };
      chatAction = async (name, {path}) => {
        if (name === 'qsFileSource' && ++window.__previewTest.sourceChecks === 2) return { worktreeId: 'local', path };
        return false;
      };
      A.wsFile = async ({p, w, renderHtml}) => {
        window.__previewTest.output = { path: p, worktreeId: w, renderHtml };
        return true;
      };
      syncQuickStartPreview();
    `);
    expect(w.eval('window.__previewTest.output')).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 4200));
    expect(w.eval('window.__previewTest.sourceChecks')).toBe(2);
    expect(w.eval('window.__previewTest.output')).toEqual({
      path: 'clowder-first-show-deadbeef.html',
      worktreeId: 'local',
      renderHtml: true,
    });
  } finally {
    dom.window.close();
  }
});

it('renders an inherited model as an active value and persists carrier, account and model selections', async () => {
  const runtime = { id: 'cli', label: 'Local CLI', installed: true, selectable: true };
  const slot = {
    id: 'architect',
    roleLabel: 'Architect',
    supplemental: false,
    selected: true,
    selectable: false,
    runtime,
    form: { ...initialState(), displayName: 'Architect', mentionPatterns: '@architect', accountRef: 'saved' },
  };
  const preferences: Record<string, unknown>[] = [];
  let onlyAccount = false;
  const { dom, w } = await boot(undefined, undefined, undefined, {}, (port) => {
    const action = port.action;
    port.action = (name, args, element) => {
      if (name === 'membersRead') return advancedMemberMetadata();
      if (name === 'nativeDetect') return { roleSlots: [structuredClone(slot)], detectedRuntimes: [runtime] };
      if (name !== 'qsRuntimeModels') return action(name, args, element);
      const request = JSON.parse(args.value);
      const previous = request.slot;
      const defaultModel = request.model ?? previous.form.defaultModel;
      preferences.push(request);
      return {
        slot: {
          ...previous,
          runtime,
          selectable: !!defaultModel,
          customModel: request.model === undefined ? previous.customModel : request.customModel,
          form: {
            ...previous.form,
            carrier: request.carrier ?? previous.form.carrier,
            defaultModel,
            accountRef: request.accountRef ?? previous.form.accountRef,
          },
        },
        capabilities: {
          modelOptions: [
            { value: '', label: 'Default' },
            { value: 'listed-model', label: 'Listed model' },
          ],
          effortOptions: request.customModel
            ? null
            : [
                { value: '', label: 'Default' },
                { value: 'high', label: 'High' },
              ],
          accountOptions: onlyAccount
            ? [{ value: 'saved', label: 'Saved' }]
            : [
                { value: '', label: 'Local' },
                { value: 'saved', label: 'Saved' },
                { value: 'work', label: 'Work' },
              ],
          defaultModelLabel: 'detected-model',
          defaultEffortLabel: 'medium',
          carrierOptions: [
            { value: 'cli', label: 'CLI' },
            { value: 'sdk', label: 'SDK' },
          ],
        },
      };
    };
  });
  try {
    w.eval('go("members")');
    await w.__settled();
    w.eval('A.open({ref:"members.detect"})');
    await w.__settled();
    const model = () => w.document.getElementById('native-architect-model') as HTMLTextAreaElement;
    const effort = w.document.getElementById('native-architect-effort') as HTMLSelectElement;
    const account = () => w.document.getElementById('native-architect-account') as HTMLSelectElement;
    const role = w.document.querySelector('[data-note="native-role"]');
    expect(model().matches('.combo > textarea[data-grow]')).toBe(true);
    expect(model().value).toBe('detected-model（跟随本机）');
    expect(model().dataset.cur).toBe('');
    model().click();
    expect(w.eval('S.menu.sel')).toBe('native-architect-model');
    w.eval('S.menu = null; render(true)');
    expect(effort.value).toBe('');
    expect(w.document.querySelector('button[data-for="native-architect-effort"]').disabled).toBe(false);
    expect(effort.selectedOptions[0].textContent).toBe('medium（跟随本机）');
    expect(account().value).toBe('saved');
    expect(account().disabled).toBe(false);
    expect(role?.textContent).toContain('本机默认模型 detected-model');
    expect(role?.textContent).toContain('本机默认思考强度 medium');
    expect(w.document.querySelector('[data-act="nativeCreate"]').disabled).toBe(true);
    const carrier = () => w.document.querySelector('button[data-for="native-architect-carrier"]');
    expect(role?.textContent).not.toContain('当前接入载体');
    expect(carrier().getAttribute('aria-label')).toBe('接入载体 · Local CLI');
    for (const expanded of [true, false, true]) {
      carrier().click();
      expect(carrier().getAttribute('aria-expanded')).toBe(String(expanded));
      expect(w.document.querySelectorAll('#menu').length).toBe(Number(expanded));
    }
    const sdk = w.document.querySelector('#menu button[data-v="sdk"]');
    sdk.focus();
    sdk.dispatchEvent(new w.KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
    expect(w.document.activeElement).toBe(carrier());
    carrier().click();
    w.document.querySelector('#menu button[data-v="sdk"]').click();
    await w.__settled();
    expect(preferences.at(-1)).toMatchObject({ carrier: 'sdk' });
    expect(carrier().getAttribute('aria-expanded')).toBe('false');
    w.eval('A.selPick({for:"native-architect-account",v:"work"})');
    await w.__settled();
    expect(preferences.at(-1)).toMatchObject({ accountRef: 'work' });

    w.eval('A.comboPick({for:"native-architect-model",v:"listed-model"})');
    await w.__settled();
    expect(preferences.at(-1)).toMatchObject({ model: 'listed-model' });
    expect(preferences.at(-1)).not.toHaveProperty('customModel');

    model().value = '  my/custom-\nmodel  ';
    model().dispatchEvent(new w.Event('input', { bubbles: true }));
    w.eval('render(true)');
    expect(model().value).toBe('  my/custom-model  ');
    model().dispatchEvent(new w.Event('change', { bubbles: true }));
    await w.__settled();
    expect(preferences.at(-1)).toMatchObject({ model: 'my/custom-model', customModel: true });
    for (const choices of [null, [], [{ value: '', label: 'Default' }]]) {
      w.eval('S.nativeSetup.rows[0].capabilities.effortOptions = ' + JSON.stringify(choices) + '; render(true)');
      expect(w.document.querySelector('button[data-for="native-architect-effort"]')).toBeNull();
      expect(w.document.querySelector('[data-note="native-role-grid"]').textContent).toContain('medium（跟随本机）');
      expect(w.document.querySelector('[data-note="native-role"]').textContent).toContain(
        '当前模型未提供可选的思考强度',
      );
      expect(model().disabled).toBe(false);
    }

    w.eval('A.selPick({for:"native-architect-account",v:"saved"})');
    await w.__settled();
    expect(preferences.at(-1)).toMatchObject({ accountRef: 'saved' });
    onlyAccount = true;
    await w.eval('A.nativeDetect({refresh:true})');
    expect(preferences.at(-1)).toMatchObject({
      slot: { customModel: true, form: { defaultModel: 'my/custom-model', accountRef: 'saved' } },
    });
    expect(model().value).toBe('my/custom-model');
    expect(account().value).toBe('saved');
    expect(w.document.querySelector('button[data-for="native-architect-account"]').disabled).toBe(true);
    expect(account().disabled).toBe(true);
    expect(w.eval('val("native-architect-account")')).toBe('saved');

    w.eval('A.comboPick({for:"native-architect-model",v:""})');
    await w.__settled();
    expect(preferences.at(-1)).toMatchObject({ model: '' });
    expect(preferences.at(-1)).not.toHaveProperty('customModel');
    expect(model().value).toBe('detected-model（跟随本机）');
  } finally {
    dom.window.close();
  }
});

it('shows the saved breed, client, resolved model and effort in the recipient picker', async () => {
  const ref = 'plugin:test.agent/local';
  const { dom, w } = await boot(
    undefined,
    (data) => {
      Object.assign(data.cats[0], {
        name: '缅因猫',
        nickname: '砚砚',
        displayName: '砚砚',
        breedDisplayName: '砚砚',
        clientId: 'native',
        carrier: 'app_server',
        agentProvider: ref,
        configurationSource: 'native_tool',
        defaultModel: '',
        cli: { effort: 'xhigh' },
      });
    },
    undefined,
    {},
    (port) => {
      const act = port.action,
        read = port.get;
      port.get = (path, params) =>
        path === '/api/agent-providers'
          ? Promise.resolve({ libraries: [{ clients: [{ name: 'Local Agent', ref }] }] })
          : read(path, params);
      port.action = (name, args, element) =>
        name === 'memberRuntimeModels'
          ? Promise.resolve({
              status: 'live',
              models: [{ value: 'native-model', label: 'Native model' }],
              defaultModel: 'native-model',
              defaultModelLabel: 'Native model',
            })
          : act(name, args, element);
    },
  );
  try {
    w.eval('CS.pop={kind:"target"}; render(true)');
    await w.__settled();
    expect(w.document.querySelector('[data-pop="chat.pop"]').textContent).toContain(
      '缅因猫 · 砚砚 · Local Agent / app_server · Native model · xhigh',
    );
  } finally {
    dom.window.close();
  }
});

it('creates only pending selected native partners and retains adjusted preferences and the same second request after an owner rejection', async () => {
  const meta = advancedMemberMetadata();
  const partners = ['first', 'second', 'third'].map((id) => ({
    id,
    selected: true,
    selectable: true,
    creationRequestKey: 'request-' + id,
    roleLabel: 'Architect',
    supplemental: false,
    form: {
      ...initialState(),
      displayName: id,
      mentionPatterns: '@' + id,
      carrier: id === 'first' ? 'app_server' : 'cli',
    },
    runtime: { id, installed: true, selectable: true, acpMaxDefault: 20, label: id, readiness: { status: 'unknown' } },
  }));
  let reject = true;
  const creates: Record<string, string>[] = [];
  const preparations: string[] = [];
  const { dom, w } = await boot(undefined, undefined, undefined, {}, (port) => {
    const previous = port.action;
    port.action = (name, args, element) => {
      if (name === 'membersRead') return meta;
      if (name === 'nativeDetect')
        return { roleSlots: structuredClone(partners), detectedRuntimes: partners.map((row) => row.runtime) };
      if (name === 'qsRuntimeModels') {
        const { slot, model } = JSON.parse(args.value);
        return {
          slot: { ...slot, form: { ...slot.form, defaultModel: model ?? slot.form.defaultModel } },
          capabilities: {
            modelOptions: [
              { value: '', label: 'Default' },
              { value: 'chosen-model', label: 'Chosen model' },
            ],
            effortOptions: [{ value: 'high', label: 'High' }],
          },
        };
      }
      if (name === 'nativeCreate') {
        creates.push(args);
        const partner = JSON.parse(args.value);
        if (partner.id === 'second' && reject) return Promise.reject(new Error('native owner rejected'));
        return { id: partner.id };
      }
      if (name === 'nativePrepare') {
        const { id, form } = JSON.parse(args.value);
        preparations.push(id);
        return form;
      }
      return previous(name, args, element);
    };
  });
  try {
    w.eval('go("members")');
    await w.__settled();
    w.eval('A.open({ref:"members.detect"})');
    await w.__settled();
    expect(w.eval('VM.nativeSetup().items.find(c=>c.id==="second").runtime.readiness.status')).toBe('unknown');
    const carriers = w.document.querySelectorAll('[data-note="native-role-extras"]');
    expect(carriers[0].textContent).toContain('当前接入载体 · app_server');
    expect(carriers[1].textContent).toContain('当前接入载体 · cli');
    expect(w.document.querySelector('button[data-for="native-second-carrier"]')).toBeNull();
    w.eval("A.nativeAdjust({id:'second'})");
    const model = w.document.getElementById('native-second-model');
    model.value = 'chosen-model';
    model.dispatchEvent(new w.Event('change', { bubbles: true }));
    await w.__settled();
    const effort = w.document.getElementById('native-second-effort');
    expect(Array.from(effort.options, (option: HTMLOptionElement) => option.value)).toEqual(['', 'high']);
    effort.value = 'high';
    effort.dispatchEvent(new w.Event('change', { bubbles: true }));
    expect(w.eval('VM.nativeSetup().items.find(c=>c.id==="second").form.defaultModel')).toBe('chosen-model');
    await w.eval('A.nativeCreate()');
    expect(w.document.body.textContent).toContain('native owner rejected');
    expect(w.eval('VM.nativeSetup().failedPartner')).toEqual({ name: 'second', client: 'second' });
    expect(creates.map((args) => JSON.parse(args.value).id)).toEqual(['first', 'second', 'third']);
    expect(w.eval('VM.nativeSetup().items.map(row => row.existingId)')).toEqual(['first', undefined, 'third']);
    expect(w.eval('VM.nativeSetup().createDisabled')).toBe(false);
    reject = false;
    await w.eval('A.nativeCreate()');
    expect(creates.map((args) => JSON.parse(args.value).id)).toEqual(['first', 'second', 'third', 'second']);
    expect(preparations).toEqual(['first', 'second', 'third']);
    expect(creates[3]).toEqual(creates[1]);
    expect(JSON.parse(creates[3].value).form.defaultModel).toBe('chosen-model');
    expect(JSON.parse(creates[3].value).form.cliEffort).toBe('high');
    expect(w.eval('S.popOn.nativeSetup')).toBe(false);
  } finally {
    dom.window.close();
  }
});

it.each([
  false,
  true,
])('edits the selected plugin client library (fixed single: %s) through the records form and retains drafts on a revision conflict', async (single) => {
  const meta = advancedMemberMetadata();
  const stored = [
    {
      id: 'work',
      name: 'Original',
      command: 'agent',
      startupArgs: ['--profile', 'work profile'],
      bootstrapRoot: '/bootstrap',
      retained: 'owner field',
    },
  ];
  meta.libraries = [
    {
      pluginId: 'clients',
      configurationKey: 'CLIENTS',
      configurationMode: single ? 'single' : undefined,
      clients: [{ ref: 'plugin:clients/work' }],
      defaultClient: single ? stored[0] : undefined,
      presets: [{ id: 'preset', name: 'Preset', command: 'agent', startupArgs: ['acp'] }],
    },
  ];
  let plugin = {
    pluginId: 'clients',
    artifact: 'installed',
    displayName: 'Client library',
    lifecycleRevision: 7,
    configFields: [
      {
        key: 'CLIENTS',
        kind: 'records',
        label: 'Clients',
        recordFields: [
          { key: 'id', kind: 'string', label: 'ID', required: true },
          { key: 'name', kind: 'string', label: 'Name', required: true },
          { key: 'command', kind: 'string', label: 'Command', required: true },
          { key: 'startupArgs', kind: 'list', label: 'Args' },
          { key: 'bootstrapRoot', kind: 'string', label: 'Root' },
        ],
        required: true,
        currentValue: JSON.stringify(single ? {} : stored),
      },
    ],
  };
  let reject = true;
  const saves: Record<string, string>[] = [];
  const { dom, w } = await boot(
    undefined,
    (data) => {
      Object.assign(data.cats[0], {
        clientId: 'acp',
        carrier: 'acp',
        configurationSource: 'native_tool',
        agentProvider: 'plugin:clients/work',
        acp: { command: '', startupArgs: [] },
      });
    },
    undefined,
    {},
    (port) => {
      const previous = port.action;
      port.action = (name, args, element) => {
        if (name === 'membersRead') return meta;
        if (name === 'memberPluginRead') return plugin;
        if (name === 'memberPluginSave') {
          saves.push(args);
          if (reject) return Promise.reject(new Error('plugin revision conflict'));
          plugin = {
            ...plugin,
            lifecycleRevision: 8,
            configFields: [{ ...plugin.configFields[0], currentValue: args.value }],
          };
          return plugin;
        }
        if (name === 'memberSave') return { id: 'codex', configurationRevision: 'confirmed' };
        return previous(name, args, element);
      };
    },
  );
  try {
    w.eval('go("member-codex")');
    await w.__settled();
    const key = single ? 'command' : 'name',
      changed = single ? 'changed-agent' : 'Changed';
    const name = w.document.querySelector('[data-input="pcfRecIn"][data-k="CLIENTS#0#' + key + '"]');
    expect(name.value).toBe(single ? 'agent' : 'Original');
    name.value = changed;
    name.dispatchEvent(new w.Event('input', { bubbles: true }));
    if (single) {
      expect(w.document.querySelector('[data-k="CLIENTS#0#id"]').readOnly).toBe(true);
      expect(w.document.querySelector('[data-k="CLIENTS#0#name"]').readOnly).toBe(true);
      expect(w.document.querySelector('[data-p="mrt-c:clients"][data-op="recAdd"]')).toBeNull();
    } else {
      const root = w.document.querySelector('[data-input="pcfRecIn"][data-k="CLIENTS#0#bootstrapRoot"]');
      root.value = '';
      root.dispatchEvent(new w.Event('input', { bubbles: true }));
    }
    await w.eval('FORMS.member()');
    await w.__settled();
    expect(w.document.querySelector('[data-k="CLIENTS#0#' + key + '"]').value).toBe(changed);
    expect(w.document.body.textContent).toContain('plugin revision conflict');
    reject = false;
    await w.eval('FORMS.member()');
    await w.__settled();
    expect(saves[1]).toEqual(saves[0]);
    const profiles = JSON.parse(saves[1].value);
    if (single) {
      expect(profiles).toEqual({ command: 'changed-agent' });
      expect(JSON.parse(saves[1].fixedClient)).toEqual(stored[0]);
    } else {
      expect(profiles[0]).toMatchObject({
        name: 'Changed',
        retained: 'owner field',
        startupArgs: ['--profile', 'work profile'],
      });
      expect(profiles[0]).not.toHaveProperty('bootstrapRoot');
    }
    expect(JSON.parse(saves[1].plugin).lifecycleRevision).toBe(7);
  } finally {
    dom.window.close();
  }
});

it('renders real and preview brake events with the copied dialog, required reason and owner acknowledgement', async () => {
  const { dom, w, action } = await boot(undefined, undefined, undefined, {
    opsBrakeSettings: { enabled: true, thresholdMinutes: 150, mode: 'hardcore' },
  });
  try {
    w.clowderChat.emit('brake:show', { level: 2, minutes: 155, bypassDisabled: false });
    expect(w.document.querySelector('.dialog')?.textContent).toContain('155');
    w.document.querySelector('input[name="brake-choice"][value="continue"]').checked = true;
    await w.eval('dialogSubmit(S.dialog)');
    expect(action.mock.calls.filter(([name]) => name === 'brakeCheckin')).toHaveLength(0);
    w.document.getElementById('dlg-in').value = 'Owner reason';
    w.document.querySelector('input[name="brake-choice"][value="continue"]').checked = true;
    action.mockImplementationOnce(async () => {
      throw new Error('owner checkin rejected');
    });
    await w.eval('dialogSubmit(S.dialog)');
    expect(w.document.querySelector('.dialog')?.textContent).toContain('owner checkin rejected');
    expect(w.document.getElementById('dlg-in').value).toBe('Owner reason');
    let acknowledge!: () => void;
    action.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          acknowledge = resolve;
        }),
    );
    w.document.querySelector('input[name="brake-choice"][value="continue"]').checked = true;
    const pending = w.eval('dialogSubmit(S.dialog)');
    expect(w.eval('S.dialog')).toBeNull(); // closed while its owner works; the trigger shows progress
    acknowledge();
    await pending;
    expect(action).toHaveBeenLastCalledWith('brakeCheckin', { choice: 'continue', reason: 'Owner reason' });
    expect(w.document.querySelector('.dialog')).toBeNull();
    const sent = action.mock.calls.length;
    w.eval('A.wsBrakePreview()');
    expect(w.document.querySelector('.dialog')?.textContent).toContain('150');
    await w.eval('dialogSubmit(S.dialog)');
    expect(action.mock.calls).toHaveLength(sent);
    w.clowderChat.emit('brake:show', { level: 3, minutes: 180, bypassDisabled: true });
    expect(w.document.querySelector('input[name="brake-choice"][value="continue"]')).toBeNull();
    expect([...w.document.querySelectorAll('input[name="brake-choice"]')].map((input) => input.value)).toEqual([
      'rest',
      'wrap_up',
    ]);
  } finally {
    await w.__settled();
    dom.window.close();
  }
});

it('renders r135 file editing and conflict actions without another editor', async () => {
  const file = {
    path: 'note.md',
    absolutePath: '/fixture/note.md',
    content: 'Original file',
    sha256: 'a'.repeat(64),
    mime: 'text/markdown',
    binary: false,
  };
  const bench = {
    ...fixtureWorkbenchSource(),
    opened: { worktreeId: 'wt', file },
    fileEdits: {
      [JSON.stringify(['wt', 'note.md'])]: { content: 'Owner draft', original: file.content, baseSha256: file.sha256 },
    },
    editing: { editMode: true, isTokenValid: true, canEdit: true, saveError: '' },
    workspace: { worktreeId: 'wt', worktrees: [{ id: 'wt', root: '/fixture' }], tree: [], loading: false, error: null },
  };
  const { dom, w, action, errors } = await boot(
    undefined,
    undefined,
    undefined,
    {},
    undefined,
    {},
    { workbench: bench },
  );
  try {
    await w.eval("A.wsFile({ w:'wt',p:'note.md'})");
    w.eval('render(true)');
    await w.__settled();
    const input = w.document.querySelector('[data-view="file.body"] textarea');
    expect(input).not.toBeNull();
    expect(input.tagName).toBe('TEXTAREA');
    expect(input.getAttribute('aria-label')).toBe('note.md');
    input.value = '  exact\nfile content  ';
    input.dispatchEvent(new w.Event('input', { bubbles: true }));
    await w.__settled();
    expect(action).toHaveBeenCalledWith('fileDraft', { id: '/fixture/note.md', content: '  exact\nfile content  ' });
    w.document.querySelector('[data-view="file.body"] [data-act="fileSave"]').click();
    await w.__settled();
    expect(action).toHaveBeenCalledWith(
      'fileSave',
      expect.objectContaining({ id: '/fixture/note.md', baseSha256: 'a'.repeat(64) }),
      undefined,
    );
    bench.editing.saveError = 'Actual file conflict';
    w.clowderChat.pushProject({ workbench: bench });
    await w.__settled();
    expect(w.document.querySelector('[data-view="file.body"]').textContent).toContain('Actual file conflict');
    const conflicts = [...w.document.querySelectorAll('[data-act="fileConflict"]')];
    expect(conflicts.map((button) => button.dataset.op)).toEqual(['reload', 'overwrite']);
    expect(errors).not.toHaveBeenCalled();
  } finally {
    dom.window.close();
  }
});

it('uses the r135 library form values and Mission Hub suggestion fields through the copied popup shells', async () => {
  const memoryLibraryForm = {
    draft: { kind: 'research', name: '', displayName: '', root: '', sensitivity: 'internal' },
    scan: { totalFiles: 12, markdownFiles: 7, secretFindings: 0, safe: true },
    created: null,
    busy: false,
    error: '',
  };
  const board = {
    items: [],
    featureIds: [],
    sopDefinition: { stages: [] },
    read: { load: '' },
    docs: {},
    threads: [],
    sop: { id: '', value: null, load: '' },
    dialog: null,
  };
  const { dom, w, action, errors } = await boot(
    undefined,
    undefined,
    undefined,
    { memoryLibraryForm },
    undefined,
    {},
    { board },
  );
  try {
    await w.eval("A.modal({ v:'lib'})");
    await w.__settled();
    expect(w.eval('MODALS.lib().vm.draft')).toEqual({ name: '', displayName: '', root: '' });
    expect([...w.document.querySelectorAll('#lib-type option')].map((option) => option.value)).toEqual([
      'project',
      'world',
      'domain',
      'research',
      'global',
    ]);
    for (const [id, value] of Object.entries({
      'lib-name': 'owner',
      'lib-disp': 'Owner library',
      'lib-root': '/fixture/library',
    }))
      w.document.getElementById(id).value = value;
    await w.eval("SET_AFTER['cs.modal.scan']()");
    expect(action).toHaveBeenCalledWith(
      'libraryScan',
      { name: 'owner', displayName: 'Owner library', root: '/fixture/library' },
      undefined,
    );
    expect(w.document.getElementById('lib-root').value).toBe('/fixture/library');
    await w.eval('FORMS.cafeModal()');
    expect(action).toHaveBeenCalledWith(
      'libraryCreate',
      { name: 'owner', displayName: 'Owner library', root: '/fixture/library' },
      undefined,
    );
    w.eval('CS.modal=null;render(true)');
    const suggest = w.document.createElement('form');
    suggest.id = 'suggest-form';
    suggest.dataset.k = 'owner-item';
    suggest.innerHTML =
      '<input id="dlg-cat"><input id="dlg-why" value="Owner reason"><input id="dlg-plan" value="Owner plan">';
    w.document.body.append(suggest);
    for (const selected of ['codex', 'Codex @codex']) {
      w.document.getElementById('dlg-cat').value = selected;
      await w.eval("FORMS.hbSuggestSave(document.getElementById('suggest-form'))");
      expect(action).toHaveBeenCalledWith(
        'hbSuggest',
        { k: 'owner-item', catId: 'codex', why: 'Owner reason', plan: 'Owner plan' },
        undefined,
      );
    }
    suggest.remove();
    expect(errors).not.toHaveBeenCalled();
  } finally {
    dom.window.close();
  }
});

it('renders bound workbench tools and voice settings through the same copied declarations', async () => {
  const date = new Date(2026, 10, 3, 12).getTime();
  const source = fixtureWorkbenchSource();
  const workbench = {
    ...source,
    tasks: [{ id: 'task', title: 'Original task', status: 'todo', kind: 'work', ownerCatId: 'codex', updatedAt: date }],
    workspace: {
      ...source.workspace,
      worktreeId: 'wt',
      worktrees: [{ id: 'wt', root: '/project' }],
    },
    execution: {
      ...source.execution,
      read: {
        ...source.execution.read,
        sessions: [{ id: 'session-owner', catId: 'codex', status: 'active', seq: 0, createdAt: date, messageCount: 1 }],
      },
    },
  };
  const project = {
    workbenchState: { tkF: 'all', wt: 'wt', tjMode: 'timeline', scheduleDate: date },
    voiceState: { sourceId: 'mic:2', termEdit: null },
    cafeWsVoice: {
      load: '',
      service: null,
      rec: false,
      recLabel: '开始录音',
      capture: { sourceOptions: [['mic:2', 'Microphone']], sourceId: 'mic:2', canStart: true },
      items: [],
      lines: [],
      callTranscript: { items: [] },
    },
    voice: {
      load: '',
      svc: [
        {
          i: 0,
          key: 'audio-capture',
          name: '音频采集',
          sub: '运行中',
          installed: true,
          running: true,
          next: 'stopped',
          swLabel: '音频采集',
        },
      ],
      terms: [],
      dict: [],
      dictCount: 0,
      sttLang: '中文（zh）',
      prompt: '',
    },
    cafeMemory: {
      q: '',
      views: [{ v: 'all', label: '全部记忆', active: true }],
      all: {
        list: true,
        cats: [{ v: 'person', label: '人物', active: true }],
        items: [
          {
            key: 'person',
            title: 'Owner person',
            sub: '当前',
            act: 'memOpen',
            args: { family: 'person', id: 'person' },
          },
        ],
      },
    },
    memoryState: { view: 'all', cat: 'person', q: '', limits: { person: 20 } },
  };
  const { dom, w, action } = await boot(
    undefined,
    (data) => {
      data.executions = [
        {
          executionId: 'live-run',
          threadId: 'pdl-test',
          threadTitle: 'Owner live run',
          catId: 'codex',
          kind: 'live_invocation',
          startedAt: date - 3000,
          cancelability: { state: 'not_cancelable', reason: 'control_plane_unavailable' },
        },
      ];
    },
    undefined,
    project,
    undefined,
    {},
    {
      workbench,
      home: fixtureHomeSource(),
      recentWorks: {
        projectId: '/project',
        load: '',
        artifacts: [
          {
            navigationId: 'owner-work',
            type: 'file',
            name: 'Owner recent work',
            catId: 'codex',
            createdAt: date,
            threadId: 'pdl-test',
            threadTitle: 'Source',
          },
        ],
      },
      board: {
        items: [
          {
            id: 'owner-item',
            title: '[F901] Owner backlog feature',
            summary: '',
            tags: ['feature:f901'],
            priority: 'p1',
            status: 'open',
            createdBy: 'owner',
            createdAt: date,
            updatedAt: date,
            audit: [],
          },
        ],
        featureIds: [{ id: 'owner-item', featureId: 'F901' }],
        read: { load: '' },
        docs: {},
        threads: [],
        sop: { id: '', load: '', value: null },
        sopDefinition: { stages: [] },
        dialog: null,
      },
      schedule: {
        ownerReads: [
          {
            envelope: { subjectRef: 'work' },
            brief: { current: { state: 'doing' } },
            work: { ownerCatId: 'codex', threadId: 'pdl-test', progress: { summary: '' } },
          },
        ],
        calendarFacts: [{ id: 'work', title: 'Owner dated work', dates: [{ role: 'actual_start', value: date }] }],
        loading: false,
        confirmed: true,
        error: null,
        partial: false,
      },
    },
  );
  try {
    for (const [panel, view, text] of [
      ['tasks', 'ws.tasks', 'Original task'],
      ['voice', 'cafe.ws.voice', 'Microphone'],
      ['exec', 'ws.exec', 'Codex'],
      ['mem', 'cafe.memory', 'Owner person'],
      ['home', 'works.recent', 'Owner recent work'],
      ['board', 'ws.board', 'Owner backlog feature'],
      ['schedule', 'ws.schedule', 'Owner dated work'],
    ]) {
      w.eval('ENGINE_PARTS.openTab("panel",' + JSON.stringify(panel) + ');render(true)');
      await w.__settled();
      const node = w.document.querySelector('[data-view="' + view + '"]');
      expect(node?.textContent, view).toContain(text);
    }
    w.eval('rtOpen("panel","voice");render(true)');
    await w.__settled();
    w.document.querySelector('[data-view="cafe.ws.voice"] [data-act="wsRec"]').click();
    await vi.waitFor(() =>
      expect(action).toHaveBeenCalledWith('wsRec', expect.objectContaining({ op: 'start' }), undefined),
    );
    w.eval('go("voice");render(true)');
    await w.__settled();
    expect(w.document.querySelector('[data-view="page.voice"]')?.textContent).toContain('音频采集');
    expect(w.document.body.textContent).not.toContain('t:');
  } finally {
    dom.window.close();
  }
});

it.each([
  'delegated_cli',
  'manual_ui',
])('uses marketplace owner search and %s install plans, and refreshes the real source catalogue', async (mode) => {
  const calls: { path: string; params?: Record<string, string>; body?: unknown }[] = [];
  let degraded = false;
  const item = {
    ecosystem: 'codex',
    artifactId: 'owner-package',
    artifactKind: 'skill',
    displayName: 'Owner skill',
    sourceLocator: 'https://example.test/owner',
    trustLevel: 'community',
    componentSummary: 'Actual owner capability',
  };
  const { dom, w, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
    const original = port.get;
    port.get = async (path, params) => {
      if (path === '/api/marketplace/search') {
        calls.push({ path, params });
        return {
          results: [
            item,
            {
              ...item,
              artifactId: 'installed-package',
              displayName: 'Installed owner',
              lifecycle: { installed: true },
            },
          ],
          sources: ['claude', 'codex', 'openclaw', 'antigravity'].map((ecosystem) => ({
            ecosystem,
            sourceKind: 'provider',
            availability: degraded && ecosystem === 'codex' ? 'degraded' : 'live',
            ...(degraded && ecosystem === 'codex' ? { issues: ['Provider temporarily unavailable'] } : {}),
          })),
        };
      }
      return original(path, params);
    };
    port.post = async (path, params, body) => {
      calls.push({ path, params, body });
      return path === '/api/marketplace/install/plan'
        ? {
            plan: {
              mode,
              ...(mode === 'delegated_cli' ? { delegatedCommand: 'codex install owner-package' } : {}),
              manualSteps: ['Owner install step'],
            },
          }
        : {};
    };
  });
  try {
    w.eval("go('market')");
    await w.__settled();
    expect(w.document.body.textContent).toContain('Owner skill');
    expect(w.eval('VM.market().sources')).toEqual([]);
    expect(w.eval('VM.market()')).toMatchObject({
      readState: '',
      ecoFilters: [],
      trustFilters: [],
      items: [{ loc: item.sourceLocator, trust: 'community' }, { loc: item.sourceLocator }],
    });
    await w.eval("A.pick({path:'s.mkEcos',id:'codex'});A.pick({path:'s.mkTrusts',id:'community'})");
    await w.__settled();
    expect(calls.filter((c) => c.path === '/api/marketplace/search').at(-1)?.params).toMatchObject({
      ecosystems: 'codex',
      trustLevels: 'community',
    });
    await w.eval("A.pick({path:'s.mkEcos',none:true});A.pick({path:'s.mkTrusts',none:true})");
    await w.__settled();
    expect(
      w.eval(
        'VM.market().groups.map(function(g){return {kind:g.kind, names:g.items.map(function(i){return i.name})}})',
      ),
    ).toEqual([
      { kind: 'installed', names: ['Installed owner'] },
      { kind: 'available', names: ['Owner skill'] },
    ]);
    const key = JSON.stringify(['codex', 'owner-package']);
    w.eval('go(' + JSON.stringify('marketItem-' + key) + ')');
    await w.__settled();
    expect(w.eval('VM.market().sel')).toMatchObject({ eco: 'codex', availability: 'live', where: null });
    if (mode === 'delegated_cli') expect(w.document.body.textContent).toContain('codex install owner-package');
    else expect(w.document.querySelector('[data-act="mkOpenUi"]')).toBeNull(); // manual_ui has no executable settings target: steps only
    expect(w.document.querySelector('[data-view="page.market"]').textContent).not.toContain('undefined');
    expect(w.document.body.textContent).toContain('Owner install step');
    expect(calls).toContainEqual({
      path: '/api/marketplace/install/plan',
      params: {},
      body: { ecosystem: 'codex', artifactId: 'owner-package' },
    });
    const query = w.document.getElementById('mk-q');
    query.value = 'actual';
    query.dispatchEvent(new w.Event('input', { bubbles: true }));
    await w.__settled();
    expect(calls).toContainEqual({ path: '/api/marketplace/search', params: { q: 'actual' } });
    degraded = true;
    await w.eval('A.mkRefresh()');
    await w.__settled();
    expect(w.eval('VM.market().sources')).toEqual([
      { eco: 'codex', availability: 'degraded', issues: ['Provider temporarily unavailable'] },
    ]);
    expect(calls).toContainEqual({ path: '/api/plugin-manager/marketplaces/refresh', params: {}, body: {} });
    expect(errors).not.toHaveBeenCalled();
  } finally {
    dom.window.close();
  }
});

it(
  'reviews a retained catalog release before confirming and can cancel without changing the installed version',
  { timeout: 30_000 },
  async () => {
    const version = '1.1.0';
    const retained = { version: '1.0.0', packageDigest: 'sha512-' + 'A'.repeat(86) + '==' };
    const plugin = {
      pluginId: 'dev.owner.retained',
      displayName: 'Retained fixture',
      artifact: 'installed',
      intent: 'enabled',
      lifecycleRevision: 7,
      pluginInstanceId: 'instance-7',
      installedVersion: version,
      availableVersion: version,
      packageDigest: 'sha512-' + 'B'.repeat(85) + 'A==',
      source: { kind: 'catalog', catalogId: 'dev.owner.retained', trust: 'official' },
      contributions: [],
      actions: { install: false, uninstall: true, blockingReasons: [] },
      configFields: [],
    };
    const confirmation = {
      pluginId: plugin.pluginId,
      pluginInstanceId: plugin.pluginInstanceId,
      currentPackageDigest: plugin.packageDigest,
      candidatePackageDigest: retained.packageDigest,
      expectedLifecycleRevision: plugin.lifecycleRevision,
    };
    const offer = {
      confirmation,
      currentVersion: version,
      candidateVersion: retained.version,
      displayName: plugin.displayName,
    };
    const calls: unknown[] = [];
    let releaseOffer = () => {};
    const pendingOffer = new Promise<void>((resolve) => {
      releaseOffer = resolve;
    });
    const { dom, w } = await boot(undefined, undefined, undefined, {}, (port) => {
      const original = port.get;
      port.get = async (path, params) =>
        path === '/api/plugin-manager/plugins'
          ? { plugins: [plugin] }
          : path.endsWith('/dev.owner.retained')
            ? { plugin: { ...plugin, retainedRollback: plugin.installedVersion === version ? retained : undefined } }
            : original(path, params);
      port.post = async (path, _params, body) => {
        expect(path).toBe('/api/plugin-manager/plugins/install');
        calls.push(body);
        const call = calls.length;
        if (call === 1) await pendingOffer;
        if ([1, 2, 4].includes(call))
          throw Object.assign(new Error('Review retained release'), {
            status: 409,
            code: 'ARCHIVE_REPLACEMENT_CONFIRMATION_REQUIRED',
            replacement: offer,
          });
        if (calls.length === 3) throw new Error('The installed release changed. Review a new offer.');
        plugin.installedVersion = retained.version;
        return { pluginId: plugin.pluginId, pluginInstanceId: plugin.pluginInstanceId };
      };
    });
    try {
      w.eval("go('extItem','dev.owner.retained')");
      await w.__settled();
      const button = () => w.document.querySelector('[data-act="pluginRetainedRollback"]');
      expect(button()).not.toBeNull();
      button().click();
      button().click();
      releaseOffer();
      await w.__settled();
      expect(calls).toHaveLength(1);
      expect(w.eval('S.dialog.kind')).toBe('pluginRetainedRollback');
      expect(w.document.querySelector('[role="dialog"]').textContent).toContain(retained.version);
      expect(w.document.querySelector('[role="dialog"]').textContent).toContain(version);
      w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await w.__settled();
      expect(calls).toHaveLength(1);
      expect(plugin.installedVersion).toBe(version);
      button().click();
      await w.__settled();
      await w.eval('dialogSubmit()');
      await w.__settled();
      expect(plugin.installedVersion).toBe(version);
      expect(w.document.body.textContent).toContain('The installed release changed. Review a new offer.');
      button().click();
      await w.__settled();
      await w.eval('dialogSubmit()');
      await w.__settled();
      const request = {
        source: { kind: 'catalog', catalogId: plugin.pluginId },
        expectedVersion: retained.version,
        expectedDigest: retained.packageDigest,
      };
      expect(calls).toEqual([
        { ...request, rollback: {} },
        { ...request, rollback: {} },
        { ...request, rollback: { confirmation } },
        { ...request, rollback: {} },
        { ...request, rollback: { confirmation } },
      ]);
      expect(plugin.installedVersion).toBe(retained.version);
      expect(button()).toBeNull();
    } finally {
      dom.window.close();
    }
  },
);

it('waits for plugin update receipts and keeps offline installation inside the existing file dialog', async () => {
  const plugin = {
    pluginId: 'dev.owner.update',
    displayName: 'Owner plugin',
    artifact: 'installed',
    intent: 'enabled',
    lifecycleRevision: 7,
    availableVersion: '2.0.0',
    installedVersion: '1.0.0',
    contributions: [],
    actions: { install: true, setEnabled: true, uninstall: true, blockingReasons: [] },
    configFields: [],
    source: { kind: 'catalog', catalogId: 'dev.owner.update' },
  };
  const calls: { path: string; body: unknown }[] = [];
  const { dom, w, action, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
    const original = port.get;
    port.get = async (path, params) =>
      path === '/api/plugin-manager/plugins'
        ? { plugins: [plugin] }
        : path.endsWith('/dev.owner.update')
          ? {
              plugin: {
                ...plugin,
                retainedRollback:
                  plugin.installedVersion === '2.0.0' ? { version: '1.0.0', packageDigest: 'retained-sri' } : undefined,
              },
            }
          : original(path, params);
    port.post = async (path, _params, body) => {
      calls.push({ path, body });
      plugin.lifecycleRevision = 8;
      plugin.installedVersion = '2.0.0';
      return { plugin };
    };
  });
  try {
    w.eval("go('extItem','dev.owner.update')");
    await w.__settled();
    const update = w.document.querySelector('[data-act="capUpdate"]');
    expect(update).not.toBeNull();
    update.click();
    await w.eval('dialogSubmit()');
    await w.__settled();
    expect(calls).toEqual([
      {
        path: '/api/plugin-manager/plugins/dev.owner.update/update',
        body: { expectedVersion: '2.0.0', expectedRevision: 7 },
      },
    ]);
    expect(w.document.querySelector('[data-act="pluginRetainedRollback"]')).not.toBeNull();
    w.eval('A.installFile()');
    await w.__settled();
    const input = w.document.getElementById('cap-file');
    Object.defineProperty(input, 'files', { value: [new w.File(['archive'], 'owner.tgz')] });
    input.dispatchEvent(new w.Event('change', { bubbles: true }));
    await w.eval('dialogSubmit()');
    await w.__settled();
    expect(action).toHaveBeenCalledWith('pluginArchive', {}, input);
    expect(errors).not.toHaveBeenCalled();
  } finally {
    dom.window.close();
  }
});

it('reads inbox confirmations and uses native mention revision coordinates for resolve, restore and undo', async () => {
  const calls: { path: string; body: unknown }[] = [];
  const mention = {
    threadId: 'source-thread',
    messageId: 'mention-source',
    content: '@owner native mention',
    catId: 'codex',
    expectedRevision: 11,
    timestamp: 1,
  };
  let handled = false;
  const { dom, w, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
    const original = port.get;
    port.get = async (path, params) => {
      if (path === '/api/concierge/work/decisions')
        return {
          status: 'available',
          identity: { ownerUserId: 'owner' },
          observedAt: 1793664000000,
          page: { offset: 0, limit: 20, hasMore: false },
          items:
            params?.mentionPeriod === 'handled'
              ? handled
                ? [{ decisionRef: 'm', userMention: { ...mention, handledReason: 'ignored' } }]
                : []
              : handled
                ? []
                : [{ decisionRef: 'm', userMention: mention }],
        };
      if (path === '/api/concierge/confirmations')
        return {
          confirmations: [
            {
              id: 'confirm',
              messageId: 'confirm-mid',
              status: 'rendered',
              action: { kind: 'propose_thread', title: 'Native confirmation' },
            },
            {
              id: 'confirmed',
              messageId: 'confirmed-mid',
              status: 'confirmed',
              action: { kind: 'propose_thread', title: 'Native completed confirmation' },
            },
          ],
        };
      if (path === '/api/concierge/work/mentions/last-handling')
        return { receipt: { undoId: '938aefc1-3c5b-48e3-9764-80b217449048', remaining: 1 } };
      if (path === '/api/concierge/thread') return { threadId: 'concierge-owner' };
      return original(path, params);
    };
    port.post = async (path, _params, body) => {
      calls.push({ path, body });
      if (path.endsWith('/handle')) handled = true;
      if (path.endsWith('/restore') || path.endsWith('/undo')) handled = false;
      return { undoId: '938aefc1-3c5b-48e3-9764-80b217449048' };
    };
  });
  try {
    w.eval('A.inboxToggle({},document.getElementById("app"))');
    await w.__settled();
    expect(w.document.body.textContent).toContain('Native confirmation');
    w.eval("CS.ib.view='approvals';render(true)");
    await w.__settled();
    expect(w.document.body.textContent).toContain('Native confirmation');
    w.eval("CS.ib.apTab='history';render(true)");
    await w.__settled();
    expect(w.document.body.textContent).toContain('Native completed confirmation');
    w.eval("CS.ib.view='main';render(true)");
    await w.__settled();
    const done = w.document.querySelector('[data-act="cafeIbDone"][data-kind="mention"]');
    expect(done).not.toBeNull();
    done.click();
    await vi.waitFor(() => expect(calls.some((c) => c.path.endsWith('/resolve'))).toBe(true));
    await w.__settled();
    expect(calls).toContainEqual({
      path: '/api/concierge/work/mentions/source-thread/resolve',
      body: { expectedMessageId: 'mention-source', expectedRevision: 11 },
    });
    const undo = await w.eval('ENT.ibAt.remove(ENT.ibAt.get("mention-source"))');
    expect(calls).toContainEqual({
      path: '/api/concierge/work/mentions/handle',
      body: {
        requests: [{ threadId: 'source-thread', messageId: 'mention-source', expectedRevision: 11 }],
      },
    });
    await undo();
    expect(calls).toContainEqual({
      path: '/api/concierge/work/mentions/undo',
      body: { undoId: '938aefc1-3c5b-48e3-9764-80b217449048' },
    });
    await w.eval('ENT.ibAt.remove(ENT.ibAt.get("mention-source"))');
    w.eval("CS.ib.view='ignored';CS.ib.ignTime='earlier';render(true)");
    await w.__settled();
    const restore = w.document.querySelector('[data-act="remove"][data-entity="ibIgnored"]');
    expect(restore).not.toBeNull();
    restore.click();
    await vi.waitFor(() => expect(calls.some((c) => c.path.endsWith('/restore'))).toBe(true));
    await w.__settled();
    expect(calls).toContainEqual({
      path: '/api/concierge/work/mentions/restore',
      body: { threadId: 'source-thread', messageId: 'mention-source', expectedRevision: 11 },
    });
    expect(errors).not.toHaveBeenCalled();
  } finally {
    dom.window.close();
  }
});

it('shows desktop companion loss only from the declared plugin space and accepts a live show receipt', async () => {
  const plugin = {
    pluginId: 'dev.owner.companion',
    displayName: 'Owner companion',
    artifact: 'installed',
    intent: 'enabled',
    actions: {},
    source: { kind: 'local-archive' },
  };
  const fragment = {
    id: 'companion',
    views: { 'owner.companion': { type: 'frame', route: 'companion', src: 'https://companion.test/client/' } },
  };
  const writes: string[] = [];
  const { dom, w, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
    const original = port.get;
    port.get = async (path, params) =>
      path === '/api/plugin-manager/plugins'
        ? { plugins: [plugin] }
        : path === '/api/plugin-manager/pdl/' + plugin.pluginId + '/index'
          ? { fragment }
          : path === '/api/concierge/desktop'
            ? { presence: null, desktopLost: true, lossId: 'actual-loss' }
            : original(path, params);
    port.post = async (path) => {
      writes.push(path);
      return { presence: { state: 'visible', maxAgeMs: 15000 } };
    };
  });
  try {
    w.eval("go('companion')");
    await w.__settled();
    expect(w.document.querySelector('iframe[src="https://companion.test/client/"]')).not.toBeNull();
    const restore = w.document.querySelector('[data-act="companionRestore"]');
    expect(restore.dataset.lossId).toBe('actual-loss');
    restore.click();
    await vi.waitFor(() => expect(writes).toEqual(['/api/concierge/desktop/show']));
    await w.__settled();
    expect(w.document.querySelector('[data-act="companionRestore"]')).toBeNull();
    expect(errors).not.toHaveBeenCalled();
  } finally {
    dom.window.close();
  }
});

it('opens the declared branch text dialog and dispatches its original source and edited content', async () => {
  const { dom, w, ui, action, errors } = await boot();
  try {
    w.eval("A.modal({v:'branch',mid:'reply-1'})");
    await w.__settled();
    const input = w.document.getElementById('br-text');
    expect(input.value).toContain('消息已接入');
    input.value = 'Branch input';
    input.dispatchEvent(new w.Event('input', { bubbles: true }));
    const form = w.document.querySelector('form[data-form="cafeModal"]');
    expect(form).not.toBeNull();
    form.dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() =>
      expect(action).toHaveBeenCalledWith('threadBranch', { mid: 'reply-1', text: 'Branch input' }),
    );
    await vi.waitFor(() => expect(ui.modal).toBeNull());
    expect(errors).not.toHaveBeenCalled();
  } finally {
    dom.window.close();
  }
});

it('labels the declared queue continue control from copy and sends the actual entry id and selected mode', async () => {
  const { dom, w, action, errors } = await boot(undefined, (data) => {
    data.queue.push({
      id: 'actual-queue',
      threadId: data.threadId,
      userId: 'owner',
      content: 'Owner queued input',
      messageId: 'queued-source',
      mergedMessageIds: [],
      from: { kind: 'user', userId: 'owner' },
      targetCats: ['codex'],
      intent: 'execute',
      status: 'queued',
      createdAt: 1,
    });
  });
  try {
    const send = w.document.querySelector('[data-act="cafeQueueSend"]');
    expect(send.getAttribute('aria-label')).toBe('现在发出');
    send.click();
    await w.__settled();
    const cut = w.document.querySelector('input[name="steer"][value="cut"]');
    cut.checked = true;
    await w.eval('dialogSubmit()');
    await w.__settled();
    expect(action).toHaveBeenCalledWith('cafeQueueSend', { id: 'actual-queue', mode: 'cut' });
    expect(errors).not.toHaveBeenCalled();
  } finally {
    dom.window.close();
  }
});

describe('Agent Access detection readiness', () => {
  async function detectBoot(
    nativeDetect: (args: { journeyId: string; refresh: string }) => unknown,
    theme = 'sys:1',
    emptyRoster = false,
  ) {
    return boot(
      undefined,
      emptyRoster
        ? (data) => {
            data.cats = [];
          }
        : undefined,
      undefined,
      {},
      (port) => {
        const get = port.get;
        port.get = async (path, params) => {
          if (path === '/api/config/console-themes') return { themes: { active: theme, customs: [] } };
          if (path === '/api/accounts') return { providers: [] };
          if (path.startsWith('/api/accounts/') && path.endsWith('/members')) return { selection: { members: [] } };
          return get(path, params);
        };
        const action = port.action;
        port.action = (name, args, element) => {
          if (name === 'membersRead') return advancedMemberMetadata();
          if (name === 'nativeDetect') return nativeDetect(args as { journeyId: string; refresh: string });
          if (name === 'qsRuntimeModels') {
            const { slot, runtime } = JSON.parse(args.value);
            return { slot: { ...slot, runtime }, capabilities: { modelOptions: [], effortOptions: null } };
          }
          return action(name, args, element);
        };
      },
    );
  }

  it.each(['sys:1', 'pkg:v2'])('keeps legacy DSH when the Kimi adapter is disabled in %s', async (theme) => {
    const kimi = 'plugin:official.agent-kimi/kimi';
    const second = 'plugin:test.second/second';
    const splitCandidate = (ref: string, label: string) => ({
      id: ref,
      label,
      clientId: 'acp',
      installed: true,
      models: [],
      acp: { agentProvider: ref, command: 'plugin-agent', startupArgs: [] },
    });
    const desktop = {
      id: 'dsh-desktop',
      label: 'DSH Desktop',
      clientId: 'acp',
      installed: true,
      models: [],
      dshDesktop: true,
      discoveryStatus: 'configured',
      acp: { command: 'C:/DSH/resources/runtime/cli/bin/dsh.cmd', startupArgs: ['--profile', 'acp'] },
    };
    let enabled = true;
    const payloads: unknown[] = [];
    const fetchMock = vi.mocked(apiFetch);
    const previous = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (path, init) => {
      if (path === '/api/agent-access/v1/detect') {
        payloads.push(JSON.parse(String(init?.body)));
        return Response.json({
          readiness: { state: 'ready' },
          candidates: [
            desktop,
            ...(enabled ? [{ ...splitCandidate(kimi, 'Kimi Code'), requiresSetup: true, setupTarget: 'plugin' }] : []),
            { ...splitCandidate(second, 'Other split client'), requiresSetup: false },
          ],
        });
      }
      if (path === '/api/cats') return Response.json({ cats: [] });
      if (path === '/api/accounts') return Response.json({ providers: [] });
      if (path === '/api/cat-templates') return Response.json({ templates: [] });
      throw new Error(String(path));
    });
    const { dom, w } = await detectBoot(
      ({ journeyId, refresh }) => detectNativeMembers(journeyId, refresh === 'true'),
      theme,
    );
    try {
      w.eval('go("members")');
      await w.__settled();
      expect(w.eval('PACK_LOADED')).toBeNull();
      const entry = w.document.querySelector('[data-entry="members.detect"]') as HTMLElement;
      expect(entry).not.toBeNull();
      entry.click();
      await w.__settled();
      expect(payloads).toEqual([{ refresh: false }]);
      expect(w.document.body.textContent).toContain('Kimi Code');
      expect(w.document.body.textContent).toContain('Other split client');
      expect(w.document.body.textContent).toContain('DSH Desktop');
      expect(w.eval('S.nativeSetup.detectedRuntimes.map(r=>r.acp?.agentProvider ?? null)')).toEqual([
        null,
        kimi,
        second,
      ]);
      expect(w.eval('S.nativeSetup.detectedRuntimes.map(r=>r.selectable)')).toEqual([true, false, true]);
      const summary = w.document.querySelector('[data-note="native-probe"] .toolbar .val');
      expect(summary?.textContent).toContain('3');
      expect(w.document.querySelectorAll('[data-act="nativeReadinessAction"]').length).toBe(1);

      enabled = false;
      const refresh = w.document.querySelector('[data-act="nativeDetect"]') as HTMLElement;
      expect(refresh).not.toBeNull();
      refresh.click();
      await w.__settled();
      expect(payloads).toEqual([{ refresh: false }, { refresh: true }]);
      expect(w.document.body.textContent).not.toContain('Kimi Code');
      expect(w.document.body.textContent).toContain('Other split client');
      expect(w.document.body.textContent).toContain('DSH Desktop');
      expect(w.eval('S.nativeSetup.detectedRuntimes[0].acp.command')).toBe(desktop.acp.command);
      expect(w.eval('S.nativeSetup.detectedRuntimes.map(r=>r.selectable)')).toEqual([true, true]);
      expect(w.document.querySelectorAll('[data-act="nativeReadinessAction"]').length).toBe(0);
    } finally {
      if (previous) fetchMock.mockImplementation(previous);
      else fetchMock.mockReset();
      dom.window.close();
    }
  });

  it('finishes from the member page without writing the first-run receipt', async () => {
    const { dom, w, action } = await detectBoot(() => ({ roleSlots: [], detectedRuntimes: [] }));
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      const done = w.document.querySelector('[data-act="nativeSetupSkip"]');
      expect(done).not.toBeNull();
      done!.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
      await w.__settled();
      expect(action.mock.calls.some(([name]) => name === 'guideEntryComplete')).toBe(false);
      expect(action.mock.calls.some(([name]) => name === 'guideEntryDismiss')).toBe(false);
      expect(w.eval('S.popOn.nativeSetup')).toBe(false);
    } finally {
      dom.window.close();
    }
  });

  it('finishes from the member page on the default theme without writing the receipt', async () => {
    const { dom, w, action } = await detectBoot(() => ({ roleSlots: [], detectedRuntimes: [] }), 'sys:1');
    try {
      w.eval('go("members")');
      await w.__settled();
      expect(w.eval('PACK_LOADED')).toBeNull();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      const done = w.document.querySelector('[data-act="nativeSetupSkip"]');
      expect(done).not.toBeNull();
      done!.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
      await w.__settled();
      expect(action.mock.calls.some(([name]) => name === 'guideEntryComplete')).toBe(false);
      expect(action.mock.calls.some(([name]) => name === 'guideEntryDismiss')).toBe(false);
    } finally {
      dom.window.close();
    }
  });

  it('writes the dismissed receipt only when the first-run popup closes', async () => {
    const { dom, w, action } = await detectBoot(() => ({ roleSlots: [], detectedRuntimes: [] }));
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval(
        'S.nativeSetupFrom="guide";S.popOn.nativeSetup=true;S.nativeSetup={journeyId:"guide-journey",rows:[],detectedRuntimes:[],busy:false,submitError:"",failedPartner:null};render(true)',
      );
      await w.__settled();
      w.eval('popClose("nativeSetup")');
      await w.__settled();
      expect(action.mock.calls.some(([name]) => name === 'guideEntryDismiss')).toBe(true);
      expect(action.mock.calls.some(([name]) => name === 'guideEntryComplete')).toBe(false);
    } finally {
      dom.window.close();
    }
  });

  it('renders the agent-access readiness state and its install action', async () => {
    const { dom, w } = await detectBoot(() => ({
      readiness: { state: 'missing', action: 'install' },
      roleSlots: [],
      detectedRuntimes: [],
    }));
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      expect(w.document.body.textContent).toContain('还没有安装接入插件');
      const install = w.document.querySelector('[data-act="nativeReadinessAction"]');
      expect(install).not.toBeNull();
      install!.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
      await w.__settled();
      expect(w.eval('S.route')).toBe('ext');
    } finally {
      dom.window.close();
    }
  });

  it('uses the host readiness action for a failed plugin state', async () => {
    const { dom, w } = await detectBoot(() => ({
      readiness: { state: 'failed', action: 'repair' },
      roleSlots: [],
      detectedRuntimes: [],
    }));
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      const action = w.document.querySelector('[data-act="nativeReadinessAction"]');
      expect(action?.textContent).toContain('修复');
      expect(w.document.body.textContent).not.toContain('重试');
    } finally {
      dom.window.close();
    }
  });

  it('does not render a readiness warning when the plugin is ready', async () => {
    const { dom, w } = await detectBoot(() => ({ readiness: { state: 'ready' }, roleSlots: [], detectedRuntimes: [] }));
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      expect(w.document.body.textContent).not.toContain('还没有安装接入插件');
      expect(w.document.querySelector('[data-act="nativeCreate"]').disabled).toBe(true);
      expect(w.document.body.textContent).toContain('当前没有可用客户端');
    } finally {
      dom.window.close();
    }
  });

  it('shows partial candidate failures without hiding the ready state', async () => {
    const { dom, w } = await detectBoot(() => ({
      readiness: { state: 'ready' },
      roleSlots: [],
      detectedRuntimes: [],
      partialFailures: [{ id: 'broken' }],
    }));
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      expect(w.document.body.textContent).toContain('部分候选探测失败（1）');
      expect(w.document.body.textContent).not.toContain('还没有安装接入插件');
    } finally {
      dom.window.close();
    }
  });

  it('keeps the detect entry on the default theme for an empty and an existing roster', async () => {
    for (const empty of [true, false]) {
      const { dom, w } = await detectBoot(() => ({ roleSlots: [], detectedRuntimes: [] }), 'sys:1', empty);
      try {
        w.eval('go("members")');
        await w.__settled();
        expect(w.eval('PACK_LOADED')).toBeNull();
        expect(w.document.querySelector('[data-entry="members.detect"]')).not.toBeNull();
        expect(w.document.body.textContent).toContain('初次见面，组建你的猫猫小队');
      } finally {
        dom.window.close();
      }
    }
  });

  it('keeps the detect entry on the simplified theme for an empty roster too', async () => {
    const { dom, w } = await boot(
      undefined,
      (data) => {
        data.cats = [];
      },
      undefined,
      {},
      (port) => {
        const get = port.get;
        port.get = async (path, params) => {
          if (path === '/api/config/console-themes') return { themes: { active: 'pkg:v2', customs: [] } };
          if (path === '/api/accounts') return { providers: [] };
          if (path.startsWith('/api/accounts/') && path.endsWith('/members')) return { selection: { members: [] } };
          return get(path, params);
        };
        const action = port.action;
        port.action = (name, args, element) =>
          name === 'membersRead'
            ? advancedMemberMetadata()
            : name === 'nativeDetect'
              ? []
              : action(name, args, element);
      },
    );
    try {
      w.eval('go("members")');
      await w.__settled();
      expect(w.eval('PACK_LOADED')).toBeNull();
      expect(w.document.querySelector('[data-entry="members.detect"]')).not.toBeNull();
    } finally {
      dom.window.close();
    }
  });

  it('renders the readiness action in the simplified theme too', async () => {
    const { dom, w } = await detectBoot(
      () => ({
        readiness: { state: 'missing', action: 'install' },
        roleSlots: [],
        detectedRuntimes: [],
        partialFailures: [],
      }),
      'pkg:v2',
    );
    try {
      w.eval('go("members")');
      await w.__settled();
      expect(w.eval('PACK_LOADED')).toBeNull();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      expect(w.document.body.textContent).toContain('还没有安装接入插件');
      expect(w.document.querySelector('[data-act="nativeReadinessAction"]')).not.toBeNull();
    } finally {
      dom.window.close();
    }
  });

  it('keeps missing commands and failed probes separate from configuration actions', async () => {
    const { dom, w } = await detectBoot(() => ({
      readiness: { state: 'ready' },
      roleSlots: [],
      detectedRuntimes: [
        {
          id: 'plugin:example.client/main',
          label: 'Local Agent',
          installed: false,
          selectable: false,
          setupTarget: 'inline',
          setupHint: 'sample-cli',
          readiness: { status: 'not_installed', loginCommand: 'stale login' },
        },
        {
          id: 'plugin:example.unknown/probe',
          label: 'Unknown',
          installed: false,
          selectable: false,
          setupHint: 'other-cli --version',
          setupTarget: 'inline',
          readiness: { status: 'unknown' },
        },
      ],
      partialFailures: [],
    }));
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      const probe = w.document.querySelector('[data-note="native-probe"]');
      const clients = probe?.querySelectorAll('ul[data-note="native-probe-status"] > li[data-note="native-client"]');
      expect(clients).toHaveLength(2);
      expect(clients?.[0]?.textContent).toContain('Local Agent');
      expect(clients?.[1]?.textContent).toContain('Unknown');
      expect(probe?.textContent).toContain('sample-cli');
      expect(probe?.textContent).toContain('PATH');
      expect(probe?.textContent).toContain('探测失败');
      const failure = probe?.querySelectorAll('[data-note="native-client"]')[1];
      expect(failure?.textContent).toContain('other-cli --version');
      expect(failure?.textContent).toContain('PATH');
      expect(probe?.textContent).not.toContain('复制登录命令');
      expect(probe?.textContent).not.toContain('选择模型');
      expect(w.document.querySelector('[data-act="nativeReadinessAction"]')).toBeNull();
      expect(w.document.querySelector('[data-act="nativeCopyLogin"]')).toBeNull();
    } finally {
      dom.window.close();
    }
  });

  it('respects a custom provider account setup target before team creation', async () => {
    const { dom, w } = await detectBoot(() => ({
      readiness: { state: 'ready' },
      roleSlots: [],
      detectedRuntimes: [
        {
          id: 'plugin:example.client/custom',
          label: 'Custom provider',
          installed: true,
          selectable: false,
          setupTarget: 'accounts',
          setupHint: 'Choose an independent account',
          readiness: { status: 'login_required' },
        },
      ],
      partialFailures: [],
    }));
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      const probe = w.document.querySelector('[data-note="native-probe"]');
      expect(probe?.textContent).toContain('Choose an independent account');
      const action = probe?.querySelector('[data-act="nativeReadinessAction"]');
      expect(action?.textContent).toContain('打开账户设置');
      action?.click();
      await w.__settled();
      expect(w.eval('S.route')).toBe('accounts');
    } finally {
      dom.window.close();
    }
  });

  it('shows sign-in-required and failed candidates instead of a single unavailable state', async () => {
    const { dom, w } = await detectBoot(() => ({
      readiness: { state: 'ready' },
      roleSlots: [],
      detectedRuntimes: [
        {
          id: 'codex',
          label: 'Codex',
          installed: true,
          selectable: false,
          readiness: { status: 'login_required', loginCommand: 'codex login' },
        },
        { id: 'broken', label: 'Broken', installed: true, selectable: false, readiness: { status: 'error' } },
        {
          id: 'needs-settings',
          label: 'Needs settings',
          setupTarget: 'plugin',
          installed: true,
          selectable: false,
          readiness: { status: 'login_required' },
        },
        { id: 'ready', label: 'Ready without action', installed: true, selectable: true },
      ],
      partialFailures: [{ id: 'broken' }],
    }));
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      expect(w.document.body.textContent).toContain('需登录');
      expect(w.document.body.textContent).toContain('探测失败');
      w.eval('copyText = function (text) { window.copiedLoginCommand = text; }');
      const login = w.document.querySelector(
        '[data-act="nativeCopyLogin"][data-id="codex"]',
      ) as HTMLButtonElement | null;
      expect(login).not.toBeNull();
      login?.click();
      expect(w.eval('window.copiedLoginCommand')).toBe('codex login');
      const settingsAction = '[data-act="nativeReadinessAction"]';
      const clients = Array.from(w.document.querySelectorAll('[data-note="native-client"]') as NodeListOf<HTMLElement>);
      const blocked = clients.find((client) => client.textContent?.includes('Needs settings'));
      const ready = clients.find((client) => client.textContent?.includes('Ready without action'));
      const openSettings = blocked?.querySelector<HTMLButtonElement>(settingsAction);
      expect(openSettings?.textContent).toBe('打开插件设置');
      expect(login?.closest('[data-note="native-client"]')?.querySelector(settingsAction)).toBeNull();
      expect(ready?.querySelector(settingsAction)).toBeNull();
      openSettings?.click();
      await w.__settled();
      expect(w.eval('S.route')).toBe('ext');
    } finally {
      dom.window.close();
    }
  });
});

describe('W2 handler coverage', () => {
  it('registers wsMore with the prototype tab conditions and runs the existing focus, split and close actions', async () => {
    const { dom, w, buildModels, errors } = await boot();
    try {
      w.eval(
        "navTabs('panel').list=[{k:'files'},{k:'team'},{k:'tasks'}];rtMenuSt('panel').pins=['team'];rtShow('panel','files');render(true)",
      );
      const items = () => w.eval("menuItems('wsMore')");
      const run = (data: object) => {
        w.__menuAction = data;
        return w.eval('A[__menuAction.act](__menuAction.data)');
      };
      expect(items()).toMatchObject([
        {
          label: '专注',
          help: '只留当前这个工具常驻打开，其他标签先收起；聊天照常在旁边',
          act: 'toggle',
          data: { path: 'ws.focus' },
        },
        { label: '左右并排', act: 'tab', data: { op: 'split', r: 'panel' }, cur: false },
        { label: '关闭其他标签', act: 'tab', data: { op: 'closeOthers', r: 'panel' } },
        { label: '关闭全部未固定标签', act: 'tab', data: { op: 'closeUnpinned', r: 'panel' } },
        { label: '收起工作台', act: 'close', data: { path: 's.panel' } },
      ]);
      await run(items()[0]);
      await w.__settled();
      expect(w.eval('S.ws.focus')).toBe(true);
      expect(items()[0]).toMatchObject({ label: w.eval("tc('frame.exitFocus')"), help: undefined });
      await run(items()[0]);
      expect(w.eval('S.ws.focus')).toBe(false);
      await run(items()[1]);
      expect(w.eval("navTabs('panel').split")).toEqual({ left: 'files', right: null });
      expect(items()[1].cur).toBe(true);
      await run(items()[1]);
      expect(w.eval("navTabs('panel').split")).toBeNull();
      await run(items()[2]);
      expect(w.eval("navTabs('panel').list.map(function(t){return t.k;})")).toEqual(['team', 'files']);
      expect(items().some((item: { data?: { op?: string } }) => item.data?.op === 'closeOthers')).toBe(false);
      await run(items().find((item: { data?: { op?: string } }) => item.data?.op === 'closeUnpinned'));
      expect(w.eval("navTabs('panel').list.map(function(t){return t.k;})")).toEqual(['team']);
      expect(w.eval('S.panel')).toBe('home');
      expect(items().some((item: { act: string }) => item.act === 'toggle')).toBe(false);
      w.eval("navTabs('panel').list=[{k:'team'}];rtShow('panel','team');render(true)");
      expect(items().map((item: { act: string }) => item.act)).toEqual(['toggle', 'close']);
      w.eval("navTabs('panel').split={left:'team',right:null}");
      expect(items()[1]).toMatchObject({ data: { op: 'split', r: 'panel' }, cur: true });
      w.eval("navTabs('panel').split=null;S.panelWide=true");
      await run(items().at(-1));
      expect(w.eval('[S.panel,S.panelWide]')).toEqual([null, false]);
      expect(buildModels).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });

  it('registers wsRec with numeric menu coordinates and downloads only the held real recording source', async () => {
    const voice = {
      ...ownerData().voice,
      saved: {
        owner: 'pdl-test',
        summary: {
          recording_paths: { mic: '/recordings/first.wav', app: '/recordings/second.wav' },
          recording_path: '/recordings/first.wav',
        },
      },
      worktrees: [{ id: 'voice-wt', root: '/recordings', branch: 'main' }],
    };
    voice.services = { ...voice.services, load: '' };
    const { dom, w, port, buildModels, errors } = await boot(
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      {},
      { voice },
    );
    try {
      w.eval("ENGINE_PARTS.openTab('panel','voice');");
      w.document.querySelectorAll('[data-view="cafe.ws.voice"] .lr-head').forEach((el: HTMLElement) => el.click());
      const items = () =>
        [...w.document.querySelectorAll('[data-view="cafe.ws.voice"] [data-act="download"]')]
          .filter((el) => el.dataset.source.includes('second.wav') || el.dataset.source.includes('changed.wav'))
          .map((el) => ({
            act: 'download',
            data: { source: decodeURIComponent(el.dataset.source), name: decodeURIComponent(el.dataset.name) },
          }));
      const source = 'https://api.test/api/workspace/file/download?worktreeId=voice-wt&path=second.wav';
      expect(items()).toMatchObject([{ act: 'download', data: { source, name: 'second.wav' } }]);
      expect(w.eval('VM.cafeWsVoice().items')).toHaveLength(2);
      const download = vi.fn();
      w.__download = download;
      w.eval('PLATFORM.download=__download');
      w.__downloadArgs = items()[0].data;
      w.eval('A.download(window.__downloadArgs)');
      expect(download).toHaveBeenCalledWith('second.wav', { url: source });
      w.eval("A.close({path:'s.menu'})");
      await vi.waitFor(() => expect(w.eval("PACK_LIST.some((pack) => pack.id === 'test-overlay')")).toBe(true));
      await w.__settled();
      const render = vi.fn(w.eval('render'));
      w.__menuRender = render;
      w.eval('render=__menuRender');
      const get = vi.mocked(port.get).mockClear();
      const post = vi.mocked(port.post).mockClear();
      expect(w.clowderChat.pushProject({ voice })).toEqual({
        voice: { added: [], changed: [], removed: [], orderChanged: false, fields: [] },
      });
      expect(render).not.toHaveBeenCalled();
      voice.saved.summary.recording_paths.app = '/recordings/changed.wav';
      expect(items()[0].data.source).toBe(source);
      expect(w.clowderChat.pushProject({ voice })).toEqual({
        voice: {
          added: [],
          changed: [],
          removed: [],
          orderChanged: false,
          fields: ['voice.saved.summary.recording_paths.app'],
        },
      });
      await w.__settled();
      expect(render).toHaveBeenCalledTimes(1);
      expect(items()[0].data).toEqual({
        source: 'https://api.test/api/workspace/file/download?worktreeId=voice-wt&path=changed.wav',
        name: 'changed.wav',
      });
      voice.saved.summary.recording_paths.app = '/outside/changed.wav';
      w.clowderChat.pushProject({ voice });
      await w.__settled();
      expect(items()).toMatchObject([]);
      expect(buildModels).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });

  it('keeps the r145 quota view without the removed demo menu trigger', async () => {
    const { dom, w, buildModels, errors } = await boot(undefined, undefined, undefined, () => ({
      cafeWsOps: {
        load: '',
        cur: 'quota',
        sections: [{ v: 'quota', label: '额度与用量' }],
        facts: { refreshedAt: '', usage: { calls: 0, total: 0, input: 0, output: 0, cost: 0 } },
        quota: {
          refreshLabel: '刷新',
          pools: [],
          route: [],
          routeNote: '',
          days: [],
          cats: [],
          tf: '',
          tt: '',
          tr: 7,
          toolStats: { calls: 0, success: 0, error: 0 },
          bars: [],
          tools: [],
          toolCats: [],
        },
      },
    }));
    try {
      w.eval("ENGINE_PARTS.openTab('panel','ops');render(true)");
      await w.__settled();
      expect(w.eval('typeof MENU_FNS.wsQuotaM')).toBe('undefined');
      expect(w.eval('typeof A.wsQuotaNotify')).toBe('undefined');
      expect(w.eval("menuItems('wsQuotaM')")).toEqual([]);
      expect(w.document.querySelector('[data-view="cafe.ws.ops"] [data-menu="wsQuotaM"]')).toBeNull();
      expect(buildModels).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });

  it('opens, searches and toggles the workbench launcher through the declared trigger', async () => {
    const { dom, w } = await boot();
    try {
      await w.eval('A.wsReopen({})');
      expect(w.eval('S.panel')).toBe('home');
      w.eval("A.wsPop({v:'launcher'},document.querySelector('[data-act=wsPop]'))");
      expect(w.document.querySelector('[data-pop="ws.launcher"]')).not.toBeNull();
      expect(w.document.activeElement?.id).toBe('ws-q');
      w.eval("INPUTS.wsQ({target:{value:'missing-tool-query'}})");
      expect(w.eval('S.wsQ')).toBe('missing-tool-query');
      expect(w.document.querySelector('[data-pop="ws.launcher"]')?.textContent).toContain('missing-tool-query');
      w.eval("A.wsPop({v:'launcher'},document.querySelector('[data-act=wsPop]'))");
      expect(w.document.querySelector('[data-pop="ws.launcher"]')).toBeNull();
    } finally {
      dom.window.close();
    }
  });

  it('opens a directory in the file tool and creates a file relative to that directory', async () => {
    const { dom, w, action } = await boot(undefined, undefined, undefined, {
      files: { load: '', tree: {}, found: [], modes: [] },
    });
    try {
      await w.eval("A.dirOpen({ p:'src/'})");
      expect(w.eval('S.ws.dir')).toBe('src/');
      expect(w.eval('S.panel')).toBe('files');
      w.eval("A.dialog({kind:'wcCreate',k:'file'})");
      w.document.getElementById('dlg-in').value = 'note.md';
      await w.eval('dialogSubmit()');
      expect(action).toHaveBeenCalledWith('fileCreate', { kind: 'file', path: 'src/note.md' }, undefined);
    } finally {
      dom.window.close();
    }
  });

  it('reopens the last visible tool outside a conversation and retains an explicit tool view', async () => {
    const { dom, w, ui, action } = await boot();
    action.mockImplementation((name, args) => {
      if (name === 'worksPage') (ui.workspace!.reviews as { works: { page: boolean } }).works.page = args.v === 'true';
    });
    try {
      w.eval("S.lastPanel='files'; rtEnsure('panel','exec'); rtShow('panel','exec'); go('works'); S.panel=null");
      expect(w.eval('S.lastPanel')).toBe('files');
      await w.eval('A.wsReopen({})');
      expect(w.eval('S.panel')).toBe('files');
      await w.eval("A.wsTool({ k:'team',view:'prefs'})");
      expect(w.eval("navArg('view',navTabKey('panel','team'))")).toBe('prefs');
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });

  it('scrolls a stream tick after the draw restores its reading anchor, including an unchanged host push', async () => {
    let state = fixtureUi();
    const { dom, w, ui, action, port } = await boot(
      undefined,
      (_data, value) => {
        state = value;
      },
      undefined,
      {},
      (commands) => {
        vi.mocked(commands.action).mockImplementation((name, args) => {
          if (name === 'jump') state.pendingMid = args.mid;
        });
      },
    );
    try {
      const scroll = vi.fn(function (this: HTMLElement) {
        expect(w.eval('window.readingAnchorRestored')).toBe(true);
        expect(this.dataset.mid).toBe('reply-1');
      });
      w.HTMLElement.prototype.scrollIntoView = scroll;
      w.eval(
        'window.readingAnchorRestored=false; beforeRender(function(){window.readingAnchorRestored=false;}); onRender(function(){window.readingAnchorRestored=true;})',
      );
      w.clowderChat.update(port);
      w.document.querySelector('.cafe-tick[data-mid="reply-1"]').click();
      await vi.waitFor(() => expect(scroll).toHaveBeenCalled());
      expect(action).toHaveBeenCalledWith('jump', expect.objectContaining({ mid: 'reply-1' }), undefined);
      expect(ui.pendingMid).toBeUndefined();
    } finally {
      await w.__settled();
      dom.window.close();
    }
  });

  it('routes workspace quotation, text annotation/save and review comparison through their existing owners', async () => {
    const { dom, w, action } = await boot();
    try {
      await w.eval("A.workFileQuote({work:'/project/note.md',quote:'Owner quote'})");
      expect(action).toHaveBeenCalledWith(
        'workFileQuote',
        { work: '/project/note.md', quote: 'Owner quote' },
        undefined,
      );
      await w.eval("A.workTextAnnotate({id:'/project/note.md',quote:'Owner quote'})");
      expect(action).toHaveBeenCalledWith(
        'workTextAnnotate',
        { id: '/project/note.md', quote: 'Owner quote' },
        undefined,
      );
      expect(w.document.activeElement?.id).toBe('an-text');
      w.document.getElementById('an-text').value = 'Owner opinion';
      w.document.getElementById('an-text').dispatchEvent(new w.Event('input', { bubbles: true }));
      await w.eval('FORMS.cafeModal()');
      expect(action).toHaveBeenCalledWith('workTextSave', { body: 'Owner opinion' });
      await w.eval("A.workReviewCompare({round:'2'})");
      expect(action).toHaveBeenCalledWith('workReviewCompare', { round: '2' }, undefined);
    } finally {
      dom.window.close();
    }
  });

  it('registers filmMark for the frozen screening selection and returns to the conversation after acceptance', async () => {
    const { dom, w, action } = await boot();
    try {
      w.eval("CS.pop={kind:'textsel'}");
      await w.eval(
        "A.filmMark({id:'project-owner',screening:'screening-owner',mediaId:'media-owner',at:'1.5',x:'4',y:'8',width:'12',height:'16'})",
      );
      expect(action).toHaveBeenCalledWith(
        'filmMark',
        {
          id: 'project-owner',
          screening: 'screening-owner',
          mediaId: 'media-owner',
          at: '1.5',
          x: '4',
          y: '8',
          width: '12',
          height: '16',
        },
        undefined,
      );
      expect(w.eval('CS.pop')).toBeNull();
      expect(w.eval('S.route')).toBe('chat');
    } finally {
      dom.window.close();
    }
  });

  it('projects replay from the pushed held snapshot without pulling models and registers direct source changes', async () => {
    let replay = {
      thread: 'pdl-test',
      source: 'F901',
      load: '',
      events: [],
      engine: {
        state: 'idle',
        speed: 100,
        currentIndex: 0,
        totalEvents: 0,
        elapsedMs: 0,
        totalDurationMs: 0,
        displayMode: 'cinematic',
        adaptivePacing: true,
        bulletTime: null,
      },
      typingMs: null,
      guideLanguage: 'zh',
      guideScript: [],
      guideHtml: '',
      guideTeam: {},
      messages: [],
      chapters: [],
      features: [{ id: 'feature-owner', featureId: 'F901', title: 'Current feature' }],
    };
    const { dom, w, port, action, buildModels } = await boot(
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      {},
      { replay },
    );
    try {
      buildModels.mockClear();
      replay = { ...replay, features: replay.features.map((row) => ({ ...row, title: 'Unpushed title' })) };
      for (let i = 0; i < 100; i++) expect(w.eval('VM.replay().sources[1].name')).toBe('Current feature');
      expect(buildModels).not.toHaveBeenCalled();
      port.data = { ...port.data, project: { ...(port.data.project as Record<string, unknown>), replay } };
      w.clowderChat.update(port);
      expect(w.eval('VM.replay().sources[1].name')).toBe('Unpushed title');
      await w.eval("A.rpSource({v:'F901'})");
      expect(action).toHaveBeenCalledWith('rpSource', { v: 'F901' }, undefined);
    } finally {
      dom.window.close();
    }
  });
});

it('renders unchanged Markdown once in the owned body, parses only the changed tail and never during projection', async () => {
  const { dom, w, data, push } = await boot();
  try {
    w.eval(
      'window.mdCalls=[];window.realMdLite=mdLite;mdLite=function(source){window.mdCalls.push(source);return window.realMdLite.apply(this,arguments);};ENGINE_PARTS.md=mdLite;',
    );
    const unchanged = w.document.querySelector('[data-stream] > [data-mid="user-1"]');
    data.messages[1] = { ...data.messages[1], content: '**Stable paragraph**.\n\nTail', isStreaming: true };
    push();
    await w.__settled();
    const body = w.document.querySelector('[data-stream] > [data-mid="reply-1"] .md');
    const paragraph = body?.querySelector('p');
    expect(paragraph?.querySelector('b')?.textContent).toBe('Stable paragraph');
    expect(w.mdCalls.length).toBeGreaterThan(0);
    w.mdCalls.length = 0;
    for (let i = 0; i < 20; i++) w.eval('chatMessageVM(chatRead("chatStreamParts").item(1))');
    push();
    await w.__settled();
    expect(w.mdCalls).toHaveLength(0);
    data.messages[1] = { ...data.messages[1], content: '**Stable paragraph**.\n\nTail appended' };
    push();
    await w.__settled();
    expect(w.document.querySelector('[data-stream] > [data-mid="reply-1"] .md')).toBe(body);
    expect(body?.querySelector('p')).toBe(paragraph);
    expect(body?.textContent).toContain('Tail appended');
    expect(w.mdCalls.length).toBeGreaterThan(0);
    expect(w.mdCalls.every((source: string) => !source.includes('Stable paragraph'))).toBe(true);
    expect(w.document.querySelector('[data-stream] > [data-mid="user-1"]')).toBe(unchanged);
  } finally {
    await w.__settled();
    dom.window.close();
  }
});

it('keeps display-math delimiters literal inside a streamed code fence', async () => {
  const { dom, w, data, push } = await boot();
  try {
    const open = '```text\nintro\n$$\nx + y\n$$\n';
    const body = (): Element | null => w.document.querySelector('[data-stream] > [data-mid="reply-1"] .md');
    data.messages[1] = { ...data.messages[1], content: open, isStreaming: true };
    push();
    await w.__settled();
    expect(body()?.querySelector('pre code')?.textContent).toContain('intro');

    data.messages[1] = { ...data.messages[1], content: open + 'tail\n```\n\n$$\nz\n$$\n' };
    push();
    await w.__settled();
    expect(body()?.querySelector(':scope > pre code')?.textContent).toBe('intro\n$$\nx + y\n$$\ntail');
    expect(
      Array.from(body()?.querySelectorAll('[data-rich="math"]') ?? [], (node) => node.getAttribute('data-src')),
    ).toEqual(['z']);
  } finally {
    await w.__settled();
    dom.window.close();
  }
});

it.each([
  '[Unfinished thread ID](/thread/example%E2%82?message=mid)',
  '| --- |',
])('keeps streaming Markdown after an incomplete fragment %s', async (fragment) => {
  const { dom, w, data, push, errors } = await boot();
  try {
    const body = () => w.document.querySelector('[data-stream] > [data-mid="reply-1"] .md');
    const initial = '**Stable paragraph**.\n\n';
    data.messages[1] = { ...data.messages[1], content: initial, isStreaming: true };
    push();
    await w.__settled();
    const stable = body()?.querySelector('p');

    const malformed = initial + fragment + '\n\n';
    data.messages[1] = { ...data.messages[1], content: malformed };
    push();
    await w.__settled();
    expect(body()?.textContent).toContain(fragment);

    data.messages[1] = {
      ...data.messages[1],
      content:
        malformed + '**Continued**\n\n[Jump](/thread/valid%2Dthread?message=mid)\n\n| Header |\n| --- |\n| Cell |',
    };
    push();
    await w.__settled();
    expect(body()?.querySelector('p')).toBe(stable);
    expect(body()?.textContent).toContain(fragment);
    expect(body()?.querySelectorAll('b')[1]?.textContent).toBe('Continued');
    expect(body()?.querySelector('[data-act="msgJump"]')?.textContent).toBe('Jump');
    expect(body()?.querySelector('thead th')?.textContent).toBe('Header');
    expect(body()?.querySelector('tbody td')?.textContent).toBe('Cell');
    expect(errors).not.toHaveBeenCalled();
  } finally {
    dom.window.close();
  }
}, 15_000);

it('uses an imported theme Markdown renderer through streamed message updates', async () => {
  const { dom, w, data, push, errors } = await boot(undefined, undefined, undefined, {}, (fixture) => {
    const get = fixture.get;
    fixture.get = async (path, params) => {
      if (path === '/api/config/console-themes') return { themes: { active: 'pkg:test-overlay', customs: [] } };
      if (path === '/api/console-themes/packages/test-overlay')
        return {
          ...((await builtinThemes.read('test-overlay')) as object),
          components: {
            importedMarkdown: {
              css: [],
              js: [
                "ENGINE_PARTS.md = function (source) { return '<p data-imported-markdown>' + h(source) + '</p>'; };",
              ],
            },
          },
        };
      return get(path, params);
    };
  });
  try {
    expect(w.eval('PDL_THEME.id')).toBe('test-overlay');
    const body = () => w.document.querySelector('[data-stream] > [data-mid="reply-1"] [data-imported-markdown]');
    const source = '# Theme-owned heading';
    data.messages[1] = { ...data.messages[1], content: source, isStreaming: true };
    push();
    await w.__settled();
    expect(body()?.textContent).toBe(source);

    const next = source + '\n\n~~Tail~~';
    data.messages[1] = { ...data.messages[1], content: next };
    push();
    await w.__settled();
    expect(body()?.textContent).toBe(next);
    expect(errors).not.toHaveBeenCalled();
  } finally {
    dom.window.close();
  }
}, 15_000);

it('renders a legacy theme content block bound only to the message html field, including copied rows', async () => {
  const { dom, w, data, push } = await boot();
  try {
    // JSON projection snapshots must stay lazy and never evaluate @html when the theme does not read it.
    let mdCalls = 0;
    w.eval(
      `(() => {
        const orig = ENGINE_PARTS.md;
        window.__wrapMd = () => {
          ENGINE_PARTS.md = (src) => { window.__mdCalls = (window.__mdCalls || 0) + 1; return orig(src); };
        };
        window.__restoreMd = () => { ENGINE_PARTS.md = orig; };
      })()`,
    );
    w.eval('window.__mdCalls = 0; window.__wrapMd();');
    const rawRow = w.eval('VM.chatStream().items.find((x) => x.mid === "reply-1")');
    expect(w.eval('JSON.stringify(VM.chatStream().items.find((x) => x.mid === "reply-1"))')).not.toContain('"html"');
    mdCalls = w.eval('window.__mdCalls');
    expect(mdCalls).toBe(0);
    expect(rawRow).toBeTruthy();
    w.eval('window.__restoreMd();');

    w.eval("pdlTyped('chat.node', 'cat').body = [{type: 'content', html: '@html'}]; renderForget();");
    data.messages[1] = { ...data.messages[1], content: '**Legacy theme body**', isStreaming: true };
    push();
    await w.__settled();
    const body = () => w.document.querySelector('[data-stream] > [data-mid="reply-1"] .msg-body');
    expect(body()?.querySelector('b')?.textContent).toBe('Legacy theme body');

    data.messages[1] = { ...data.messages[1], content: '**Legacy theme body** with a new tail' };
    push();
    await w.__settled();
    expect(body()?.textContent).toContain('with a new tail');

    // Legacy themes that clone message rows via Object.assign or object spread must keep @html across streaming chunks.
    for (const cloneExpr of ['Object.assign({}, item, { legacyCopied: true })', '{ ...item, legacyCopied: true }']) {
      w.eval(
        `(() => {
          const base = window.__baseChatStream || (window.__baseChatStream = VM.chatStream);
          VM.chatStream = () => {
            const s = base();
            return { ...s, items: s.items.map((item) => (${cloneExpr})) };
          };
          renderForget();
        })()`,
      );
      data.messages[1] = { ...data.messages[1], content: '**Copied legacy body**', isStreaming: true };
      push();
      await w.__settled();
      expect(body()?.querySelector('b')?.textContent).toBe('Copied legacy body');

      data.messages[1] = { ...data.messages[1], content: '**Copied legacy body** streamed tail' };
      push();
      await w.__settled();
      expect(body()?.textContent).toContain('streamed tail');
    }
  } finally {
    dom.window.close();
  }
});

it('opens the declared vote form for the slash command without sending, and ends through the real owner', async () => {
  const { dom, w, action, port } = await boot();
  try {
    action.mockClear();
    w.eval("CS.draft['chat-input']='/vote Owner question'");
    await w.eval("A.send({for:'chat-input'})");
    expect(w.document.getElementById('vote-question').value).toBe('Owner question');
    expect(action.mock.calls.some(([name]) => name === 'send')).toBe(false);
    expect(port.post).not.toHaveBeenCalled();
    w.eval("S.dialog=null;CS.draft['chat-input']='/vote end'");
    await w.eval("A.send({for:'chat-input'})");
    expect(action).toHaveBeenCalledWith('cafeVoteEnd', {}, undefined);
  } finally {
    dom.window.close();
  }
});

it('opens the declared native-review target from the real Git review control and preserves its catId', async () => {
  const bench = fixtureWorkbenchSource();
  const { dom, w, action, errors } = await boot(
    undefined,
    undefined,
    undefined,
    { workbenchState: { reviewOpen: true } },
    undefined,
    {},
    {
      workbench: {
        ...bench,
        git: { ...bench.git, load: '' },
        native: { load: '', reviews: [], nativeTargets: [{ catId: 'codex' }, { catId: 'opus' }] },
      },
    },
  );
  try {
    w.eval("ENGINE_PARTS.openTab('panel','git');render(true)");
    await w.__settled();
    const trigger = w.document.querySelector('[data-act="wcReviewStart"]');
    expect(trigger).not.toBeNull();
    trigger.click();
    const select = w.document.getElementById('native-review-cat');
    expect(Array.from(select.options, (option: HTMLOptionElement) => option.value)).toEqual(['codex', 'opus']);
    expect(action.mock.calls.filter(([name]) => name === 'wcReviewStart')).toEqual([]);
    select.value = 'opus';
    await w.eval('dialogSubmit()');
    expect(action).toHaveBeenCalledWith('wcReviewStart', { catId: 'opus' }, undefined);
    expect(w.document.querySelector('.dialog')).toBeNull();
    expect(errors).not.toHaveBeenCalled();
  } finally {
    await w.__settled();
    dom.window.close();
  }
});

it('opens the preference retirement declaration from the entity action and retains its reason on rejection', async () => {
  const { dom, w, action, errors } = await boot(undefined, undefined, undefined, {
    teamPreferences: [{ preferenceId: 'owner-pref', status: 'active' }],
  });
  try {
    w.eval("A.setStatus({entity:'pref',id:'owner-pref',v:'retired'})");
    expect(w.document.getElementById('dlg-reason')).not.toBeNull();
    expect(action.mock.calls.filter(([name]) => name === 'routingPreferenceRetire')).toEqual([]);
    w.document.getElementById('dlg-reason').value = 'Owner retirement reason';
    action.mockRejectedValueOnce(new Error('Owner revision changed'));
    await w.eval('dialogSubmit()');
    expect(w.document.querySelector('.dialog')?.textContent).toContain('Owner revision changed');
    expect(w.document.getElementById('dlg-reason').value).toBe('Owner retirement reason');
    await w.eval('dialogSubmit()');
    expect(action).toHaveBeenLastCalledWith('routingPreferenceRetire', {
      id: 'owner-pref',
      reason: 'Owner retirement reason',
    });
    expect(w.document.querySelector('.dialog')).toBeNull();
    expect(errors).not.toHaveBeenCalled();
  } finally {
    await w.__settled();
    dom.window.close();
  }
});

it('keeps AGY permission as a boolean through the declared select and the member save owner', async () => {
  const metadata = advancedMemberMetadata();
  const writes: Record<string, string>[] = [];
  const { dom, w, errors } = await boot(
    undefined,
    (data) => Object.assign(data.cats[0], { clientId: 'google', carrier: 'cli', agyProfile: { carrier: 'native' } }),
    undefined,
    {},
    (port) => {
      const previous = port.action;
      port.action = async (name, args, element) => {
        if (name === 'membersRead') return metadata;
        if (name === 'memberSave') {
          writes.push(args);
          return {
            ...fixtureData().cats[0],
            clientId: 'google',
            carrier: 'cli',
            agyProfile: { carrier: 'native' },
            configurationRevision: 'owner-revision',
          };
        }
        return previous(name, args, element);
      };
    },
  );
  try {
    w.eval("go('member-codex')");
    await w.__settled();
    for (const value of [true, false]) {
      const select = w.document.getElementById('f-agyPerm');
      expect(Array.from(select.options, (option: HTMLOptionElement) => option.value)).toEqual(['false', 'true']);
      select.value = String(value);
      select.dispatchEvent(new w.Event('change', { bubbles: true }));
      expect(w.eval('VM.member().form.d.agyPerm')).toBe(value);
    }
    await w.eval('FORMS.member()');
    expect(JSON.parse(writes[0].value).agyAutoApprove).toBe(false);
    expect(errors).not.toHaveBeenCalled();
  } finally {
    await w.__settled();
    dom.window.close();
  }
});

it('reads PR changes for the work session once its changes view is projected', async () => {
  const reviews = { ...contentRuntimeReviews(), worktreeId: 'worktree' };
  Object.assign(reviews.openedWork.artifact, { type: 'pr', ref: 'owner/repo#7', url: '' });
  const target = {
    kind: 'github-pr',
    v: 1,
    repoFullName: 'owner/repo',
    prNumber: 7,
    worktreeId: 'worktree',
    threadId: 'source-thread',
  };
  const result = {
    target,
    comparison: { baseSha: 'base', headSha: 'head' },
    pullRequest: {
      number: 7,
      state: 'OPEN',
      isDraft: true,
      headSha: 'head-sha-1234567890',
      additions: 1,
      deletions: 1,
    },
    changedFiles: [{ path: 'src/main.ts', status: 'modified' }],
    diff: 'diff --git a/src/main.ts b/src/main.ts\n--- a/src/main.ts\n+++ b/src/main.ts\n@@ -1 +1 @@\n-before\n+after\n',
    completeness: 'complete',
  };
  const { dom, w, port, buildModels, errors } = await boot(
    undefined,
    undefined,
    undefined,
    {},
    (port) => {
      const get = port.get;
      port.get = vi.fn(async (path, params) =>
        path === '/api/workspace/chat-pull-request-changes' ? result : get(path, params),
      );
    },
    {},
    { reviews },
  );
  try {
    expect(port.get).not.toHaveBeenCalledWith('/api/workspace/chat-pull-request-changes', expect.anything());
    await w.eval("A.workPrChanges({id:'work-one'})");
    await w.__settled();
    expect(port.get).toHaveBeenCalledWith('/api/workspace/chat-pull-request-changes', {
      target: JSON.stringify(['github-pr', 1, 'owner/repo', 7, 'worktree', 'source-thread']),
    });
    expect(w.eval('reviewsModels().work.pr')).toMatchObject({
      ref: 'owner/repo#7',
      stateLabel: 'OPEN · Draft',
      headShaShort: 'head-sha-1',
    });
    expect(w.eval('VM.git().prChanges')).toMatchObject({
      target,
      load: '',
      files: [
        {
          path: 'src/main.ts',
          add: 1,
          del: 1,
          diff: {
            hunks: [
              [
                '@@ -1 +1 @@',
                [
                  ['-', 'before'],
                  ['+', 'after'],
                ],
              ],
            ],
          },
        },
      ],
    });
    const reads = vi.mocked(port.get).mock.calls.length;
    w.eval('render(true);VM.git();VM.git()');
    await w.__settled();
    expect(vi.mocked(port.get).mock.calls.length).toBe(reads);
    expect(buildModels).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  } finally {
    dom.window.close();
  }
});

it('keeps a cover write operation after an unknown result and retries that exact version and intent', async () => {
  const reviews = contentRuntimeReviews();
  reviews.openedWork.artifact.type = 'video';
  const reference = { contentRef: 'work-one', ownerRevision: 3 };
  let cover = { reference, coverRevision: 0, state: 'frame' };
  const commands: unknown[] = [];
  const { dom, w } = await boot(
    undefined,
    undefined,
    undefined,
    {},
    (port) => {
      const get = port.get;
      port.get = vi.fn(async (path, params) =>
        path === '/api/works/cover'
          ? structuredClone(cover)
          : path === '/api/works/cover/candidates'
            ? { candidates: [] }
            : get(path, params),
      );
      const post = port.post;
      port.post = vi.fn(async (path, params, body) => {
        if (path !== '/api/works/cover') return post(path, params, body);
        commands.push(structuredClone(body));
        if (commands.length === 1) throw Object.assign(new Error('reply lost'), { status: 503 });
        cover = { ...cover, coverRevision: 1 };
        return { status: 'saved', cover };
      });
    },
    {},
    { reviews },
  );
  try {
    w.eval("A.workCoverOpen({id:'work-one'})");
    await w.__settled();
    expect(w.document.querySelector('[data-act="workCoverUpload"]')).not.toBeNull();
    expect(await w.eval("A.workCoverSave({mode:'frame'})")).toBe(false);
    expect(w.eval('VM.workCover().operation.operationId')).toBeTypeOf('string');
    expect(await w.eval('A.workCoverSave({})')).toBe(true);
    expect(commands[1]).toEqual(commands[0]);
    expect(commands[1]).toMatchObject({ command: { reference, expectedCoverRevision: 0, choice: { mode: 'frame' } } });
    expect(w.eval('VM.workCover().operation')).toBeNull();
  } finally {
    await w.__settled();
    dom.window.close();
  }
});

it('holds matter pages by source and keeps the request id for an unsure edit retry', async () => {
  let matter = {
    matterId: 'matter',
    title: 'Owner matter',
    description: 'Owner description',
    status: 'active',
    revision: 4,
    updatedAt: 1,
  };
  const writes: Record<string, unknown>[] = [];
  const { dom, w, port, buildModels, errors } = await boot(
    undefined,
    undefined,
    undefined,
    {},
    (port) => {
      const get = port.get;
      port.get = vi.fn(async (path, params) =>
        path === '/api/memory/matters'
          ? { items: [matter], nextCursor: null }
          : path === '/api/memory/matters/matter'
            ? { matter, entries: [], nextCursor: null, summaryStatus: 'current' }
            : get(path, params),
      );
      const post = port.post;
      port.post = vi.fn(async (path, params, body) => {
        if (path !== '/api/memory/matters/write') return post(path, params, body);
        const command = body as Record<string, unknown>;
        writes.push(structuredClone(command));
        if (writes.length === 1) throw Object.assign(new Error('unknown receipt'), { status: 503 });
        matter = { ...matter, title: String(command.title), revision: 5 };
        return { outcome: 'edited', matter };
      });
    },
    {},
    { memory: ownerData().memory },
  );
  try {
    expect(port.get).not.toHaveBeenCalledWith('/api/memory/matters', expect.anything());
    w.eval("go('memory');A.matterOpen({id:''})");
    await w.__settled();
    expect(errors).not.toHaveBeenCalled();
    expect(w.eval('VM.cafeMemory().view')).toBe('matters');
    expect(w.document.body.textContent).toContain('Owner matter');
    w.eval("A.matterOpen({id:'matter'})");
    await w.__settled();
    w.eval('A.matterEdit()');
    w.document.getElementById('matter-title').value = 'Changed title';
    await w.eval('dialogSubmit(S.dialog)');
    await w.__settled();
    expect(w.eval('VM.memoryMatters().retryable')).toBe(true);
    expect(await w.eval('A.matterRetry()')).toBe(true);
    await w.__settled();
    expect(writes[1]).toEqual(writes[0]);
    expect(writes[1]).toMatchObject({
      operation: 'edit',
      matterId: 'matter',
      expectedRevision: 4,
      title: 'Changed title',
    });
    expect(w.eval('VM.memoryMatters().matter.title')).toBe('Changed title');
    expect(buildModels).not.toHaveBeenCalled();
  } finally {
    dom.window.close();
  }
});

it('reads watcher sources only in the projection and writes configuration and nudge decisions with their owner revisions', async () => {
  let settings = {
    config: {
      enabled: true,
      scope: 'selected',
      memberCatId: 'codex',
      revision: 3,
      doNotDisturbLabelIds: [] as string[],
    },
    members: [],
    availableLabels: [{ id: 'quiet', name: 'Owner label' }],
    panelDefaults: { enabled: false, members: [{ catId: 'codex' }], maxConcurrentRuns: 6 },
    panelAccounts: [],
  };
  let suggestion = {
    id: 'suggestion',
    threadId: 'pdl-test',
    messageId: 'reply-1',
    catId: 'codex',
    byline: 'watcher',
    kind: 'scheduled-task',
    kindLabel: 'Owner kind',
    label: 'Owner action',
    state: 'open',
    undo: null,
    receiptOnly: false,
    revision: 5,
    createdAt: 1,
    updatedAt: 1,
    expiresAt: 10,
  };
  const { dom, w, port, errors } = await boot(
    undefined,
    (data) => {
      data.messages[1].extra = {
        watcher: {
          kind: 'nudge',
          sourceInvocationId: 'source',
          sourceMessageId: 'user-1',
          watcherInvocationId: 'watcher',
        },
      };
    },
    undefined,
    { systemGeneral: { load: '', send: 'next' } },
    (port) => {
      const get = port.get;
      port.get = vi.fn(async (path, params) =>
        path === '/api/watcher/config'
          ? structuredClone(settings)
          : path === '/api/threads/pdl-test/suggestions'
            ? { threadId: 'pdl-test', suggestions: [suggestion] }
            : path === '/api/rules'
              ? {
                  sharedRules: [],
                  providerGuides: [],
                  l0Prompts: { template: { path: 'rules.md', exists: true, consumption: {}, content: '' } },
                }
              : path === '/api/prompt-injection/manifest'
                ? { segments: [] }
                : get(path, params),
      );
      const post = port.post;
      port.post = vi.fn(async (path, params, body) => {
        if (path === '/api/watcher/config') {
          settings = {
            ...settings,
            config: { ...settings.config, ...(body as { doNotDisturbLabelIds: string[] }), revision: 4 },
          };
          return structuredClone(settings);
        }
        if (path === '/api/suggestions/suggestion/apply') {
          suggestion = { ...suggestion, state: 'applied', revision: 6 };
          return { suggestion };
        }
        return post(path, params, body);
      });
    },
  );
  try {
    expect(port.get).not.toHaveBeenCalledWith('/api/watcher/config', undefined);
    expect(w.eval('VM.chatStream().items.find(x=>x.mid==="reply-1").suggestions')).toEqual([suggestion]);
    expect(await w.eval("A.watcherNudge({threadId:'pdl-test',id:'suggestion',decision:'apply'})")).toBe(true);
    expect(port.post).toHaveBeenCalledWith('/api/suggestions/suggestion/apply', {}, { expectedRevision: 5 });
    expect(w.eval('VM.chatStream().items.find(x=>x.mid==="reply-1").suggestions[0].state')).toBe('applied');
    w.eval("go('rules')");
    await w.__settled();
    await w.eval("A.watcherQuietLabel({id:'quiet'})");
    await w.__settled();
    expect(port.post).toHaveBeenCalledWith(
      '/api/watcher/config',
      { method: 'PUT' },
      { expectedRevision: 3, doNotDisturbLabelIds: ['quiet'] },
    );
    expect(w.eval('VM.watcherSettings().availableLabels[0].muted')).toBe(true);
    const count = vi.mocked(port.get).mock.calls.length;
    w.eval('VM.watcherSettings();VM.watcherSettings();render(true)');
    await w.__settled();
    expect(vi.mocked(port.get).mock.calls.length).toBe(count);
    expect(errors).not.toHaveBeenCalled();
  } finally {
    dom.window.close();
  }
});

describe('console sidebar group preference', () => {
  it.each([
    'recent',
    'pinned',
    'project',
    'favorites',
    'system',
  ])('keeps %s after a fresh runtime boot, including theme reloads', async (group) => {
    const first = await boot();
    let saved: unknown;
    try {
      first.w.eval('A.set({path:"cs.group",v:' + JSON.stringify(group) + '})');
      saved = JSON.parse(first.w.localStorage.getItem('clowder-proto3:sidebar-group-mode')!);
      expect(saved).toBe(group);
      expect(first.w.eval('VM.cafeNavShell().group')).toBe(group);
    } finally {
      first.dom.window.close();
    }
    // Importing the active theme reloads the page: a new runtime must restore the stored preference.
    const next = await boot(undefined, undefined, undefined, {}, undefined, { 'sidebar-group-mode': saved });
    try {
      expect(next.ui.group).toBe(group);
      expect(next.w.eval('VM.cafeNavShell().group')).toBe(group);
      expect(next.errors).not.toHaveBeenCalled();
    } finally {
      next.dom.window.close();
    }
  });

  it.each([
    ['project', 'zh', '项目'],
    ['pinned', 'zh', '置顶'],
    ['project', 'en', 'Project'],
    ['pinned', 'en', 'Pinned'],
  ])('restores %s in %s with a matching label and list with an imported overlay', async (group, language, label) => {
    const { dom, w, ui, errors } = await boot(
      undefined,
      (data) => {
        data.threads = ['pdl-test', 'other-1', 'other-2'].map((id, index) => ({
          ...data.threads[0],
          id,
          pinned: index === 0,
        }));
      },
      undefined,
      {},
      (port) => {
        const get = port.get;
        port.get = async (path, params) => {
          if (path === '/api/config/console-themes') return { themes: { active: 'pkg:test-overlay', customs: [] } };
          if (path === '/api/accounts') return { providers: [] };
          if (path.startsWith('/api/accounts/')) return { selection: { members: [] } };
          return get(path, params);
        };
      },
      { 'sidebar-group-mode': group },
    );
    try {
      w.eval('A.set({path:"s.lang",v:' + JSON.stringify(language) + '})');
      await w.__settled();
      expect(ui.group).toBe(group);
      expect(w.eval('VM.cafeNavShell().byProject')).toBe(group === 'project');
      expect(w.eval('PACK_LOADED')).toBe('test-overlay');
      const filter = (Array.from(w.document.querySelectorAll('[data-menu]')) as HTMLElement[]).find((el) =>
        w
          .eval(
            'menuItems(' +
              JSON.stringify((el as HTMLElement).dataset.menu) +
              ',' +
              JSON.stringify((el as HTMLElement).dataset) +
              ')',
          )
          .some((item: { data?: { path?: string } }) => item.data?.path === 'cs.group'),
      );
      expect(filter?.textContent).toContain(label);
      expect(
        Array.from(w.document.querySelectorAll('[data-view="nav.threads"] [data-tid]'), (el: Element) =>
          el.getAttribute('data-tid'),
        ),
      ).toEqual(group === 'pinned' ? ['pdl-test'] : ['pdl-test', 'other-1', 'other-2']);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });

  it.each([
    undefined,
    null,
    'unknown',
    1,
    { group: 'favorites' },
  ])('preserves the host initial group for missing or invalid preference %j', async (saved) => {
    const { dom, ui, errors } = await boot(
      undefined,
      (_data, state) => {
        state.group = 'project';
      },
      undefined,
      {},
      undefined,
      saved === undefined ? {} : { 'sidebar-group-mode': saved },
    );
    try {
      expect(ui.group).toBe('project');
      expect(errors).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });

  it('keeps group selection usable when local storage writes fail', async () => {
    const { dom, w, ui } = await boot();
    try {
      vi.spyOn(w.Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('storage blocked');
      });
      expect(() => w.eval('A.set({path:"cs.group",v:"favorites"})')).not.toThrow();
      expect(ui.group).toBe('favorites');
      expect(w.eval('VM.cafeNavShell().group')).toBe('favorites');
    } finally {
      dom.window.close();
    }
  });
});

// Thread drops: the engine passes the section (to) or the row (target, after); the app turns them into group commands.
describe('console sidebar thread drops', () => {
  async function groupFixture(mode: 'manual' | 'recent' | 'running-first' = 'recent', group = 'recent') {
    const owner: SidebarOwner = {
      preferences: {
        groups: [{ id: 'g', name: 'Group', threadIds: ['a', 'b', 'c'] }],
        open: { 'group:g': false },
        memberSort: mode === 'recent' ? {} : { 'group:g': mode },
      },
      labels: [],
    };
    const runtime = await boot(
      undefined,
      (data) => {
        data.threads = ['a', 'b', 'c', 'incoming', 'tail'].map((id, index) => ({
          ...data.threads[0],
          id,
          title: id,
          lastActiveAt: 100 - index * 10,
          pinned: false,
          favorited: true,
          projectPath: index < 3 ? '/A' : '/B',
        }));
      },
      undefined,
      { sidebarOwner: owner },
    );
    const { w, port, data, action } = runtime;
    function publish() {
      port.sidebarData = fixtureSidebar(data, { owner });
      w.clowderChat.pushSidebar(port.sidebarData);
    }
    action.mockImplementation(async (name, args) => {
      if (name !== 'sidebarGroupWrite') return;
      const command = JSON.parse(args.value);
      const groups = owner.preferences.groups;
      if (command.action === 'create') {
        for (const saved of groups) saved.threadIds = saved.threadIds.filter((id) => !command.threadIds.includes(id));
        groups.push({ id: 'created', threadIds: command.threadIds });
      } else {
        for (const saved of groups) saved.threadIds = saved.threadIds.filter((id) => id !== command.threadId);
        if (command.action === 'move') {
          const target = groups.find((g) => g.id === command.groupId)!;
          const at = command.beforeThreadId
            ? target.threadIds.indexOf(command.beforeThreadId)
            : target.threadIds.length;
          target.threadIds.splice(at, 0, command.threadId);
        }
      }
      owner.preferences.groups = groups.filter((g) => g.threadIds.length >= 2);
      publish();
    });
    action.mockClear();
    w.eval('CS.group=' + JSON.stringify(group));
    return { ...runtime, owner, publish };
  }
  function layout(w: Window) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the production scripts run in jsdom
    return (w as any).eval('VM.navThreads().sections.map(s=>({key:s.key,ids:s.rows.map(r=>r.id)}))');
  }

  function sent(action: { mock: { calls: unknown[][] } }) {
    return action.mock.calls.map((c) => JSON.parse((c[1] as { value: string }).value));
  }

  it.each([
    'recent',
    'running-first',
    'manual',
  ] as const)('reorders inside a group only when it is %s', async (mode) => {
    const { w, dom, action, owner } = await groupFixture(mode);
    try {
      await w.eval("A.cafeThreadMove({id:'a',target:'b',after:'true'})");
      if (mode === 'manual') {
        expect(sent(action).at(-1)).toMatchObject({ action: 'move', groupId: 'g', threadId: 'a', beforeThreadId: 'c' });
        expect(owner.preferences.groups[0].threadIds).toEqual(['b', 'a', 'c']);
      } else expect(action).not.toHaveBeenCalled();
    } finally {
      dom.window.close();
    }
  });

  it('a drop on an ungrouped row makes a group with it; a drop on a section moves into or out of the group', async () => {
    const { w, dom, action, owner } = await groupFixture();
    try {
      await w.eval("A.cafeThreadMove({id:'tail',target:'incoming'})");
      expect(sent(action).at(-1)).toEqual({ action: 'create', threadIds: ['incoming', 'tail'] });
      await w.eval("A.cafeThreadMove({id:'tail',to:'g'})");
      expect(sent(action).at(-1)).toMatchObject({ action: 'move', groupId: 'g', threadId: 'tail' });
      await w.eval("A.cafeThreadMove({id:'a',to:''})");
      expect(sent(action).at(-1)).toMatchObject({ action: 'remove', groupId: 'g', threadId: 'a' });
      expect(owner.preferences.groups.find((g) => g.id === 'g')!.threadIds).toEqual(['b', 'c', 'tail']);
    } finally {
      dom.window.close();
    }
  });

  it('orders group members by sort: recent (pin, then activity), running first, or as saved', async () => {
    for (const mode of ['recent', 'manual'] as const) {
      const { w, dom, owner, publish } = await groupFixture(mode);
      try {
        owner.preferences.groups[0].threadIds = ['c', 'a', 'b'];
        owner.preferences.open = { 'group:g': true };
        publish();
        expect(layout(w)[0]).toEqual({ key: 'grp:g', ids: mode === 'manual' ? ['c', 'a', 'b'] : ['a', 'b', 'c'] });
      } finally {
        dom.window.close();
      }
    }
  });
});

describe('member detect entry', () => {
  it('keeps the built-in members.detect entry visible in the simplified theme', async () => {
    const { dom, w } = await boot(undefined, undefined, undefined, {}, (port) => {
      const get = port.get;
      port.get = async (path, params) => {
        if (path === '/api/config/console-themes') return { themes: { active: 'pkg:v2', customs: [] } };
        if (path === '/api/accounts') return { providers: [] };
        if (path.startsWith('/api/accounts/') && path.endsWith('/members')) return { selection: { members: [] } };
        return get(path, params);
      };
      const action = port.action;
      port.action = (name, args, element) => {
        if (name === 'membersRead') return advancedMemberMetadata();
        if (name === 'nativeDetect') return [];
        return action(name, args, element);
      };
    });
    try {
      w.eval('go("members")');
      await w.__settled();
      expect(w.eval('PACK_LOADED')).toBeNull();
      expect(w.document.querySelector('[data-entry="members.detect"]')).not.toBeNull();
      expect(w.document.body.textContent).toContain('初次见面，组建你的猫猫小队');
    } finally {
      dom.window.close();
    }
  });

  async function detectBoot(
    nativeDetect: (args: { journeyId: string; refresh: string }) => unknown,
    theme = 'sys:1',
    emptyRoster = false,
  ) {
    return boot(
      undefined,
      emptyRoster
        ? (data) => {
            data.cats = [];
          }
        : undefined,
      undefined,
      {},
      (port) => {
        const get = port.get;
        port.get = async (path, params) => {
          if (path === '/api/config/console-themes') return { themes: { active: theme, customs: [] } };
          if (path === '/api/accounts') return { providers: [] };
          if (path.startsWith('/api/accounts/') && path.endsWith('/members')) return { selection: { members: [] } };
          return get(path, params);
        };
        const action = port.action;
        port.action = (name, args, element) => {
          if (name === 'membersRead') return advancedMemberMetadata();
          if (name === 'nativeDetect') return nativeDetect(args as { journeyId: string; refresh: string });
          if (name === 'qsRuntimeModels') {
            const { slot, runtime } = JSON.parse(args.value);
            return { slot: { ...slot, runtime }, capabilities: { modelOptions: [], effortOptions: null } };
          }
          return action(name, args, element);
        };
      },
    );
  }

  it.each(['sys:1', 'pkg:v2'])('keeps legacy DSH when the Kimi adapter is disabled in %s', async (theme) => {
    const kimi = 'plugin:official.agent-kimi/kimi';
    const second = 'plugin:test.second/second';
    const splitCandidate = (ref: string, label: string) => ({
      id: ref,
      label,
      clientId: 'acp',
      installed: true,
      models: [],
      acp: { agentProvider: ref, command: 'plugin-agent', startupArgs: [] },
    });
    const desktop = {
      id: 'dsh-desktop',
      label: 'DSH Desktop',
      clientId: 'acp',
      installed: true,
      models: [],
      dshDesktop: true,
      discoveryStatus: 'configured',
      acp: { command: 'C:/DSH/resources/runtime/cli/bin/dsh.cmd', startupArgs: ['--profile', 'acp'] },
    };
    let enabled = true;
    const payloads: unknown[] = [];
    const fetchMock = vi.mocked(apiFetch);
    const previous = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (path, init) => {
      if (path === '/api/agent-access/v1/detect') {
        payloads.push(JSON.parse(String(init?.body)));
        return Response.json({
          readiness: { state: 'ready' },
          candidates: [
            desktop,
            ...(enabled ? [{ ...splitCandidate(kimi, 'Kimi Code'), requiresSetup: true, setupTarget: 'plugin' }] : []),
            { ...splitCandidate(second, 'Other split client'), requiresSetup: false },
          ],
        });
      }
      if (path === '/api/cats') return Response.json({ cats: [] });
      if (path === '/api/accounts') return Response.json({ providers: [] });
      if (path === '/api/cat-templates') return Response.json({ templates: [] });
      throw new Error(String(path));
    });
    const { dom, w } = await detectBoot(
      ({ journeyId, refresh }) => detectNativeMembers(journeyId, refresh === 'true'),
      theme,
    );
    try {
      w.eval('go("members")');
      await w.__settled();
      expect(w.eval('PACK_LOADED')).toBeNull();
      const entry = w.document.querySelector('[data-entry="members.detect"]') as HTMLElement;
      expect(entry).not.toBeNull();
      entry.click();
      await w.__settled();
      expect(payloads).toEqual([{ refresh: false }]);
      expect(w.document.body.textContent).toContain('Kimi Code');
      expect(w.document.body.textContent).toContain('Other split client');
      expect(w.document.body.textContent).toContain('DSH Desktop');
      expect(w.eval('S.nativeSetup.detectedRuntimes.map(r=>r.acp?.agentProvider ?? null)')).toEqual([
        null,
        kimi,
        second,
      ]);
      expect(w.eval('S.nativeSetup.detectedRuntimes.map(r=>r.selectable)')).toEqual([true, false, true]);
      expect(w.document.querySelectorAll('[data-act="nativeReadinessAction"]').length).toBe(1);

      enabled = false;
      const refresh = w.document.querySelector('[data-act="nativeDetect"]') as HTMLElement;
      expect(refresh).not.toBeNull();
      refresh.click();
      await w.__settled();
      expect(payloads).toEqual([{ refresh: false }, { refresh: true }]);
      expect(w.document.body.textContent).not.toContain('Kimi Code');
      expect(w.document.body.textContent).toContain('Other split client');
      expect(w.document.body.textContent).toContain('DSH Desktop');
      expect(w.eval('S.nativeSetup.detectedRuntimes[0].acp.command')).toBe(desktop.acp.command);
      expect(w.eval('S.nativeSetup.detectedRuntimes.map(r=>r.selectable)')).toEqual([true, true]);
      expect(w.document.querySelectorAll('[data-act="nativeReadinessAction"]').length).toBe(0);
    } finally {
      if (previous) fetchMock.mockImplementation(previous);
      else fetchMock.mockReset();
      dom.window.close();
    }
  });

  it('finishes from the member page without writing the first-run receipt', async () => {
    const { dom, w, action } = await detectBoot(() => ({ roleSlots: [], detectedRuntimes: [] }));
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      const done = w.document.querySelector('[data-act="nativeSetupSkip"]');
      expect(done).not.toBeNull();
      done!.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
      await w.__settled();
      expect(action.mock.calls.some(([name]) => name === 'guideEntryComplete')).toBe(false);
      expect(action.mock.calls.some(([name]) => name === 'guideEntryDismiss')).toBe(false);
      expect(w.eval('S.popOn.nativeSetup')).toBe(false);
    } finally {
      dom.window.close();
    }
  });

  it('finishes from the member page on the default theme without writing the receipt', async () => {
    const { dom, w, action } = await detectBoot(() => ({ roleSlots: [], detectedRuntimes: [] }), 'sys:1');
    try {
      w.eval('go("members")');
      await w.__settled();
      expect(w.eval('PACK_LOADED')).toBeNull();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      const done = w.document.querySelector('[data-act="nativeSetupSkip"]');
      expect(done).not.toBeNull();
      done!.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
      await w.__settled();
      expect(action.mock.calls.some(([name]) => name === 'guideEntryComplete')).toBe(false);
      expect(action.mock.calls.some(([name]) => name === 'guideEntryDismiss')).toBe(false);
    } finally {
      dom.window.close();
    }
  });

  it('writes the dismissed receipt only when the first-run popup closes', async () => {
    const { dom, w, action } = await detectBoot(() => ({ roleSlots: [], detectedRuntimes: [] }));
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval(
        'S.nativeSetupFrom="guide";S.popOn.nativeSetup=true;S.nativeSetup={journeyId:"guide-journey",rows:[],detectedRuntimes:[],busy:false,submitError:"",failedPartner:null};render(true)',
      );
      await w.__settled();
      w.eval('popClose("nativeSetup")');
      await w.__settled();
      expect(action.mock.calls.some(([name]) => name === 'guideEntryDismiss')).toBe(true);
      expect(action.mock.calls.some(([name]) => name === 'guideEntryComplete')).toBe(false);
    } finally {
      dom.window.close();
    }
  });

  it('renders the agent-access readiness state and its install action', async () => {
    const { dom, w } = await detectBoot(() => ({
      readiness: { state: 'missing', action: 'install' },
      roleSlots: [],
      detectedRuntimes: [],
    }));
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      expect(w.document.body.textContent).toContain('还没有安装接入插件');
      const install = w.document.querySelector('[data-act="nativeReadinessAction"]');
      expect(install).not.toBeNull();
      install!.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
      await w.__settled();
      expect(w.eval('S.route')).toBe('ext');
    } finally {
      dom.window.close();
    }
  });

  it('uses the host readiness action for a failed plugin state', async () => {
    const { dom, w } = await detectBoot(() => ({
      readiness: { state: 'failed', action: 'repair' },
      roleSlots: [],
      detectedRuntimes: [],
    }));
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      const action = w.document.querySelector('[data-act="nativeReadinessAction"]');
      expect(action?.textContent).toContain('修复');
      expect(w.document.body.textContent).not.toContain('重试');
    } finally {
      dom.window.close();
    }
  });

  it('does not render a readiness warning when the plugin is ready', async () => {
    const { dom, w } = await detectBoot(() => ({ readiness: { state: 'ready' }, roleSlots: [], detectedRuntimes: [] }));
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      expect(w.document.body.textContent).not.toContain('还没有安装接入插件');
      expect(w.document.querySelector('[data-act="nativeCreate"]').disabled).toBe(true);
      expect(w.document.body.textContent).toContain('当前没有可用客户端');
    } finally {
      dom.window.close();
    }
  });

  it('shows partial candidate failures without hiding the ready state', async () => {
    const { dom, w } = await detectBoot(() => ({
      readiness: { state: 'ready' },
      roleSlots: [],
      detectedRuntimes: [],
      partialFailures: [{ id: 'broken' }],
    }));
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      expect(w.document.body.textContent).toContain('部分候选探测失败（1）');
      expect(w.document.body.textContent).not.toContain('还没有安装接入插件');
    } finally {
      dom.window.close();
    }
  });

  it('keeps the detect entry on the default theme for an empty and an existing roster', async () => {
    for (const empty of [true, false]) {
      const { dom, w } = await detectBoot(() => ({ roleSlots: [], detectedRuntimes: [] }), 'sys:1', empty);
      try {
        w.eval('go("members")');
        await w.__settled();
        expect(w.eval('PACK_LOADED')).toBeNull();
        expect(w.document.querySelector('[data-entry="members.detect"]')).not.toBeNull();
        expect(w.document.body.textContent).toContain('初次见面，组建你的猫猫小队');
      } finally {
        dom.window.close();
      }
    }
  });

  it('keeps the detect entry on the simplified theme for an empty roster too', async () => {
    const { dom, w } = await boot(
      undefined,
      (data) => {
        data.cats = [];
      },
      undefined,
      {},
      (port) => {
        const get = port.get;
        port.get = async (path, params) => {
          if (path === '/api/config/console-themes') return { themes: { active: 'pkg:v2', customs: [] } };
          if (path === '/api/accounts') return { providers: [] };
          if (path.startsWith('/api/accounts/') && path.endsWith('/members')) return { selection: { members: [] } };
          return get(path, params);
        };
        const action = port.action;
        port.action = (name, args, element) =>
          name === 'membersRead'
            ? advancedMemberMetadata()
            : name === 'nativeDetect'
              ? []
              : action(name, args, element);
      },
    );
    try {
      w.eval('go("members")');
      await w.__settled();
      expect(w.eval('PACK_LOADED')).toBeNull();
      expect(w.document.querySelector('[data-entry="members.detect"]')).not.toBeNull();
    } finally {
      dom.window.close();
    }
  });

  it('renders the readiness action in the simplified theme too', async () => {
    const { dom, w } = await detectBoot(
      () => ({
        readiness: { state: 'missing', action: 'install' },
        roleSlots: [],
        detectedRuntimes: [],
        partialFailures: [],
      }),
      'pkg:v2',
    );
    try {
      w.eval('go("members")');
      await w.__settled();
      expect(w.eval('PACK_LOADED')).toBeNull();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      expect(w.document.body.textContent).toContain('还没有安装接入插件');
      expect(w.document.querySelector('[data-act="nativeReadinessAction"]')).not.toBeNull();
    } finally {
      dom.window.close();
    }
  });

  it('shows sign-in-required and failed candidates instead of a single unavailable state', async () => {
    const { dom, w } = await detectBoot(() => ({
      readiness: { state: 'ready' },
      roleSlots: [],
      detectedRuntimes: [
        {
          id: 'codex',
          label: 'Codex',
          installed: true,
          selectable: false,
          readiness: { status: 'login_required', loginCommand: 'codex login' },
        },
        { id: 'broken', label: 'Broken', installed: true, selectable: false, readiness: { status: 'error' } },
      ],
      partialFailures: [{ id: 'broken' }],
    }));
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      expect(w.document.body.textContent).toContain('需登录');
      expect(w.document.body.textContent).toContain('探测失败');
      w.eval('copyText = function (text) { window.copiedLoginCommand = text; }');
      const login = w.document.querySelector(
        '[data-act="nativeCopyLogin"][data-id="codex"]',
      ) as HTMLButtonElement | null;
      expect(login).not.toBeNull();
      login?.click();
      expect(w.eval('window.copiedLoginCommand')).toBe('codex login');
    } finally {
      dom.window.close();
    }
  });
});

describe('declared plugin ACP runtime picker', () => {
  const pluginRuntime = (ref: string, installed = true) => ({
    id: ref,
    label: ref.includes('old') ? 'Old Agent' : 'Acme Agent',
    clientId: 'acp',
    installed,
    models: [],
    acp: { agentProvider: ref, command: 'plugin-agent', startupArgs: [] },
  });
  const withForm = (runtime: ReturnType<typeof pluginRuntime>) => ({
    ...runtime,
    form: runtimeDefaults(runtime as never),
  });

  it('does not show the picker when no declared ACP runtime exists', async () => {
    const meta = advancedMemberMetadata();
    const { dom, w } = await boot(undefined, undefined, undefined, {}, (port) => {
      const previous = port.action;
      port.action = (name, args, element) => (name === 'membersRead' ? meta : previous(name, args, element));
    });
    try {
      w.eval('go("memberNew")');
      await w.__settled();
      expect(w.document.getElementById('f-runtime')).toBeNull();
    } finally {
      dom.window.close();
    }
  });

  it('shows the managed AGY account only for the selected official adapter and enables a ready login', async () => {
    const ref = 'plugin:official.agent-agy/agy';
    const other = 'plugin:acme/agent';
    const defaults = advancedMemberMetadata();
    const meta = {
      ...defaults,
      runtimes: [
        { ...withForm(pluginRuntime(ref)), clientId: 'google', memberCarriers: ['cli', 'acp'], isFirstParty: true },
        withForm(pluginRuntime(other)),
      ],
      accounts: [
        {
          id: 'agy-ready',
          displayName: 'Fixture AGY',
          authType: 'oauth',
          agy: { storage: 'cli_file' },
          agyLoginStatus: 'ready',
        },
        {
          id: 'agy-unlogged',
          displayName: 'Fixture offline',
          authType: 'oauth',
          agy: { storage: 'cli_file' },
          agyLoginStatus: 'not_logged_in',
        },
        { id: 'ordinary', displayName: 'Fixture generic', authType: 'oauth' },
      ],
      clients: defaults.clients.map((client) =>
        client.id === 'acp'
          ? { ...client, accounts: ['ordinary'], accountsByAgentProvider: { [ref]: ['agy-ready', 'agy-unlogged'] } }
          : client,
      ),
    };
    const { dom, w } = await boot(
      undefined,
      (data) =>
        Object.assign(data.cats[0], {
          clientId: 'acp',
          carrier: 'acp',
          agentProvider: ref,
          acp: { command: 'plugin-agent', startupArgs: [] },
        }),
      undefined,
      {},
      (port) => {
        const previous = port.action;
        port.action = (name, args, element) => (name === 'membersRead' ? meta : previous(name, args, element));
      },
    );
    try {
      w.eval('go("member-codex")');
      await w.__settled();
      const select = async (id: string, value: string) => {
        const field = w.document.getElementById(id) as HTMLSelectElement | null;
        if (!field) throw new Error('Missing field ' + id);
        field.value = value;
        field.dispatchEvent(new w.Event('change', { bubbles: true }));
        await w.__settled();
      };
      const option = (id: string) =>
        w.document.querySelector(`#f-acc option[value="${id}"]`) as HTMLOptionElement | null;
      expect(option('agy-ready')?.disabled).toBe(false);
      expect(option('agy-unlogged')?.disabled).toBe(true);
      expect(option('ordinary')).toBeNull();
      await select('f-acc', 'agy-ready');
      expect(w.eval('VM.member().form.d.acc')).toBe('agy-ready');
      expect(w.eval('VM.member().form.configurationSource')).toBe('managed_account');
      await select('f-runtime', other);
      expect(option('agy-ready')).toBeNull();
      expect(option('ordinary')?.disabled).toBe(false);
    } finally {
      dom.window.close();
    }
  });

  it('does not offer an unavailable declared ACP runtime for a new member', async () => {
    const meta = advancedMemberMetadata();
    Object.assign(meta.blank, { clientId: 'acp', carrier: 'acp' });
    meta.runtimes = [withForm(pluginRuntime('plugin:new/agent')), withForm(pluginRuntime('plugin:off/agent', false))];
    const { dom, w } = await boot(undefined, undefined, undefined, {}, (port) => {
      const previous = port.action;
      port.action = (name, args, element) => (name === 'membersRead' ? meta : previous(name, args, element));
    });
    try {
      w.eval('go("memberNew")');
      await w.__settled();
      const picker = w.document.getElementById('f-runtime') as HTMLSelectElement | null;
      expect(picker).not.toBeNull();
      expect(Array.from(picker!.options).map((option) => option.value)).toEqual(['', 'plugin:new/agent']);
    } finally {
      dom.window.close();
    }
  });

  it('keeps the current unavailable binding visible so it can be switched out', async () => {
    const meta = advancedMemberMetadata();
    meta.runtimes = [withForm(pluginRuntime('plugin:old/agent', false)), withForm(pluginRuntime('plugin:new/agent'))];
    const { dom, w } = await boot(
      undefined,
      (data) =>
        Object.assign(data.cats[0], {
          clientId: 'acp',
          carrier: 'acp',
          agentProvider: 'plugin:old/agent',
          acp: { agentProvider: 'plugin:old/agent', command: 'plugin-agent', startupArgs: [] },
          configurationRevision: 'rev-old',
        }),
      undefined,
      {},
      (port) => {
        const previous = port.action;
        port.action = (name, args, element) => (name === 'membersRead' ? meta : previous(name, args, element));
      },
    );
    try {
      w.eval('go("member-codex")');
      await w.__settled();
      const picker = w.document.getElementById('f-runtime') as HTMLSelectElement | null;
      expect(picker).not.toBeNull();
      expect(picker!.value).toBe('plugin:old/agent');
      expect(Array.from(picker!.options).map((option) => option.value)).toEqual([
        '',
        'plugin:old/agent',
        'plugin:new/agent',
      ]);
    } finally {
      dom.window.close();
    }
  });

  it('reads the old declared ACP binding and rebinds it through the same picker', async () => {
    const meta = advancedMemberMetadata();
    meta.runtimes = [withForm(pluginRuntime('plugin:old/agent')), withForm(pluginRuntime('plugin:new/agent'))];
    const saves: Record<string, string>[] = [];
    const { dom, w } = await boot(
      undefined,
      (data) =>
        Object.assign(data.cats[0], {
          clientId: 'acp',
          carrier: 'acp',
          agentProvider: 'plugin:old/agent',
          acp: { agentProvider: 'plugin:old/agent', command: 'plugin-agent', startupArgs: [] },
          configurationRevision: 'rev-old',
        }),
      undefined,
      {},
      (port) => {
        const previous = port.action;
        port.action = (name, args, element) => {
          if (name === 'membersRead') return meta;
          if (name === 'memberSave') {
            saves.push(args);
            return { ...fixtureData().cats[0], configurationRevision: 'rev-new' };
          }
          return previous(name, args, element);
        };
      },
    );
    try {
      w.eval('go("member-codex")');
      await w.__settled();
      const picker = w.document.getElementById('f-runtime') as HTMLSelectElement | null;
      expect(picker).not.toBeNull();
      expect(picker!.value).toBe('plugin:old/agent');
      picker!.value = 'plugin:new/agent';
      picker!.dispatchEvent(new w.Event('change', { bubbles: true }));
      await w.__settled();
      expect(w.eval('VM.member().form.fromPlugin')).toBe('plugin:new/agent');
      const save = w.document.querySelector('#savebar button[type="submit"]') as HTMLButtonElement | null;
      expect(save).not.toBeNull();
      save!.click();
      await w.__settled();
      const payload = JSON.parse(saves.at(-1)!.value);
      expect(payload.acpAgentProvider).toBe('plugin:new/agent');
      expect(saves.at(-1)!.expectedRevision).toBe('rev-old');
    } finally {
      dom.window.close();
    }
  });

  it('offers the same declared ACP runtime picker in the simplified theme', async () => {
    const meta = advancedMemberMetadata();
    Object.assign(meta.blank, { clientId: 'acp', carrier: 'acp' });
    meta.runtimes = [withForm(pluginRuntime('plugin:acme/agent'))];
    const { dom, w } = await boot(undefined, undefined, undefined, {}, (port) => {
      const get = port.get;
      port.get = async (path, params) => {
        if (path === '/api/config/console-themes') return { themes: { active: 'pkg:v2', customs: [] } };
        if (path === '/api/accounts') return { providers: [] };
        if (path.startsWith('/api/accounts/') && path.endsWith('/members')) return { selection: { members: [] } };
        return get(path, params);
      };
      const previous = port.action;
      port.action = (name, args, element) => {
        if (name === 'membersRead') return meta;
        if (name === 'memberSave') return { id: 'acme', configurationRevision: 'rev-1' };
        return previous(name, args, element);
      };
    });
    try {
      w.eval('go("memberNew")');
      await w.__settled();
      expect(w.eval('PACK_LOADED')).toBeNull();
      const picker = w.document.getElementById('f-runtime') as HTMLSelectElement | null;
      expect(picker?.closest('#ms-advanced')).not.toBeNull();
      expect(picker!.value).toBe('');
      picker!.value = 'plugin:acme/agent';
      picker!.dispatchEvent(new w.Event('change', { bubbles: true }));
      await w.__settled();
      expect(w.eval('VM.memberNew().form.fromPlugin')).toBe('plugin:acme/agent');
      const handleInput = w.document.querySelector('#mc-aliases-in') as HTMLInputElement;
      (
        w.document.querySelector('[data-act="fieldAddToggle"][data-field="mc-aliases-in"]') as HTMLButtonElement
      ).click();
      handleInput.value = 'first-alias';
      handleInput.dispatchEvent(new w.Event('input', { bubbles: true }));
      w.eval('render(true)');
      await w.__settled();
      expect(handleInput.value).toBe('first-alias');
      expect(w.document.activeElement).toBe(handleInput);
      const enter = new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      handleInput.dispatchEvent(enter);
      await w.__settled();
      expect(enter.defaultPrevented).toBe(true);
      expect(w.eval('VM.memberNew().form.d.aliases')).toContain('@first-alias');
      handleInput.value = 'declared-agent';
      const addHandle = w.document.querySelector('[data-for="mc-aliases"] [data-act="fieldGo"]') as HTMLButtonElement;
      addHandle.click();
      await w.__settled();
      expect(w.eval('VM.memberNew().form.d.aliases')).toContain('@declared-agent');
      expect(w.document.querySelector('#ms-handles')?.textContent).toContain('@declared-agent');
      const save = w.document.querySelector('#mform #savebar button[type="submit"]') as HTMLButtonElement | null;
      expect(save).not.toBeNull();
      expect(Boolean(save!.closest('[hidden]'))).toBe(false);
    } finally {
      dom.window.close();
    }
  });

  it.each([
    'sys:1',
    'pkg:v2',
  ])('shows official runtimes implicitly and lets owners choose an extension in %s', async (theme) => {
    const meta = advancedMemberMetadata();
    const official = 'plugin:official.agent-kimi/kimi';
    const extension = 'plugin:dev.kimi/cli';
    Object.assign(meta.blank, { clientId: 'kimi', carrier: 'cli' });
    meta.implicitBindings = [{ clientId: 'kimi', carrier: 'cli', ref: official }];
    meta.runtimes = [official, extension].map((id) => ({
      ...withForm(pluginRuntime(id)),
      label: id,
      clientId: 'kimi',
      memberCarriers: ['cli'],
      pluginProtocolVersion: 2,
      isFirstParty: id === official,
    }));
    const saved: Record<string, unknown>[] = [];
    const { dom, w } = await boot(undefined, undefined, undefined, {}, (port) => {
      const { get, action } = port;
      port.get = (path, params) =>
        path === '/api/config/console-themes'
          ? Promise.resolve({ themes: { active: theme, customs: [] } })
          : get(path, params);
      port.action = (name, args, element) => {
        if (name === 'membersRead') return meta;
        if (name === 'memberSave') {
          saved.push(JSON.parse(args.value));
          return { id: 'acme', configurationRevision: 'rev-1' };
        }
        return action(name, args, element);
      };
    });
    try {
      w.eval('go("memberNew")');
      await w.__settled();
      expect(w.eval('VM.memberNew().form.runtimeChoice')).toBe(official);
      expect(Boolean(w.document.getElementById('f-runtime'))).toBe(false);
      const customize = w.document.querySelector('[data-act="memberRuntimeChoose"]') as HTMLButtonElement | null;
      expect(Boolean(customize)).toBe(true);
      customize!.click();
      await w.__settled();
      let picker = w.document.getElementById('f-runtime') as HTMLSelectElement;
      expect(picker.value).toBe(official);
      picker.value = extension;
      picker.dispatchEvent(new w.Event('change', { bubbles: true }));
      await w.__settled();
      picker = w.document.getElementById('f-runtime') as HTMLSelectElement;
      expect(picker.value).toBe(extension);
      const save = w.document.querySelector('#mform #savebar button[type="submit"]') as HTMLButtonElement | null;
      save!.click();
      await w.__settled();
      expect(saved.at(-1)?.acpAgentProvider).toBe(extension);
    } finally {
      dom.window.close();
    }
  });

  it('offers a declared ACP runtime and saves its agentProvider', async () => {
    const meta = advancedMemberMetadata();
    Object.assign(meta.blank, { clientId: 'acp', carrier: 'acp' });
    meta.runtimes = [withForm(pluginRuntime('plugin:acme/agent'))];
    const saves: Record<string, string>[] = [];
    const { dom, w } = await boot(undefined, undefined, undefined, {}, (port) => {
      const previous = port.action;
      port.action = (name, args, element) => {
        if (name === 'membersRead') return meta;
        if (name === 'memberSave') {
          saves.push(args);
          return { id: 'acme', configurationRevision: 'rev-1' };
        }
        return previous(name, args, element);
      };
    });
    try {
      w.eval('go("memberNew")');
      await w.__settled();
      const picker = w.document.getElementById('f-runtime') as HTMLSelectElement | null;
      expect(picker?.closest('#ms-advanced')).not.toBeNull();
      expect(picker!.value).toBe('');
      picker!.value = 'plugin:acme/agent';
      picker!.dispatchEvent(new w.Event('change', { bubbles: true }));
      await w.__settled();
      expect(w.eval('VM.memberNew().form.fromPlugin')).toBe('plugin:acme/agent');
      const save = w.document.querySelector('#savebar button[type="submit"]') as HTMLButtonElement | null;
      expect(save).not.toBeNull();
      save!.click();
      await w.__settled();
      const payload = JSON.parse(saves.at(-1)!.value);
      expect(payload.acpAgentProvider).toBe('plugin:acme/agent');
      expect(payload.clientId).toBe('acp');
      expect(payload.carrier).toBe('acp');
      expect(payload.acpCommand).toBe('plugin-agent');
    } finally {
      dom.window.close();
    }
  });
});

it.each([
  'sys:1',
  'pkg:v2',
])('opens and resumes official AGY and Kimi account login from settings in %s', async (theme) => {
  const profiles: Record<string, unknown>[] = [];
  const commandFor = (agent: string) =>
    `& 'G:/fake app/node/node.exe' 'G:/fake app/scripts/${agent}-account-login.js' --home 'G:/fake data/${agent} owner'`;
  const posts: unknown[] = [];
  const { dom, w } = await boot(undefined, undefined, undefined, {}, (port) => {
    const { get, post } = port;
    port.get = async (path, params) => {
      if (path === '/api/config/console-themes') return { themes: { active: theme, customs: [] } };
      if (path === '/api/console-themes/packages/v2')
        throw Object.assign(new Error('Theme package not found'), { status: 404 });
      if (path === '/api/accounts') return { providers: profiles.slice() };
      if (path.startsWith('/api/accounts/')) return { selection: { members: [] } };
      return get(path, params);
    };
    port.post = async (path, params, body) => {
      if (path !== '/api/accounts') return post(path, params, body);
      posts.push(body);
      const fields = body as { kimiOAuth?: boolean; displayName: string; clientId: string };
      const kimi = fields.kimiOAuth === true;
      const command = commandFor(kimi ? 'kimi' : 'agy');
      const profile = {
        id: kimi ? 'kimi-fixture' : 'agy-fixture',
        displayName: fields.displayName,
        clientId: fields.clientId,
        authType: 'oauth',
        models: [],
        ...(kimi
          ? { kimiManagedOAuth: true, kimiLoginReady: false, kimiLoginCommand: command }
          : { agy: { storage: 'cli_file' }, agyLoginStatus: 'not_logged_in', agyLoginCommand: command }),
      };
      profiles.push(profile);
      return { profile };
    };
  });
  try {
    const browserDocument: Document = w.document;
    const click = (selector: string) => {
      const target = browserDocument.querySelector<HTMLButtonElement>(selector);
      expect(target, selector).not.toBeNull();
      target?.click();
    };
    const openMenu = () => {
      const label = w.eval("tc('accounts.add')");
      click('button[aria-label="' + label + '"]');
    };
    w.eval('go("accounts")');
    await w.__settled();
    await vi.waitFor(() => {
      expect(w.eval('PACK_LOADED')).toBeNull();
      expect(w.eval('pdlThemes().active')).toBe('sys:1');
    });
    for (const agent of ['agy', 'kimi']) {
      openMenu();
      click('[data-act="' + agent + 'Open"]');
      expect(w.document.getElementById(agent + '-note')).not.toBeNull();
      w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await w.__settled();
      expect(posts).toHaveLength(agent === 'agy' ? 0 : 1);
      openMenu();
      click('[data-act="' + agent + 'Open"]');
      const input = w.document.getElementById(agent + '-note') as HTMLInputElement;
      input.value = agent + ' QA';
      input.dispatchEvent(new w.Event('input', { bubbles: true }));
      click('form[data-form="dialog"] button[type="submit"]');
      await w.__settled();
      await vi.waitFor(() =>
        expect(posts.at(-1)).toEqual({
          displayName: agent + ' QA',
          clientId: agent === 'agy' ? 'google' : 'kimi',
          authType: 'oauth',
          [agent + 'OAuth']: true,
        }),
      );
      await vi.waitFor(() => expect(w.document.body.textContent).toContain(commandFor(agent)));
      click('[data-act="nativeLoginRefresh"]');
      await w.__settled();
      expect(w.document.body.textContent).toContain(commandFor(agent));
    }
    expect(posts).toHaveLength(2);
  } finally {
    dom.window.close();
  }
}, 60_000);
it('selects the built-in DSH package on first boot and keeps sidebar home entry stable across plugin entry loads', async () => {
  const { dom, w, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
    const get = port.get;
    port.get = (url, params) => {
      if (url === '/api/config/console-themes') return Promise.resolve({ themes: null });
      return get(url, params);
    };
  });
  try {
    expect(w.eval('PDL_THEME.id')).toBe('dsh-system');
    expect(w.eval('pdlThemes().active')).toBe('pkg:dsh-system');
    expect(w.document.getElementById('chat-input')).not.toBeNull();
    const nav = w.document.querySelector('aside.nav');
    const scroll = w.document.getElementById('cafe-nav-scroll');
    const homeBtn = scroll?.querySelector('.dsh-shortcuts [data-entry="home"]');
    expect(nav?.getAttribute('data-c')).toBe('nav');
    expect(homeBtn).not.toBeNull();
    expect(scroll?.textContent).not.toContain('这个标签下没有对话。');

    // Simulate plugin entry loading banner toggling via renderLocal / render without shifting #cafe-nav-scroll or dropping data-c/data-layer.
    const initialLayer = nav?.getAttribute('data-layer');
    w.eval(
      "window.__testEntryLoad = 'loading'; VM.pluginEntriesLoad = function () { return window.__testEntryLoad; }; render(true);",
    );
    await w.__settled();
    const statusEl = nav?.querySelector('.nav-plugin-status');
    expect(statusEl).not.toBeNull();
    expect(scroll).not.toBeNull();
    expect((scroll!.compareDocumentPosition(statusEl!) & w.Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true);
    expect(nav?.getAttribute('data-c')).toBe('nav');
    expect(nav?.getAttribute('data-layer')).toBe(initialLayer);
    expect(w.document.querySelector('#cafe-nav-scroll [data-entry="home"]')).toBe(homeBtn);

    w.eval("window.__testEntryLoad = ''; render(true);");
    await w.__settled();
    expect(nav?.querySelector('.nav-plugin-status')).toBeNull();
    expect(nav?.getAttribute('data-c')).toBe('nav');
    expect(nav?.getAttribute('data-layer')).toBe(initialLayer);
    expect(w.document.querySelector('#cafe-nav-scroll [data-entry="home"]')).toBe(homeBtn);
    expect(errors).not.toHaveBeenCalled();
  } finally {
    dom.window.close();
  }
});
it.each([
  { active: 'sys:1', customs: [] },
  { active: 'pkg:v2', customs: [] },
])('opens the bundled release for an explicit base or retired-default choice %j', async (themes) => {
  const saved = {
    ...themes,
    customs: [{ id: 'owner-copy', name: 'Owner copy', full: {}, base: { v: 4, views: {}, slots: {} } }],
  };
  const { dom, w, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
    const get = port.get;
    port.get = (url, params) => {
      if (url === '/api/config/console-themes') return Promise.resolve({ themes: saved });
      if (url === '/api/console-themes/packages/v2')
        return Promise.reject(Object.assign(new Error('Theme package not found'), { status: 404 }));
      return get(url, params);
    };
  });
  try {
    expect(w.eval('PDL_THEME.name')).toBe('系统主题1');
    expect(w.eval('PDL_THEME.version')).toBe('release-0.0.1');
    expect(w.eval('pdlThemes().active')).toBe('sys:1');
    expect(w.document.getElementById('chat-input')).not.toBeNull();
    expect(w.eval('pdlThemes().customs[0].id')).toBe('owner-copy');
    expect(errors).not.toHaveBeenCalled();
  } finally {
    dom.window.close();
  }
});

it('loads an imported revision with theme-local names after the bundled release', async () => {
  const { dom, w, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
    const get = port.get;
    port.get = async (url, params) => {
      if (url === '/api/config/console-themes') return { themes: { active: 'pkg:test-overlay', customs: [] } };
      if (url === '/api/console-themes/packages/test-overlay')
        return {
          ...((await builtinThemes.read('test-overlay')) as object),
          components: {
            importedRevision: {
              css: [],
              js: [
                "const ynTools = { revision: 'imported' }; onStart('boot', function () { window.importedThemeBooted = ynTools.revision; });",
              ],
            },
          },
        };
      return get(url, params);
    };
  });
  try {
    expect(w.eval('window.importedThemeBooted')).toBe('imported');
    expect(w.eval('pdlThemes().active')).toBe('pkg:test-overlay');
    expect(w.document.getElementById('chat-input')).not.toBeNull();
    expect(errors).not.toHaveBeenCalled();
  } finally {
    dom.window.close();
  }
});

// The immutable released ZIP reproduces existing imports without rewriting their hooks.
it.each(['immediate', 'late'])('lets the real imported release own its hooks after %s selection', async (selection) => {
  const files = readZip(
    readFileSync(path.join(process.cwd(), 'src/pdl/__tests__/fixtures/yukis-nest-release-0.0.1.theme.zip')),
  );
  const imported = {
    ...parseThemeManifest(files['theme.yaml'].toString('utf8')),
    components: {
      'yukis-nest': { css: [], js: [files['components/yukis-nest/pending-decisions.js'].toString('utf8')] },
    },
    i18n: {},
    assets: {},
  };
  const calls: string[] = [];
  const preference = Promise.withResolvers<unknown>();
  const { dom, w, errors } = await boot(undefined, undefined, undefined, {}, (port) => {
    const get = port.get;
    port.get = async (url, params, options?: { afterCurrentGet?: boolean }) => {
      if (url === '/api/config/console-themes')
        return selection === 'late' ? preference.promise : { themes: { active: 'pkg:yukis-nest', customs: [] } };
      if (url === '/api/console-themes/packages') return { packages: [{ id: 'yukis-nest' }] };
      if (url === '/api/console-themes/packages/yukis-nest') return imported;
      if (url === '/api/concierge/work/decisions' && Number(params?.limit) === 20) {
        if (!options?.afterCurrentGet) calls.push(url);
        return {
          status: 'available',
          page: { hasMore: false },
          items: [
            {
              decisionRef: 'pending',
              summary: 'Imported decision',
              originalApprovalCard: { cardRef: { threadId: 'pdl-test', messageId: 'pending-mid' } },
            },
          ],
        };
      }
      return get(url, params);
    };
  });
  try {
    if (selection === 'late') {
      expect(w.eval('THEME_DEGRADED')).toBe(true);
      preference.resolve({ themes: { active: 'pkg:yukis-nest', customs: [] } });
      await vi.waitFor(() => expect(w.eval('THEME_DEGRADED')).toBe(false));
    }
    await w.__settled();
    await vi.waitFor(() => expect(w.document.querySelector('.yn-pending-bar')).not.toBeNull());
    expect.soft(w.document.querySelectorAll('.yn-pending-bar')).toHaveLength(1);
    const groups: string[] = w.eval('WS_GROUPS.map(function(g){return g[0]})');
    expect.soft(new Set(groups).size).toBe(groups.length);
    // The unchanged imported release renders this run as Running; the new builtin renders Finalizing.
    const row = w.eval(
      `threadRow({id:'pdl-test', title:'Thread', participants:['codex'], runs:[{who:'codex', finalizing:true}]}, {}, {})`,
    );
    expect.soft(row).toContain('正在执行');
    expect.soft(row).not.toContain('正在收尾');
    calls.length = 0;
    w.clowderChat.emit('cat-cafe:proposal-created', {});
    await w.__settled();
    expect.soft(calls).toHaveLength(1);
    w.eval('window.pendingJumpCount=0; A.ynPendingJump=function(){window.pendingJumpCount++}');
    const tick = w.document.createElement('div');
    tick.innerHTML =
      '<div class="cafe-trow" data-tid="pdl-test"><span class="cafe-err"><i class="dot" data-tone="warn"></i></span></div>';
    w.document.body.appendChild(tick);
    (tick.querySelector('.dot') as HTMLElement).click();
    expect.soft(w.eval('window.pendingJumpCount')).toBe(1);
    expect(errors).not.toHaveBeenCalled();
  } finally {
    dom.window.close();
  }
});

it.each([
  [undefined, '正在收尾'],
  ['running', '正在执行'],
])('keeps row-owned finalizing unless the execution provides phase %s', async (phase, label) => {
  const { dom, w } = await boot();
  try {
    w.eval(`chatDataSnapshot.chat.executions = ${JSON.stringify([{ threadId: 'pdl-test', catId: 'codex', phase }])}`);
    const html = w.eval(
      "threadRow({id:'pdl-test', title:'Thread', participants:['codex'], runs:[{who:'codex', finalizing:true}]}, {}, {})",
    );
    expect(html).toContain(label);
  } finally {
    dom.window.close();
  }
});

it('pushes semantic host theme tokens to plugin frames across palette and dark-mode switches without reload', async () => {
  const { dom, w, errors } = await boot();
  try {
    w.eval(`
      PDL_VIEWS['test.themed'] = { plugin: 'test-theme-plugin', type: 'frame' };
      S.plugins['test-theme-plugin'] = { installed: true, on: true };
      PDL_PLUGIN_REQ['test-theme-plugin'] = { frame: { path: 'frame' } };
      pushProjectData({ 'plugin:test-theme-plugin/frame/test.themed': { load: '', value: { html: '<p>Hi</p>' } } });
      document.documentElement.style.setProperty('--bg-page', '#f5f1ea');
      document.documentElement.style.setProperty('--bg-group', '#fefaf3');
      document.documentElement.style.setProperty('--accent', '#a9624a');
      document.documentElement.style.setProperty('--font-text', '"Inter", sans-serif');
      S.tweaks.theme = 'light';
    `);
    const frame = w.document.createElement('iframe');
    frame.dataset.frameKey = 'test.themed';
    frame.dataset.frameOnMessage = 'pluginFrameMessage';
    frame.srcdoc = '<p>Hi</p>';
    w.document.body.append(frame);
    const posted: Array<{ message: Record<string, unknown>; origin: string }> = [];
    Object.defineProperty(frame, 'contentWindow', {
      value: {
        postMessage(message: Record<string, unknown>, origin: string) {
          posted.push({ message, origin });
        },
      },
      configurable: true,
    });
    w.testFrame = frame;
    const nonce = w.eval("VM.pluginFrame('test-theme-plugin',{request:'frame'},{},'test.themed').name");
    w.testReady = { channel: 'clowder-plugin-ui/v1', nonce, type: 'ready' };
    w.eval(
      "A.pluginFrameMessage(window.testReady, window.testFrame, { origin: 'null', source: window.testFrame.contentWindow })",
    );

    expect(posted).toHaveLength(1);
    expect(posted[0]?.message).toMatchObject({
      channel: 'clowder-plugin-ui/v1',
      nonce,
      type: 'theme',
      theme: 'light',
      mode: 'light',
    });
    const firstTokens = posted[0]?.message.tokens as Record<string, string>;
    expect(firstTokens['--bg-page']).toBe('#f5f1ea');
    expect(firstTokens['--accent']).toBe('#a9624a');
    expect(firstTokens['--font-text']).toBe('"Inter", sans-serif');

    // Switch palettes within light mode without reloading.
    w.eval(`
      document.documentElement.style.setProperty('--bg-page', '#ffffff');
      document.documentElement.style.setProperty('--bg-group', '#ffffff');
      document.documentElement.style.setProperty('--accent', '#0f1115');
    `);
    await vi.waitFor(() => {
      const latest = posted.at(-1)?.message;
      expect(latest).toMatchObject({ type: 'theme', theme: 'light', mode: 'light' });
      const tokens = latest?.tokens as Record<string, string> | undefined;
      expect(tokens?.['--bg-page']).toBe('#ffffff');
      expect(tokens?.['--accent']).toBe('#0f1115');
    });

    // Toggle dark mode without reload.
    w.eval(`
      S.tweaks.theme = 'dark';
      document.documentElement.dataset.theme = 'dark';
      document.documentElement.style.setProperty('--bg-page', '#151517');
    `);
    await vi.waitFor(() => {
      const latest = posted.at(-1)?.message;
      expect(latest).toMatchObject({ type: 'theme', theme: 'dark', mode: 'dark' });
      const tokens = latest?.tokens as Record<string, string> | undefined;
      expect(tokens?.['--bg-page']).toBe('#151517');
    });
    expect(errors).not.toHaveBeenCalled();
  } finally {
    dom.window.close();
  }
});

describe('first-run detection and local session import feedback', () => {
  it('renders the detection busy state synchronously before the request settles', async () => {
    let detections = 0;
    let release: ((value: unknown) => void) | undefined;
    const { dom, w } = await boot(undefined, undefined, undefined, {}, (port) => {
      const action = port.action;
      port.action = (name, args, element) => {
        if (name === 'membersRead') return advancedMemberMetadata();
        if (name === 'nativeDetect') {
          detections += 1;
          if (detections === 1) {
            return { roleSlots: [], detectedRuntimes: [], readiness: { state: 'ready' }, partialFailures: [] };
          }
          return new Promise((resolve) => {
            release = resolve;
          });
        }
        if (name === 'qsRuntimeModels') {
          const { slot, runtime } = JSON.parse(args.value);
          return { slot: { ...slot, runtime }, capabilities: { modelOptions: [], effortOptions: null } };
        }
        return action(name, args, element);
      };
    });
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      const idle = w.document.querySelector('[data-act="nativeDetect"]') as HTMLButtonElement;
      expect(idle.disabled).toBe(false);
      idle.click();
      const busy = w.document.querySelector('[data-act="nativeDetect"]') as HTMLButtonElement;
      expect(busy.disabled).toBe(true);
      expect(busy.getAttribute('aria-busy')).toBe('true');
      expect(busy.textContent).toContain('检测中…');
      expect(w.document.body.textContent).toContain('正在检测本地客户端…');
      release?.({ roleSlots: [], detectedRuntimes: [], readiness: { state: 'ready' }, partialFailures: [] });
      await w.__settled();
      const settled = w.document.querySelector('[data-act="nativeDetect"]') as HTMLButtonElement;
      expect(settled.disabled).toBe(false);
      expect(settled.textContent).toContain('重新检测');
    } finally {
      w.eval('S.popOn.nativeSetup=false');
      dom.window.close();
    }
  });

  it('retries an empty detection even when readiness still says ready', async () => {
    let detections = 0;
    const { dom, w } = await boot(undefined, undefined, undefined, {}, (port) => {
      const action = port.action;
      port.action = (name, args, element) => {
        if (name === 'membersRead') return advancedMemberMetadata();
        if (name === 'nativeDetect') {
          detections += 1;
          return {
            roleSlots: [],
            detectedRuntimes: [],
            readiness: { state: 'ready' },
            partialFailures: [{ id: 'candidate-' + detections }],
          };
        }
        if (name === 'qsRuntimeModels') {
          const { slot, runtime } = JSON.parse(args.value);
          return { slot: { ...slot, runtime }, capabilities: { modelOptions: [], effortOptions: null } };
        }
        return action(name, args, element);
      };
    });
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      expect(detections).toBe(1);
      expect(w.eval('S.nativeSetup.detecting')).toBe(false);
      expect(w.eval('S.popOn.nativeSetup')).toBe(true);
      expect(w.eval('S.nativeSetup.readiness')).toEqual({ state: 'ready' });
      expect(w.eval('S.nativeSetup.partialFailures')).toEqual([{ id: 'candidate-1' }]);
      expect(w.eval('VM.nativeSetup().retrying')).toBe(true);
      expect(w.document.body.textContent).toContain('正在自动恢复检测');
      await new Promise((resolve) => setTimeout(resolve, 1700));
      await w.__settled();
      expect(detections).toBe(2);
      expect(w.eval('S.nativeSetup.retryCount')).toBe(1);
    } finally {
      w.eval('S.popOn.nativeSetup=false');
      dom.window.close();
    }
  });

  it('keeps ready rows and stops retrying when partial probe timeouts leave usable clients', async () => {
    let detections = 0;
    const runtimes = Array.from({ length: 7 }, (_, index) => ({
      id: `ready-${index}`,
      label: `Ready ${index}`,
      clientId: 'openai',
      installed: true,
      selectable: true,
      models: [],
      readiness: { status: 'configured', checkedAt: 1 },
    }));
    const slot = {
      id: 'architect',
      roleLabel: 'Architect',
      supplemental: false,
      selected: true,
      selectable: true,
      runtime: runtimes[0],
      form: { ...initialState(), displayName: 'Architect', mentionPatterns: '@architect' },
    };
    const { dom, w } = await boot(undefined, undefined, undefined, {}, (port) => {
      const action = port.action;
      port.action = (name, args, element) => {
        if (name === 'membersRead') return advancedMemberMetadata();
        if (name === 'nativeDetect') {
          detections += 1;
          return {
            roleSlots: [structuredClone(slot)],
            detectedRuntimes: runtimes,
            readiness: { state: 'ready' },
            partialFailures: [
              { id: 'slow-0', reason: 'timeout' },
              { id: 'slow-1', reason: 'timeout' },
              { id: 'slow-2', reason: 'timeout' },
            ],
          };
        }
        if (name === 'qsRuntimeModels') {
          const { slot: requested, runtime: requestedRuntime } = JSON.parse(args.value);
          return {
            slot: { ...requested, runtime: requestedRuntime },
            capabilities: { modelOptions: [], effortOptions: null },
          };
        }
        return action(name, args, element);
      };
    });
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      expect(detections).toBe(1);
      expect(w.eval('S.nativeSetup.readiness')).toEqual({ state: 'ready' });
      expect(w.eval('S.nativeSetup.detectedRuntimes.length')).toBe(7);
      expect(w.eval('S.nativeSetup.partialFailures.length')).toBe(3);
      expect(w.eval('S.nativeSetup.partialFailures.every((failure) => failure.reason === "timeout")')).toBe(true);
      expect(w.eval('S.nativeSetup.rows.length')).toBeGreaterThan(0);
      expect(w.eval('VM.nativeSetup().retrying')).toBe(false);
      expect(w.eval('VM.nativeSetup().readyRuntimes.length')).toBe(7);
      await new Promise((resolve) => setTimeout(resolve, 2200));
      await w.__settled();
      expect(detections).toBe(1);
      expect(w.eval('S.nativeSetup.retryCount')).toBe(0);
      expect(w.eval('VM.nativeSetup().createDisabled')).toBe(false);
      expect(w.document.querySelector('[data-act="nativeCreate"]')).not.toBeNull();
    } finally {
      w.eval('S.popOn.nativeSetup=false');
      dom.window.close();
    }
  });

  it('locks creation and retries a starting scan with selectable runtimes and partial failures until ready', async () => {
    let detections = 0;
    const runtime = {
      id: 'ready-0',
      label: 'Ready 0',
      clientId: 'openai',
      installed: true,
      selectable: true,
      models: [],
      readiness: { status: 'configured', checkedAt: 1 },
    };
    const slot = {
      id: 'architect',
      roleLabel: 'Architect',
      supplemental: false,
      selected: true,
      selectable: true,
      runtime,
      form: { ...initialState(), displayName: 'Architect', mentionPatterns: '@architect' },
    };
    const { dom, w } = await boot(
      undefined,
      (data) => {
        data.cats = [];
      },
      undefined,
      {},
      (port) => {
        const action = port.action;
        port.action = (name, args, element) => {
          if (name === 'membersRead') return advancedMemberMetadata();
          if (name === 'nativeDetect') {
            detections += 1;
            return detections === 1
              ? {
                  roleSlots: [structuredClone(slot)],
                  detectedRuntimes: [runtime],
                  readiness: { state: 'starting', action: 'retry' },
                  partialFailures: [{ id: 'slow-0', reason: 'timeout' }],
                }
              : {
                  roleSlots: [structuredClone(slot)],
                  detectedRuntimes: [runtime],
                  readiness: { state: 'ready' },
                  partialFailures: [],
                };
          }
          if (name === 'qsRuntimeModels') {
            const { slot: requested, runtime: requestedRuntime } = JSON.parse(args.value);
            return {
              slot: { ...requested, runtime: requestedRuntime },
              capabilities: { modelOptions: [], effortOptions: null },
            };
          }
          return action(name, args, element);
        };
      },
    );
    try {
      w.eval('go("members")');
      await w.__settled();
      w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      expect(detections).toBe(1);
      expect(w.eval('S.nativeSetup.readiness')).toEqual({ state: 'starting', action: 'retry' });
      expect(w.eval('S.nativeSetup.detectedRuntimes.some((item) => item.selectable)')).toBe(true);
      expect(w.eval('S.nativeSetup.partialFailures')).toEqual([{ id: 'slow-0', reason: 'timeout' }]);
      expect(w.eval('S.nativeSetup.rows.length')).toBe(0);
      expect(w.eval('VM.nativeSetup().createDisabled')).toBe(true);
      expect(w.eval('VM.nativeSetup().retrying')).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 1700));
      await w.__settled();
      expect(detections).toBe(2);
      expect(w.eval('S.nativeSetup.readiness')).toEqual({ state: 'ready' });
      expect(w.eval('S.nativeSetup.partialFailures')).toEqual([]);
      expect(w.eval('S.nativeSetup.rows.map((row) => row.slot.runtime.id)')).toEqual(['ready-0']);
      expect(w.eval('VM.nativeSetup().retrying')).toBe(false);
      expect(w.eval('VM.nativeSetup().createDisabled')).toBe(false);
    } finally {
      w.eval('S.popOn.nativeSetup=false');
      dom.window.close();
    }
  });

  it('refreshes a partially ready first-run roster before offering team creation', async () => {
    let detections = 0;
    const desktop = {
      id: 'desktop',
      label: 'DSH Desktop',
      clientId: 'acp',
      installed: true,
      selectable: true,
      models: [],
    };
    const runtime = { ...desktop, id: 'native-client', label: 'Native client', clientId: 'openai' };
    const slot = {
      id: 'architect',
      roleLabel: 'Architect',
      supplemental: false,
      selected: true,
      selectable: true,
      runtime: desktop,
      form: { ...initialState(), displayName: 'Architect', mentionPatterns: '@architect' },
    };
    const { dom, w } = await boot(
      undefined,
      (data) => {
        data.cats = [];
      },
      undefined,
      {},
      (port) => {
        const action = port.action;
        port.action = (name, args, element) => {
          if (name === 'membersRead') return advancedMemberMetadata();
          if (name === 'nativeDetect') {
            detections += 1;
            return detections === 1
              ? { roleSlots: [slot], detectedRuntimes: [desktop], readiness: { state: 'starting', action: 'retry' } }
              : {
                  roleSlots: [
                    { ...slot, runtime },
                    { ...slot, id: 'reviewer', runtime: desktop },
                  ],
                  detectedRuntimes: [desktop, runtime],
                  readiness: { state: 'ready' },
                };
          }
          return action(name, args, element);
        };
      },
    );
    try {
      if (!w.eval('S.popOn.nativeSetup')) w.eval('A.open({ref:"members.detect"})');
      await w.__settled();
      expect(w.eval('S.nativeSetup.firstRun')).toBe(true);
      expect(w.eval('S.nativeSetup.rows.length')).toBe(0);
      expect(w.eval('VM.nativeSetup().createDisabled')).toBe(true);
      expect(w.eval('VM.nativeSetup().retrying')).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 1700));
      await w.__settled();
      expect(detections).toBe(2);
      expect(w.eval('S.nativeSetup.detectedRuntimes.map((row) => row.id)')).toContain('native-client');
      expect(w.eval('S.nativeSetup.rows.map((row) => row.slot.runtime.id)')).toEqual(['native-client', 'desktop']);
      expect(w.eval('VM.nativeSetup().retrying')).toBe(false);
    } finally {
      w.eval('S.popOn.nativeSetup=false');
      dom.window.close();
    }
  });

  it('shows a usable empty state instead of a blank tool select when there are no members', async () => {
    const { dom, w } = await boot(
      undefined,
      (data) => {
        data.cats = [];
      },
      undefined,
      {},
      (port) => {
        const get = port.get;
        port.get = async (path, params) => {
          if (path === '/api/local-sessions') return { catIds: [] };
          return get(path, params);
        };
      },
    );
    try {
      w.eval('A.importOpen()');
      await w.__settled();
      expect(w.document.getElementById('im-tool')).toBeNull();
      expect(w.document.body.textContent).toContain('暂无可用成员');
      expect(w.document.body.textContent).toContain('去组建猫猫小队');
      expect(w.document.body.textContent).toContain('加一只猫');
    } finally {
      dom.window.close();
    }
  });

  it('accepts asynchronous import defaults on Escape but still protects a typed name', async () => {
    const { dom, w, ui } = await boot(
      undefined,
      (data) => {
        data.cats = [{ ...data.cats[0], clientId: 'anthropic', carrier: 'cli' }];
      },
      undefined,
      {},
      (port) => {
        const get = port.get;
        port.get = async (path, params) => {
          if (path === '/api/local-sessions') return { catIds: ['codex'] };
          if (path === '/api/local-sessions/codex') return { sessions: [] };
          return get(path, params);
        };
      },
    );
    try {
      const pressEscape = () =>
        w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await w.eval('A.importOpen()');
      expect(w.document.getElementById('im-tool')).not.toBeNull();
      pressEscape();
      expect(ui.modal).toBeNull();
      const loading = w.eval('A.importOpen()');
      const title = w.document.getElementById('im-title') as HTMLInputElement;
      title.value = 'Keep this name';
      title.dispatchEvent(new w.Event('input', { bubbles: true }));
      await loading;
      pressEscape();
      expect(ui.modal).not.toBeNull();
      expect(w.document.querySelector('[data-pop="confirm"]')).not.toBeNull();
    } finally {
      dom.window.close();
    }
  });

  it('keeps the session-id verifier available when a member has zero recent sessions', async () => {
    const verified: string[] = [];
    const { dom, w } = await boot(
      undefined,
      (data) => {
        data.cats = [{ ...data.cats[0], clientId: 'anthropic', carrier: 'cli' }];
      },
      undefined,
      {},
      (port) => {
        const get = port.get;
        port.get = async (path, params) => {
          if (path === '/api/local-sessions') return { catIds: ['codex'] };
          if (path === '/api/local-sessions/codex') return { sessions: [] };
          if (path === '/api/local-sessions/codex/abc') {
            verified.push('abc');
            return {
              session: {
                sessionId: 'abc',
                firstPrompt: 'Verified by id',
                projectPath: '/project',
                lastActivityAt: 1793664000000,
              },
            };
          }
          return get(path, params);
        };
      },
    );
    try {
      w.eval('A.importOpen()');
      await w.__settled();
      const tool = w.document.getElementById('im-tool') as HTMLSelectElement | null;
      expect(tool).not.toBeNull();
      expect(tool?.options).toHaveLength(1);
      const filter = w.document.getElementById('lq-im-sess') as HTMLInputElement | null;
      expect(filter).not.toBeNull();
      expect(w.document.body.textContent).toContain('没有找到最近的会话');
      const verify = w.document.querySelector('[data-act="cafeImVerify"]') as HTMLButtonElement | null;
      expect(verify).not.toBeNull();
      expect(verify?.disabled).toBe(true);

      filter!.value = 'abc';
      filter!.dispatchEvent(new w.Event('input', { bubbles: true }));
      await w.__settled();
      expect(w.document.body.textContent).toContain('最近会话里没有匹配的，可以按 ID 核对');
      const enabled = w.document.querySelector('[data-act="cafeImVerify"]') as HTMLButtonElement;
      expect(enabled.disabled).toBe(false);
      enabled.click();
      await w.__settled();
      expect(verified).toEqual(['abc']);
      expect(w.document.body.textContent).toContain('Verified by id');
    } finally {
      dom.window.close();
    }
  });

  it('shows native import requirements on recent and verified sessions without creating a thread', async () => {
    const issue = '请改选使用托管 API Key 且已关闭 MCP 的成员';
    const imported: string[] = [];
    const { dom, w } = await boot(
      undefined,
      (data) => {
        const cat = { ...data.cats[0], clientId: 'anthropic', carrier: 'cli' } as const;
        data.cats = [cat, { ...cat, id: 'other', displayName: 'Other' }];
      },
      undefined,
      {},
      (port) => {
        const { get, action } = port;
        port.get = async (path, params) => {
          if (path === '/api/local-sessions') return { catIds: ['codex', 'other'] };
          if (path === '/api/local-sessions/codex') return { sessions: [{ sessionId: 'recent' }], importIssue: issue };
          if (path === '/api/local-sessions/codex/check')
            return { session: { sessionId: 'check', importIssue: issue } };
          if (path === '/api/local-sessions/other') return { sessions: [{ sessionId: 'allowed' }] };
          return get(path, params);
        };
        port.action = (name, args, el) => {
          if (name === 'sessionImport') return imported.push(args.value);
          return action(name, args, el);
        };
      },
    );
    try {
      await w.eval('A.importOpen()');
      expect(w.document.body.textContent).toContain(issue);
      w.eval("CS.modal.sel='recent'");
      expect(w.eval('VM.chatModal().submission.disabled')).toBe(true);
      await w.eval('FORMS.cafeModal()');
      await w.eval("A.cafeImVerify({v:'check'})");
      expect(w.eval('VM.chatModal().submission.disabled')).toBe(true);
      await w.eval('FORMS.cafeModal()');
      expect(imported).toEqual([]);
      await w.eval("CHANGES.cafeSel({target:{id:'im-cat',value:'other'}})");
      w.eval("CS.modal.sel='allowed'");
      expect(w.document.body.textContent).not.toContain(issue);
      expect(w.eval('VM.chatModal().submission.disabled')).toBe(false);
    } finally {
      dom.window.close();
    }
  });

  it('imports only the latest verified session for the selected member after an unavailable project', async () => {
    const denied = Promise.withResolvers<unknown>();
    const previousId = Promise.withResolvers<unknown>();
    const previousMember = Promise.withResolvers<unknown>();
    const imported: string[] = [];
    const { dom, w } = await boot(
      undefined,
      (data) => {
        const cat = { ...data.cats[0], clientId: 'openai', carrier: 'cli' } as const;
        data.cats = [cat, { ...cat, id: 'other', displayName: 'Other' }];
      },
      undefined,
      {},
      (port) => {
        const { get, action } = port;
        port.get = async (path, params) => {
          if (path === '/api/local-sessions') return { catIds: ['codex', 'other'] };
          if (path === '/api/local-sessions/codex') return { sessions: [{ sessionId: 'recent' }] };
          if (path === '/api/local-sessions/other') return { sessions: [] };
          if (path === '/api/local-sessions/codex/denied') return denied.promise;
          if (path === '/api/local-sessions/codex/slow') return previousId.promise;
          if (path === '/api/local-sessions/codex/switch') return previousMember.promise;
          if (path === '/api/local-sessions/other/new') return { session: { sessionId: 'new', projectPath: '/work' } };
          return get(path, params);
        };
        port.action = (name, args, el) => {
          if (name === 'sessionImport') return imported.push(args.value);
          return action(name, args, el);
        };
      },
    );
    try {
      await w.eval('A.importOpen()');
      w.eval("CS.modal.sel='recent'");
      const disabled = () => w.eval('VM.chatModal().submission.disabled');
      expect(disabled()).toBe(false);
      const check = w.eval("A.cafeImVerify({v:'denied'})");
      expect(disabled()).toBe(true);
      denied.reject(new Error('Project not authorized'));
      await check;
      expect(w.document.body.textContent).toContain('Project not authorized');
      expect(disabled()).toBe(true);
      await w.eval('FORMS.cafeModal()');
      expect(imported).toEqual([]);
      const slow = w.eval("A.cafeImVerify({v:'slow'})");
      const filter = w.document.getElementById('lq-im-sess') as HTMLInputElement;
      filter.value = 'switch';
      filter.dispatchEvent(new w.Event('input', { bubbles: true }));
      previousId.resolve({ session: { sessionId: 'slow' } });
      await slow;
      expect(disabled()).toBe(true);
      const switching = w.eval("A.cafeImVerify({v:'switch'})");
      await w.eval("CHANGES.cafeSel({target:{id:'im-cat',value:'other'}})");
      await w.eval("A.cafeImVerify({v:'new'})");
      previousMember.reject(new Error('Old member'));
      await switching;
      expect(disabled()).toBe(false);
      await w.eval('FORMS.cafeModal()');
      expect(imported.map((value) => JSON.parse(value))).toEqual([
        { catId: 'other', sessionId: 'new', projectPath: '/work' },
      ]);
    } finally {
      dom.window.close();
    }
  });

  it('keeps the session-id verifier mounted while zero-session members are still loading', async () => {
    let releaseSessions!: () => void;
    const pendingSessions = new Promise<void>((resolve) => {
      releaseSessions = resolve;
    });
    const { dom, w } = await boot(
      undefined,
      (data) => {
        data.cats = [{ ...data.cats[0], clientId: 'anthropic', carrier: 'cli' }];
      },
      undefined,
      {},
      (port) => {
        const get = port.get;
        port.get = async (path, params) => {
          if (path === '/api/local-sessions') return { catIds: ['codex'] };
          if (path === '/api/local-sessions/codex') {
            await pendingSessions;
            return { sessions: [] };
          }
          return get(path, params);
        };
      },
    );
    try {
      w.eval('A.importOpen()');
      // Wait only for the member list, deliberately before the recent-session request settles.
      for (let attempt = 0; attempt < 50 && !w.document.getElementById('im-tool'); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(w.document.getElementById('im-tool')).not.toBeNull();
      expect(w.document.body.textContent).toContain('正在读取最近会话');
      const filter = w.document.getElementById('lq-im-sess') as HTMLInputElement | null;
      expect(filter).not.toBeNull();
      const verify = w.document.querySelector('[data-act="cafeImVerify"]') as HTMLButtonElement | null;
      expect(verify).not.toBeNull();

      releaseSessions();
      await w.__settled();
      expect(w.document.body.textContent).toContain('没有找到最近的会话');
      expect(w.document.getElementById('lq-im-sess')).not.toBeNull();
      expect(w.document.querySelector('[data-act="cafeImVerify"]')).not.toBeNull();
    } finally {
      dom.window.close();
    }
  });
});
