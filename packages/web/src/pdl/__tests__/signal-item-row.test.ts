import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const PDL_DIR = path.resolve(process.cwd(), 'public/pdl');
const PDL_APP_DIR = path.resolve(process.cwd(), 'public/pdl-app');
const DEFAULT_THEME_DIR = path.join(PDL_DIR, 'themes/default');

function bootDefaultSignalsPdl() {
  const loadOrder = JSON.parse(readFileSync(path.join(PDL_DIR, 'load-order.json'), 'utf8')) as {
    scripts: string[];
  };
  const sandbox: Record<string, unknown> = {
    window,
    document,
    NodeFilter: window.NodeFilter,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    URL,
    localStorage,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: clearTimeout,
    ResizeObserver: window.ResizeObserver,
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    chatDataSnapshot: { project: {} },
    sidebarSnapshot: { threads: [] },
    groupSignalSourcesByTierAndCategory: () => [],
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);

  for (const script of loadOrder.scripts) {
    const full = path.join(PDL_DIR, script);
    vm.runInContext(readFileSync(full, 'utf8'), ctx, { filename: full });
  }

  for (const lang of ['zh', 'en'] as const) {
    const dir = path.join(DEFAULT_THEME_DIR, 'i18n', lang);
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.json'))) {
      (sandbox as Record<string, unknown>).__i18n = JSON.parse(readFileSync(path.join(dir, file), 'utf8'));
      vm.runInContext(`defineI18n(${JSON.stringify(lang)}, __i18n);`, ctx);
    }
  }

  const theme = parseYaml(readFileSync(path.join(DEFAULT_THEME_DIR, 'theme.yaml'), 'utf8')) as {
    pdl: Record<string, unknown>;
  };
  const { pdl, ...manifest } = theme;
  (sandbox as Record<string, unknown>).__pdl = pdl;
  (sandbox as Record<string, unknown>).__manifest = manifest;
  vm.runInContext(`pdlThemeLoad(__pdl, __manifest);`, ctx);

  const projectionsPath = path.join(PDL_APP_DIR, 'owner-projections.js');
  vm.runInContext(readFileSync(projectionsPath, 'utf8'), ctx, { filename: projectionsPath });

  vm.runInContext(
    `S.lang = 'zh';
     S.ws = {
       sigView: 'list',
       sigQ: '',
       sigSt: 'inbox',
       sigTier: 'all',
       sigSrc: 'all',
       sigSel: {},
       tlDays: '7',
       fetchRes: '',
       sigDetail: null,
       pod: 0,
       playAll: false,
     };
     WHO_DATA.me = function () { return { name: 'You', handle: '@you', timeZone: 'UTC' }; };
     ioNow = function () { return Date.parse('2026-12-09T12:00:00.000Z'); };`,
    ctx,
  );

  return ctx;
}

describe('Signal article list row (signal.item) projection and formatting (#2333)', () => {
  it('renders resolved source name and formatted time without raw ISO strings or leading separators', () => {
    const ctx = bootDefaultSignalsPdl();

    (ctx as Record<string, unknown>).__raw = {
      read: {
        load: '',
        sources: [{ id: 'openai-news-rss', name: 'OpenAI News' }],
        articles: [
          {
            id: 'art-1',
            title: 'Pillsbury is rethinking access',
            source: 'openai-news-rss',
            tier: 1,
            status: 'inbox',
            publishedAt: '2026-12-03T08:00:00.000Z',
            summary: '',
            note: '',
            studyCount: 0,
          },
          {
            id: 'art-2',
            title: 'The demand for frontier intelligence',
            source: 'openai-news-rss',
            tier: 2,
            status: 'inbox',
            publishedAt: '2026-12-01T08:00:00.000Z',
            summary: '',
            note: 'worth reading',
            studyCount: 2,
          },
          {
            id: 'art-missing-source',
            title: 'Article without source',
            source: '',
            tier: 1,
            status: 'inbox',
            publishedAt: '2026-12-03T08:00:00.000Z',
            summary: '',
            note: '',
            studyCount: 0,
          },
          {
            id: 'art-invalid-time',
            title: 'Article with blank time',
            source: 'openai-news-rss',
            tier: 3,
            status: 'inbox',
            publishedAt: '',
            summary: '',
            note: '',
            studyCount: 0,
          },
        ],
        timeline: [],
        stats: { todayCount: 1, unreadCount: 4, weekCount: 4 },
      },
      detail: { id: null, load: '' },
      fetching: null,
      discussion: null,
      playing: { index: -1, state: 'idle' },
    };

    const html = vm.runInContext(
      `const projected = projectSignals(__raw);
       VM.cafeWsSignals = function () { return projected.cafeWsSignals; };
       pdlView('cafe.ws.signals');`,
      ctx,
    ) as string;

    const host = document.createElement('div');
    host.innerHTML = html;

    const subs = Array.from(host.querySelectorAll('.lr-sub'), (el) => el.textContent?.trim() ?? '');
    expect(subs).toHaveLength(4);

    // 1. Source name resolved from sources list, recent timestamp formatted relatively, tier shown.
    expect(subs[0]).toBe('OpenAI News · 6 天前 · 等级 1');
    expect(subs[0]).not.toContain('2026-12-03T08:00:00.000Z');

    // 2. Older timestamp (>= 7 days) formatted as local month/day + HH:MM, preserving note/study suffixes.
    expect(subs[1]).toBe('OpenAI News · 12月1日 08:00 · 等级 2 · 有备注 · 学过 2 次');
    expect(subs[1]).not.toContain('2026-12-01T08:00:00.000Z');

    // 3. Missing source does not leave a leading middot separator.
    expect(subs[2]).toBe('6 天前 · 等级 1');
    expect(subs[2].startsWith('·')).toBe(false);

    // 4. Missing/invalid timestamp does not leave an empty separator.
    expect(subs[3]).toBe('OpenAI News · 等级 3');
    expect(subs[3]).not.toContain('· ·');

    // 5. Also verify allStates suffix and fallback to raw source ID when not in sources list.
    (ctx as Record<string, unknown>).__rawAllStates = {
      read: {
        load: '',
        sources: [],
        articles: [
          {
            id: 'art-raw-source',
            title: 'Fallback source id',
            source: 'unknown-rss',
            tier: 1,
            status: 'inbox',
            publishedAt: '2026-12-09T09:30:00.000Z',
            summary: '',
            note: '',
            studyCount: 0,
          },
        ],
        timeline: [],
        stats: { todayCount: 1, unreadCount: 1, weekCount: 1 },
      },
      detail: { id: null, load: '' },
      fetching: null,
      discussion: null,
      playing: { index: -1, state: 'idle' },
    };
    const allStatesHtml = vm.runInContext(
      `S.ws.sigSt = 'all';
       const projectedAll = projectSignals(__rawAllStates);
       VM.cafeWsSignals = function () { return projectedAll.cafeWsSignals; };
       pdlView('cafe.ws.signals');`,
      ctx,
    ) as string;
    host.innerHTML = allStatesHtml;
    const allStatesSub = host.querySelector('.lr-sub')?.textContent?.trim() ?? '';
    expect(allStatesSub).toBe('unknown-rss · 今天 09:30 · 等级 1 · 收件箱');
  });
});
