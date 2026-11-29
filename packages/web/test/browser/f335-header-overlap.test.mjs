import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { buildChatProof, origin, webRoot } from './fixtures/f322-chat-real-page-build.mjs';
import { CURRENT_THREAD, createChatProofApi } from './fixtures/f322-chat-real-page-data.mjs';

const tempLedgerRoot = mkdtempSync(path.join(os.tmpdir(), 'cat-cafe-f335-header-ledger-'));
const previousDataDir = process.env.CAT_CAFE_DATA_DIR;
const previousConfigRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
process.env.CAT_CAFE_DATA_DIR = path.join(tempLedgerRoot, 'data');
process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = path.join(tempLedgerRoot, 'config');
mkdirSync(process.env.CAT_CAFE_DATA_DIR, { recursive: true });
mkdirSync(process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT, { recursive: true });

const LONG_TITLE = '「指挥」「记忆」家里的记忆系统：四条线和它带出来的事';

const RICH_ROSTER = [
  {
    id: 'opus55',
    displayName: '布偶猫 Opus 5.5',
    nickname: '宪宪',
    breedId: 'ragdoll',
    breedDisplayName: '布偶猫',
    carrier: 'cli',
    clientId: 'anthropic',
    avatar: '/avatars/family/opus55.png',
    color: { primary: '#7c5cbf', secondary: '#eee8fa' },
    mentionPatterns: ['@opus55'],
    defaultModel: 'claude-opus-5-5',
    roster: { family: 'ragdoll', available: true, roles: [], lead: true, evaluation: '' },
  },
  {
    id: 'codex-astra',
    displayName: '缅因猫 Astra',
    nickname: '砚砚',
    breedId: 'maine-coon',
    breedDisplayName: '缅因猫',
    carrier: 'cli',
    clientId: 'openai',
    avatar: '/avatars/family/codex-astra.png',
    color: { primary: '#4e8278', secondary: '#e4efec' },
    mentionPatterns: ['@codex-astra'],
    defaultModel: 'gpt-6-astra',
    roster: { family: 'maine-coon', available: true, roles: [], lead: false, evaluation: '' },
  },
  {
    id: 'gemini-carbon',
    displayName: '暹罗猫 Carbon',
    nickname: '烁烁',
    breedId: 'siamese',
    breedDisplayName: '暹罗猫',
    carrier: 'cli',
    clientId: 'google',
    avatar: '/avatars/family/gemini.png',
    color: { primary: '#3f82c4', secondary: '#e3effb' },
    mentionPatterns: ['@gemini-carbon'],
    defaultModel: 'gemini-4-carbon-high',
    roster: { family: 'siamese', available: true, roles: [], lead: false, evaluation: '' },
  },
];

function makeWatcherSnapshot({ reviewing = true, pausedUntil = null, labelMuted = false, panelMembers = null } = {}) {
  return {
    control: { revision: 1 },
    config: {
      enabled: true,
      scope: 'all',
      muteLabels: ['chat'],
      memberCatId: 'codex-astra',
      routing: panelMembers
        ? undefined
        : {
            primary: { catId: 'codex-astra' },
            whenSameFamily: { mode: 'member', member: { catId: 'gemini-carbon' } },
            maxConcurrentRuns: 6,
          },
      panel: panelMembers
        ? {
            enabled: true,
            maxConcurrentRuns: 6,
            members: panelMembers.map((catId) => ({ catId })),
          }
        : undefined,
    },
    enabled: true,
    maySpeak: !labelMuted && !pausedUntil,
    labelMuted,
    pausedUntil,
    rolloutEnabled: true,
    reviewing,
    reviewingCatIds: reviewing ? (panelMembers ? panelMembers : ['codex-astra']) : [],
    memberName: '砚砚',
    capability: {
      supported: true,
      mechanism: 'native_revert',
      maxWorkingContextTokens: 30000,
      toolPolicy: 'watcher',
    },
  };
}

let browser;
let built;

before(async () => {
  built = await buildChatProof('f335-header-overlap-page.tsx');
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser?.close();
  if (previousDataDir === undefined) delete process.env.CAT_CAFE_DATA_DIR;
  else process.env.CAT_CAFE_DATA_DIR = previousDataDir;
  if (previousConfigRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
  else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = previousConfigRoot;
  rmSync(tempLedgerRoot, { recursive: true, force: true });
});

async function openHeaderPage(
  context,
  {
    viewport,
    sidebar = true,
    rail = true,
    workspace = 0,
    language = 'en',
    watcherState = makeWatcherSnapshot({ reviewing: true }),
    daemon = false,
    roster = RICH_ROSTER,
    worksTotal = 3,
    tasksTotal: _tasksTotal = 0,
  } = {},
) {
  const page = await context.newPage();
  await page.setViewportSize(viewport);
  page.setDefaultTimeout(10_000);
  const api = createChatProofApi(Date.now(), false, true);
  let activeWatcher = watcherState;
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.addInitScript(
    ({ language }) => {
      localStorage.setItem('cat-cafe:shell-presentation', 'v2');
      localStorage.setItem('cat-cafe:shell-language', language);
      localStorage.setItem('cat-cafe:sidebar:active-tab', 'pinned');
    },
    { language },
  );

  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/favicon.ico') return route.fulfill({ status: 204, body: '' });
    if (url.pathname === '/proof.js') return route.fulfill({ contentType: 'text/javascript', body: built.script });
    if (url.pathname === '/proof.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (url.pathname === '/api/cats' && request.method() === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ cats: roster }),
      });
    }
    if (url.pathname === '/api/threads' && request.method() === 'GET') {
      const base = JSON.parse(api.respond(request, url).body);
      base.threads[0].title = LONG_TITLE;
      base.threads[0].participants = roster.map((cat) => cat.id);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(base) });
    }
    if (url.pathname === `/api/threads/${CURRENT_THREAD}/artifacts` && request.method() === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          view: 'works',
          artifacts: [],
          total: worksTotal,
          complete: true,
          workLineage: 'resolved',
        }),
      });
    }
    if (url.pathname === `/api/threads/${CURRENT_THREAD}/active-pane` && request.method() === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(daemon ? { active: true, daemonShortId: 'dev-1234' } : { active: false }),
      });
    }
    if (url.pathname === `/api/threads/${CURRENT_THREAD}/watcher` && request.method() === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(activeWatcher),
      });
    }
    if (url.pathname.startsWith('/api/')) {
      const response = api.respond(request, url);
      if (response) return route.fulfill(response);
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }
    if (url.pathname.startsWith('/avatars/')) {
      const file = path.resolve(webRoot, 'public', url.pathname.slice(1));
      if (file.startsWith(path.join(webRoot, 'public/avatars/')) && existsSync(file)) {
        return route.fulfill({ contentType: 'image/png', body: readFileSync(file) });
      }
      const familyFile = path.resolve(webRoot, 'public/avatars/family', path.basename(url.pathname));
      if (familyFile.startsWith(path.join(webRoot, 'public/avatars/family/')) && existsSync(familyFile)) {
        return route.fulfill({ contentType: 'image/png', body: readFileSync(familyFile) });
      }
    }
    return route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/proof.css"><div id="root"></div><script type="module" src="/proof.js"></script>',
    });
  });

  await page.goto(
    `${origin}/thread/${CURRENT_THREAD}?sidebar=${sidebar ? '1' : '0'}&rail=${rail ? '1' : '0'}&workspace=${workspace}`,
    { waitUntil: 'domcontentloaded' },
  );
  await page.getByTestId('f335-proof-ready').waitFor({ state: 'attached' });
  if (watcherState?.enabled) {
    await page.getByTestId('watcher-chip').waitFor();
  }
  await page.getByTestId('conversation-view-menu-toggle').waitFor();
  await page.evaluate(() => window.__f335Header.applied());
  await page.evaluate(() =>
    Promise.all([...document.images].map((img) => (img.complete ? null : img.decode().catch(() => null)))),
  );
  return {
    page,
    errors,
    setWatcherState: (next) => {
      activeWatcher = next;
    },
  };
}

async function measureHeaderBoxes(page) {
  return page.evaluate(() => {
    const header = document.querySelector('[data-shell-header="v2"]');
    const titleButton = header?.querySelector('[data-testid="thread-indicator"] button, .truncate.cursor-text');
    const watcher = header?.querySelector('[data-testid="watcher-chip"]');
    const viewToggle = header?.querySelector('[data-testid="conversation-view-menu-toggle"]');
    const settings = header?.querySelector('[data-testid="thread-settings-toggle"]');
    const search = header?.querySelector('[data-testid="message-search-entry"]');
    const works = header?.querySelector('[data-testid="header-works"]');
    const tasks = header?.querySelector('[data-testid="header-tasks"]');
    const workspace = header?.querySelector('[data-testid="workspace-panel-toggle"]');
    const rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const watcherLabel = watcher?.querySelector('.w-chip-label');
    const watcherSuffix = watcher?.querySelector('.w-chip-suffix');
    const watcherDot = watcher?.querySelector('.w-dot');
    const watcherAvatar = watcher?.querySelector('[data-watcher="true"]');
    const viewLabel = viewToggle?.querySelector('[data-conversation-view-current]');
    const viewAvatars = viewToggle?.querySelector('span[aria-hidden="true"]');
    const viewChevron = viewToggle?.querySelector('svg');
    return {
      header: header ? { ...rect(header), scrollWidth: header.scrollWidth, clientWidth: header.clientWidth } : null,
      title: rect(titleButton),
      watcher: rect(watcher),
      viewToggle: rect(viewToggle),
      settings: rect(settings),
      search: rect(search),
      works: rect(works),
      tasks: rect(tasks),
      workspace: rect(workspace),
      watcherParts: {
        avatarWidth: watcherAvatar ? watcherAvatar.getBoundingClientRect().width : 0,
        dotWidth: watcherDot ? watcherDot.getBoundingClientRect().width : 0,
        labelVisible: watcherLabel
          ? getComputedStyle(watcherLabel).display !== 'none' && watcherLabel.getBoundingClientRect().width > 0
          : Boolean(watcher && watcher.getBoundingClientRect().width > 80),
        suffixVisible: watcherSuffix
          ? getComputedStyle(watcherSuffix).display !== 'none' && watcherSuffix.getBoundingClientRect().width > 0
          : false,
      },
      viewParts: {
        avatarsWidth: viewAvatars ? viewAvatars.getBoundingClientRect().width : 0,
        chevronWidth: viewChevron ? viewChevron.getBoundingClientRect().width : 0,
        labelVisible: viewLabel
          ? getComputedStyle(viewLabel).display !== 'none' && viewLabel.getBoundingClientRect().width > 0
          : false,
      },
    };
  });
}

function assertNonOverlappingReadingOrder(ordered, contextName) {
  for (let i = 0; i < ordered.length; i += 1) {
    const [nameA, boxA] = ordered[i];
    for (let j = i + 1; j < ordered.length; j += 1) {
      const [nameB, boxB] = ordered[j];
      const overlapsHorizontally = boxA.left < boxB.right - 0.5 && boxB.left < boxA.right - 0.5;
      const overlapsVertically = boxA.top < boxB.bottom - 0.5 && boxB.top < boxA.bottom - 0.5;
      assert.equal(
        overlapsHorizontally && overlapsVertically,
        false,
        `${contextName}: ${nameA} (${JSON.stringify(boxA)}) must not overlap ${nameB} (${JSON.stringify(boxB)})`,
      );
      if (j === i + 1) {
        const wrappedToNextRow = boxB.top >= boxA.bottom - 1;
        assert.ok(
          wrappedToNextRow || boxA.right <= boxB.left + 0.5,
          `${contextName}: ${nameA} (right=${boxA.right.toFixed(1)}, bottom=${boxA.bottom.toFixed(1)}) must precede ${nameB} (left=${boxB.left.toFixed(1)}, top=${boxB.top.toFixed(1)})`,
        );
      }
    }
  }
}

test('title, watcher chip and view switcher never overlap and keep a readable title across all home widths', async (t) => {
  const evidenceDir = process.env.F335_HEADER_EVIDENCE_DIR;
  if (evidenceDir) mkdirSync(evidenceDir, { recursive: true });

  const context = await browser.newContext({ deviceScaleFactor: 2 });
  try {
    const pausedTime = Date.now() + 2 * 3600_000;
    const scenarios = [
      // You's exact screenshot layout: 1440 window with WorldRail (52) + Sidebar (300) + Workspace (~398) -> ~690px header
      {
        name: 'split-690-en',
        viewport: { width: 1440, height: 900 },
        sidebar: true,
        rail: true,
        workspace: 398,
        language: 'en',
        theme: 'light',
        running: false,
        watcherState: makeWatcherSnapshot({ reviewing: true }),
        expectedTip: [/守望猫.*砚砚/, /查看中/],
        compact: true,
        minTitleWidth: 160,
      },
      {
        name: 'split-690-zh-panel-running',
        viewport: { width: 1440, height: 900 },
        sidebar: true,
        rail: true,
        workspace: 398,
        language: 'zh',
        theme: 'light',
        running: true,
        watcherState: makeWatcherSnapshot({
          reviewing: false,
          pausedUntil: pausedTime,
          panelMembers: ['opus55', 'codex-astra', 'gemini-carbon'],
        }),
        expectedTip: [/守望猫 · 3 只（宪宪、砚砚、烁烁）/, /已暂停至/],
        compact: true,
        minTitleWidth: 130,
      },
      // 1280 laptop split with Workspace (360) -> 568px header
      {
        name: 'split-568-zh-dark',
        viewport: { width: 1280, height: 800 },
        sidebar: true,
        rail: true,
        workspace: 360,
        language: 'zh',
        theme: 'dark',
        running: false,
        watcherState: makeWatcherSnapshot({ reviewing: true }),
        expectedTip: [/守望猫.*砚砚/, /查看中/],
        compact: true,
        minTitleWidth: 140,
      },
      // Studio / Artwork 400px chat column (DESIGN.md: 作品模式聊天栏 400)
      {
        name: 'studio-400-zh',
        viewport: { width: 1440, height: 900 },
        sidebar: false,
        rail: true,
        workspace: 988,
        language: 'zh',
        theme: 'light',
        running: false,
        watcherState: makeWatcherSnapshot({ reviewing: false }),
        expectedTip: [/守望猫.*砚砚/],
        compact: true,
        minTitleWidth: 88,
      },
      // 390px mobile (no rail/sidebar)
      {
        name: 'mobile-390-en',
        viewport: { width: 390, height: 844 },
        sidebar: false,
        rail: false,
        workspace: 0,
        language: 'en',
        theme: 'light',
        running: false,
        watcherState: makeWatcherSnapshot({ reviewing: true }),
        expectedTip: [/守望猫.*砚砚/, /查看中/],
        compact: true,
        minTitleWidth: 80,
      },
      // 360px compact mobile
      {
        name: 'mobile-360-zh',
        viewport: { width: 360, height: 800 },
        sidebar: false,
        rail: false,
        workspace: 0,
        language: 'zh',
        theme: 'light',
        running: false,
        watcherState: makeWatcherSnapshot({ reviewing: true }),
        expectedTip: [/守望猫.*砚砚/, /查看中/],
        compact: true,
        minTitleWidth: 56,
      },
      // Wide 1440 full chat (1440 - 52 - 300 = 1088px header)
      {
        name: 'wide-1088-zh',
        viewport: { width: 1440, height: 900 },
        sidebar: true,
        rail: true,
        workspace: 0,
        language: 'zh',
        theme: 'light',
        running: false,
        watcherState: makeWatcherSnapshot({ reviewing: true }),
        expectedTip: [],
        compact: false,
        minTitleWidth: 240,
      },
    ];

    for (const scenario of scenarios) {
      await t.test(scenario.name, async () => {
        const session = await openHeaderPage(context, scenario);
        const { page, errors } = session;
        try {
          await page.evaluate((theme) => window.__f335Header.theme(theme), scenario.theme);
          await page.evaluate(() => window.__f335Header.applied());
          if (scenario.running) {
            await page.evaluate(() => window.__f335Header.setRunning(true));
            await page.getByTestId('thread-title-menu-toggle').waitFor();
          }

          const boxes = await measureHeaderBoxes(page);
          assert.ok(boxes.header, `${scenario.name}: header exists`);
          assert.ok(
            boxes.header.scrollWidth <= boxes.header.clientWidth + 1,
            `${scenario.name}: header must not overflow horizontally (${boxes.header.scrollWidth} > ${boxes.header.clientWidth})`,
          );

          const ordered = [
            ['title', boxes.title],
            ['watcher', boxes.watcher],
            ['viewToggle', boxes.viewToggle],
            ['settings', boxes.settings],
            ['search', boxes.search],
            ['works', boxes.works],
            ['tasks', boxes.tasks],
            ['workspace', boxes.workspace],
          ];
          for (const [label, box] of ordered) {
            assert.ok(
              box && box.width > 0 && box.height > 0,
              `${scenario.name}: ${label} is visible (${JSON.stringify(box)})`,
            );
            assert.ok(
              box.left >= boxes.header.left - 0.5 && box.right <= boxes.header.right + 0.5,
              `${scenario.name}: ${label} stays inside header bounds`,
            );
          }
          assert.ok(
            boxes.title.width >= scenario.minTitleWidth,
            `${scenario.name}: title keeps readable width >= ${scenario.minTitleWidth}px (got ${boxes.title.width}px)`,
          );

          assertNonOverlappingReadingOrder(ordered, scenario.name);

          if (evidenceDir) {
            const headerClip = await page.locator('[data-shell-header="v2"]').boundingBox();
            if (headerClip) {
              await page.screenshot({
                path: path.join(evidenceDir, `${scenario.name}-header.png`),
                clip: {
                  x: Math.max(0, headerClip.x - 8),
                  y: Math.max(0, headerClip.y),
                  width: Math.min(scenario.viewport.width - Math.max(0, headerClip.x - 8), headerClip.width + 16),
                  height: Math.min(scenario.viewport.height, 140),
                },
              });
            }
            await page.screenshot({ path: path.join(evidenceDir, `${scenario.name}-full.png`) });
          }

          if (scenario.compact) {
            assert.ok(boxes.watcherParts.avatarWidth > 0, `${scenario.name}: compact watcher shows avatar`);
            assert.ok(boxes.watcherParts.dotWidth > 0, `${scenario.name}: compact watcher shows status dot`);
            assert.equal(boxes.watcherParts.labelVisible, false, `${scenario.name}: compact watcher hides inline text`);
            assert.equal(
              boxes.watcherParts.suffixVisible,
              false,
              `${scenario.name}: compact watcher hides inline suffix`,
            );

            assert.ok(boxes.viewParts.avatarsWidth > 0, `${scenario.name}: compact view toggle shows avatar`);
            assert.ok(boxes.viewParts.chevronWidth > 0, `${scenario.name}: compact view toggle shows chevron`);
            assert.equal(
              boxes.viewParts.labelVisible,
              false,
              `${scenario.name}: compact view toggle hides inline label`,
            );

            await page.getByTestId('watcher-chip').hover();
            const watcherTip = page.getByTestId('app-tooltip');
            await watcherTip.waitFor();
            const tipText = await watcherTip.innerText();
            for (const pattern of scenario.expectedTip) {
              assert.match(tipText, pattern);
            }
            if (evidenceDir && scenario.name === 'split-690-en') {
              const headerClip = await page.locator('[data-shell-header="v2"]').boundingBox();
              if (headerClip) {
                await page.screenshot({
                  path: path.join(evidenceDir, `${scenario.name}-watcher-tooltip.png`),
                  clip: {
                    x: Math.max(0, headerClip.x - 8),
                    y: Math.max(0, headerClip.y),
                    width: Math.min(scenario.viewport.width - Math.max(0, headerClip.x - 8), headerClip.width + 16),
                    height: 120,
                  },
                });
              }
            }
            await page.mouse.move(0, 0);

            // Hovering compact view toggle shows current view tooltip, and clicking opens menu
            await page.getByTestId('conversation-view-menu-toggle').hover();
            const viewTip = page.getByTestId('app-tooltip');
            await viewTip.waitFor();
            assert.match(await viewTip.innerText(), scenario.language === 'en' ? /Group chat/ : /群聊/);
            await page.mouse.move(0, 0);
          } else {
            assert.equal(boxes.watcherParts.labelVisible, true, `${scenario.name}: wide watcher shows inline label`);
            assert.equal(boxes.viewParts.labelVisible, true, `${scenario.name}: wide view toggle shows inline label`);
          }

          if (scenario.running) {
            await page.getByTestId('thread-title-menu-toggle').click();
            const menu = page.getByTestId('thread-title-menu');
            await menu.waitFor();
            const menuBox = await menu.boundingBox();
            assert.ok(menuBox && menuBox.height >= 24, `${scenario.name}: title reset menu renders unclipped`);
            await page.keyboard.press('Escape');
          }

          assert.deepEqual(errors, []);
        } finally {
          await page.close();
        }
      });
    }
  } finally {
    await context.close();
  }
});

const PANEL_IDS = RICH_ROSTER.map(({ id }) => id);

test('narrow and wide headers with simultaneous execution, daemon indicator and watcher panel stay readable and non-overlapping', async (t) => {
  const evidenceDir = process.env.F335_HEADER_EVIDENCE_DIR;
  if (evidenceDir) mkdirSync(evidenceDir, { recursive: true });

  const context = await browser.newContext({ deviceScaleFactor: 2 });
  try {
    const cases = [
      {
        label: 'pane-690',
        viewport: { width: 1440, height: 850 },
        rail: false,
        workspace: 1440 - 690,
        daemon: false,
        minTitle: 120,
      },
      {
        label: 'mobile-rail-390-pane-338',
        viewport: { width: 390, height: 844 },
        rail: true,
        workspace: 0,
        daemon: true,
        minTitle: 64,
      },
      {
        label: 'mobile-rail-360-pane-308',
        viewport: { width: 360, height: 800 },
        rail: true,
        workspace: 0,
        daemon: true,
        minTitle: 56,
      },
      {
        label: 'pane-360-daemon',
        viewport: { width: 1440, height: 850 },
        rail: false,
        workspace: 1440 - 360,
        daemon: true,
        minTitle: 64,
      },
      {
        label: 'pane-320',
        viewport: { width: 1440, height: 850 },
        rail: false,
        workspace: 1440 - 320,
        daemon: false,
        minTitle: 64,
      },
      {
        label: 'pane-268',
        viewport: { width: 1440, height: 850 },
        rail: false,
        workspace: 1440 - 268,
        daemon: true,
        minTitle: 48,
      },
      {
        label: 'wide-921-daemon',
        viewport: { width: 1440, height: 850 },
        rail: false,
        workspace: 1440 - 921,
        daemon: true,
        minTitle: 128,
      },
    ];

    for (const item of cases) {
      await t.test(item.label, async () => {
        const { page, errors } = await openHeaderPage(context, {
          viewport: item.viewport,
          rail: item.rail,
          sidebar: false,
          workspace: item.workspace,
          language: 'zh',
          daemon: item.daemon,
          watcherState: makeWatcherSnapshot({ panelMembers: PANEL_IDS }),
        });
        try {
          await page.evaluate(() => window.__f335Header.setRunning(true));
          await page.getByTestId('thread-title-menu-toggle').waitFor();
          if (item.daemon) await page.locator('.shell-daemon-indicator').waitFor();

          const boxes = await measureHeaderBoxes(page);
          const details = await page.evaluate(() => {
            const header = document.querySelector('[data-shell-header="v2"]');
            const title = header.querySelector('.shell-thread-indicator');
            const watcher = header.querySelector('.w-chip');
            const view = header.querySelector('[data-testid="conversation-view-menu-toggle"]');
            const expand = header.querySelector('[data-testid="header-sidebar-expand"]');
            const reset = header.querySelector('[data-testid="thread-title-menu-toggle"]');
            const daemonEl = header.querySelector('.shell-daemon-indicator');
            const rect = (el) => {
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
            };
            const point = (el) => {
              const { x, y, width, height } = el.getBoundingClientRect();
              return document.elementFromPoint(x + width / 2, y + height / 2)?.closest('button, [role=status]') === el;
            };
            return {
              titleMin: Number.parseFloat(getComputedStyle(title).minWidth),
              watcherShrink: getComputedStyle(watcher).flexShrink,
              watcherOverView: Number(
                (watcher.getBoundingClientRect().right - view.getBoundingClientRect().left).toFixed(2),
              ),
              viewCenterClickable: point(view),
              watcherCenterClickable: point(watcher),
              expand: rect(expand),
              reset: rect(reset),
              daemon: rect(daemonEl),
            };
          });

          if (evidenceDir) {
            const headerClip = await page.locator('[data-shell-header="v2"]').boundingBox();
            if (headerClip) {
              await page.screenshot({
                path: path.join(evidenceDir, `running-${item.label}.png`),
                clip: {
                  x: Math.max(0, headerClip.x),
                  y: Math.max(0, headerClip.y),
                  width: Math.min(item.viewport.width - Math.max(0, headerClip.x), headerClip.width),
                  height: Math.min(item.viewport.height, Math.ceil(headerClip.height + 16)),
                },
              });
            }
          }

          assert.ok(
            boxes.header.scrollWidth <= boxes.header.clientWidth + 1,
            `${item.label}: header must not overflow horizontally`,
          );
          assert.ok(
            details.watcherOverView <= 0.5,
            `${item.label}: watcher and switcher must not overlap (got ${details.watcherOverView}px)`,
          );
          assert.equal(details.viewCenterClickable, true, `${item.label}: view switcher center stays clickable`);
          assert.equal(details.watcherCenterClickable, true, `${item.label}: watcher chip center stays clickable`);
          assert.ok(
            boxes.title?.width >= item.minTitle,
            `${item.label}: title needs >= ${item.minTitle}px (got ${boxes.title?.width}px)`,
          );

          const ordered = [
            ...(details.expand ? [['expand', details.expand]] : []),
            ['title', boxes.title],
            ['reset', details.reset],
            ...(details.daemon ? [['daemon', details.daemon]] : []),
            ['watcher', boxes.watcher],
            ['viewToggle', boxes.viewToggle],
            ['settings', boxes.settings],
            ['search', boxes.search],
            ['works', boxes.works],
            ['tasks', boxes.tasks],
            ['workspace', boxes.workspace],
          ];
          for (const [label, box] of ordered) {
            assert.ok(box && box.width > 0 && box.height > 0, `${item.label}: ${label} is visible`);
            assert.ok(
              box.left >= boxes.header.left - 0.5 && box.right <= boxes.header.right + 0.5,
              `${item.label}: ${label} stays inside header bounds`,
            );
          }
          assertNonOverlappingReadingOrder(ordered, item.label);

          if (item.label === 'wide-921-daemon') {
            assert.ok(
              details.titleMin >= 120,
              `wide-921-daemon: wide title floor must apply (got ${details.titleMin}px)`,
            );
            assert.equal(details.watcherShrink, '1', 'wide-921-daemon: wide watcher chip must allow flex-shrink');
          }
          assert.deepEqual(errors, []);
        } finally {
          await page.close();
        }
      });
    }
  } finally {
    await context.close();
  }
});

test('keyboard focus reaches compact watcher status and reveals its tooltip', async () => {
  const context = await browser.newContext();
  try {
    const { page } = await openHeaderPage(context, {
      viewport: { width: 390, height: 844 },
      rail: true,
      sidebar: false,
      watcherState: makeWatcherSnapshot({ panelMembers: PANEL_IDS, labelMuted: true }),
    });
    await page.getByTestId('header-sidebar-expand').focus();
    let watcherWasFocused = false;
    for (let index = 0; index < 9; index += 1) {
      await page.keyboard.press('Tab');
      const inWatcher = await page.evaluate(() =>
        Boolean(document.activeElement?.closest('[data-testid="watcher-chip"]')),
      );
      if (inWatcher) {
        watcherWasFocused = true;
        const tip = page.getByRole('tooltip');
        await tip.waitFor();
        const tipText = await tip.innerText();
        assert.match(tipText, /守望猫 · 3 只（宪宪、砚砚、烁烁）/);
        assert.match(tipText, /免打扰/);
        await page.keyboard.press('Escape');
        break;
      }
    }
    assert.ok(watcherWasFocused, 'keyboard-only users need a way to read member names and mute/pause status');
  } finally {
    await context.close();
  }
});

test('five-member roster and pause reason wrap cleanly inside 360px and 320px viewports', async (t) => {
  const fiveMemberRoster = [
    { ...RICH_ROSTER[0], nickname: '负责复杂工程的缅因猫砚砚' },
    { ...RICH_ROSTER[1], nickname: '负责创作和总设计的布偶猫宪宪' },
    { ...RICH_ROSTER[2], nickname: '负责界面建模的暹罗猫烁烁' },
    { ...RICH_ROSTER[0], id: 'codex62-sol', nickname: '后端实现和排障的小太阳砚砚' },
    { ...RICH_ROSTER[1], id: 'gemini-neon', nickname: '画面和代码都能做的奶盖烁烁' },
  ];
  const context = await browser.newContext();
  try {
    for (const width of [360, 320]) {
      await t.test(`${width}px viewport`, async () => {
        const { page } = await openHeaderPage(context, {
          viewport: { width, height: 800 },
          rail: false,
          sidebar: false,
          roster: fiveMemberRoster,
          watcherState: makeWatcherSnapshot({
            panelMembers: fiveMemberRoster.map(({ id }) => id),
            pausedUntil: Date.now() + 7200000,
          }),
        });
        try {
          await page.getByTestId('watcher-chip').hover();
          const tip = page.getByRole('tooltip');
          await tip.waitFor();
          const geometry = await tip.evaluate((element) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            return {
              textLeft: range.getBoundingClientRect().left,
              textRight: range.getBoundingClientRect().right,
              boxLeft: element.getBoundingClientRect().left,
              boxRight: element.getBoundingClientRect().right,
              viewportWidth: window.innerWidth,
            };
          });
          assert.ok(
            geometry.boxLeft >= 2 && geometry.boxRight <= geometry.viewportWidth - 2,
            'tooltip box stays in viewport',
          );
          assert.ok(
            geometry.textLeft >= 2 && geometry.textRight <= geometry.viewportWidth - 2,
            'full tooltip text stays visible',
          );
          assert.match(await tip.innerText(), /画面和代码都能做的奶盖烁烁/);
          assert.match(await tip.innerText(), /已暂停至/);
        } finally {
          await page.close();
        }
      });
    }
  } finally {
    await context.close();
  }
});

test('physical touch mobile 320px and classic presentation keep readable controls without overlap', async () => {
  const evidenceDir = process.env.F335_HEADER_EVIDENCE_DIR;
  const context = await browser.newContext({ isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const { page } = await openHeaderPage(context, {
      viewport: { width: 320, height: 800 },
      rail: false,
      sidebar: false,
      watcherState: makeWatcherSnapshot({
        reviewing: false,
        pausedUntil: Date.now() + 7200000,
        panelMembers: PANEL_IDS,
      }),
    });
    await page.evaluate(() => window.__f335Header.setRunning(true));
    await page.getByTestId('thread-title-menu-toggle').waitFor();
    const boxes = await measureHeaderBoxes(page);
    if (evidenceDir) {
      await page.screenshot({
        path: path.join(evidenceDir, 'touch-mobile-320.png'),
        clip: { x: 0, y: 0, width: 320, height: 104 },
      });
    }
    assert.ok(boxes.title.width >= 64, `320px touch mobile title stays readable (got ${boxes.title.width}px)`);
    assert.ok(
      boxes.watcher.right <= boxes.viewToggle.left + 0.5,
      '320px touch mobile watcher and switcher must not overlap',
    );

    await page.setViewportSize({ width: 1088, height: 800 });
    await page.evaluate(() => window.__f335Header.presentation('classic'));
    await page.locator('[data-shell-header="v2"]').waitFor({ state: 'detached' });
    const classicTitle = page.getByTestId('thread-indicator').getByRole('button', { name: LONG_TITLE });
    await classicTitle.waitFor();
    assert.ok((await classicTitle.boundingBox()).width > 32);
    const classicWatcher = page.getByTestId('watcher-chip');
    assert.match(await classicWatcher.innerText(), /守望猫 · 3 只\s+已暂停至/);
    assert.equal(
      await page.getByTestId('thread-title-menu-toggle').count(),
      0,
      'classic keeps its existing menu behavior',
    );
    assert.equal(
      await page.getByTestId('conversation-view-menu-toggle').count(),
      0,
      'classic retains its existing controls',
    );
  } finally {
    await context.close();
  }
});

test('continuous pane resize from 143px through 1088px keeps readable title and zero control overlap', async () => {
  const evidenceDir = process.env.F335_HEADER_EVIDENCE_DIR;
  if (evidenceDir) mkdirSync(evidenceDir, { recursive: true });

  const extendedRoster = [
    ...RICH_ROSTER,
    { ...RICH_ROSTER[0], id: 'codex62-sol', nickname: '小太阳' },
    { ...RICH_ROSTER[2], id: 'gemini-neon', nickname: '奶盖' },
  ];
  const widths = [
    143, 200, 259, 260, 260.5, 261, 263, 266, 268, 280, 308, 338, 394, 395, 396, 400, 420, 421, 470, 479, 480, 480.5,
    481, 488, 496, 512, 538, 560, 561, 568, 600, 601, 620, 620.5, 621, 660, 661, 690, 720, 721, 920, 920.5, 921, 1060,
    1061, 1088,
  ];
  const scenarios = [
    { mode: 'idle-default', count: 0, running: false, daemon: false, worksTotal: 3 },
    { mode: 'idle-774-works', count: 0, running: false, daemon: false, worksTotal: 774 },
    { mode: 'active-3-no-daemon', count: 3, running: true, daemon: false, worksTotal: 3 },
    { mode: 'active-3-daemon', count: 3, running: true, daemon: true, worksTotal: 3 },
    { mode: 'active-5-no-daemon', count: 5, running: true, daemon: false, worksTotal: 3 },
    { mode: 'active-5-daemon', count: 5, running: true, daemon: true, worksTotal: 3 },
  ];
  const failures = [];
  const context = await browser.newContext({ deviceScaleFactor: 2 });
  try {
    for (const { mode, count, running, daemon, worksTotal } of scenarios) {
      const roster = count > 0 ? extendedRoster.slice(0, count) : RICH_ROSTER;
      const watcherState =
        count > 0
          ? makeWatcherSnapshot({ panelMembers: roster.map(({ id }) => id) })
          : { ...makeWatcherSnapshot(), enabled: false };
      const { page, errors } = await openHeaderPage(context, {
        viewport: { width: 1440, height: 850 },
        sidebar: false,
        rail: true,
        language: 'zh',
        daemon,
        roster,
        worksTotal,
        watcherState,
      });
      try {
        if (running) {
          await page.evaluate(() => window.__f335Header.setRunning(true));
          await page.getByTestId('thread-title-menu-toggle').waitFor();
        }
        if (daemon) await page.locator('.shell-daemon-indicator').waitFor();

        for (const width of widths) {
          await page.evaluate((value) => window.__f335Header.setPaneWidth(value), width);
          await page.waitForFunction((value) => {
            const el = document.querySelector('[data-shell-header="v2"]');
            return Boolean(el) && Math.abs(el.getBoundingClientRect().width - value) < 0.2;
          }, width);
          const snap = await page.evaluate(() => {
            const header = document.querySelector('[data-shell-header="v2"]');
            const rect = (el) => {
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
            };
            const ordered = [
              ['expand', rect(header.querySelector('[data-testid="header-sidebar-expand"]'))],
              ['title', rect(header.querySelector('[data-testid="thread-indicator"] button, .truncate.cursor-text'))],
              ['reset', rect(header.querySelector('[data-testid="thread-title-menu-toggle"]'))],
              ['daemon', rect(header.querySelector('.shell-daemon-indicator'))],
              ['watcher', rect(header.querySelector('[data-testid="watcher-chip"]'))],
              ['viewToggle', rect(header.querySelector('[data-testid="conversation-view-menu-toggle"]'))],
              ['settings', rect(header.querySelector('[data-testid="thread-settings-toggle"]'))],
              ['search', rect(header.querySelector('[data-testid="message-search-entry"]'))],
              ['works', rect(header.querySelector('[data-testid="header-works"]'))],
              ['tasks', rect(header.querySelector('[data-testid="header-tasks"]'))],
              ['workspace', rect(header.querySelector('[data-testid="workspace-panel-toggle"]'))],
            ].filter(([, box]) => Boolean(box));
            return {
              header: { ...rect(header), scrollWidth: header.scrollWidth, clientWidth: header.clientWidth },
              ordered,
            };
          });

          const minTitle = width <= 260 ? 36 : 48;
          const titleBox = snap.ordered.find(([name]) => name === 'title')?.[1];
          const outOfBounds = Math.max(0, snap.header.scrollWidth - snap.header.clientWidth);
          let collision = null;
          for (let i = 0; i < snap.ordered.length; i += 1) {
            const [nameA, boxA] = snap.ordered[i];
            const escapesBounds = [boxA.left < snap.header.left - 0.5, boxA.right > snap.header.right + 0.5].some(
              Boolean,
            );
            if (escapesBounds) {
              collision = `${nameA}-escapes-header`;
              break;
            }
            for (let j = i + 1; j < snap.ordered.length; j += 1) {
              const [nameB, boxB] = snap.ordered[j];
              const hitX = boxA.left < boxB.right - 0.5 && boxB.left < boxA.right - 0.5;
              const hitY = boxA.top < boxB.bottom - 0.5 && boxB.top < boxA.bottom - 0.5;
              if (hitX && hitY) {
                collision = `${nameA}-overlaps-${nameB}`;
                break;
              }
              if (j === i + 1 && boxB.top < boxA.bottom - 1 && boxA.right > boxB.left + 0.5) {
                collision = `${nameA}-out-of-order-${nameB}`;
                break;
              }
            }
            if (collision) break;
          }

          const titleWidth = titleBox ? Number(titleBox.width.toFixed(2)) : 0;
          const failedChecks = [titleWidth < minTitle, outOfBounds > 1, Boolean(collision)].some(Boolean);
          if (failedChecks) {
            failures.push({
              mode,
              width,
              titleWidth,
              outOfBounds: Number(outOfBounds.toFixed(2)),
              collision,
            });
          }

          if (evidenceDir && mode === 'idle-default' && [260, 261, 268, 308].includes(width)) {
            await page.screenshot({
              path: path.join(evidenceDir, `sweep-idle-${width}.png`),
              clip: {
                x: snap.header.left,
                y: snap.header.top,
                width: Math.min(1440 - snap.header.left, Math.ceil(snap.header.width)),
                height: Math.ceil(snap.header.height + 12),
              },
            });
          }
          if (evidenceDir && mode === 'idle-774-works' && [261, 268, 308].includes(width)) {
            await page.screenshot({
              path: path.join(evidenceDir, `sweep-idle774-${width}.png`),
              clip: {
                x: snap.header.left,
                y: snap.header.top,
                width: Math.min(1440 - snap.header.left, Math.ceil(snap.header.width)),
                height: Math.ceil(snap.header.height + 12),
              },
            });
          }
          if (evidenceDir && mode === 'active-5-daemon' && [143, 480, 481, 621, 690].includes(width)) {
            await page.screenshot({
              path: path.join(evidenceDir, `sweep-${width}-five-daemon.png`),
              clip: {
                x: snap.header.left,
                y: snap.header.top,
                width: Math.min(1440 - snap.header.left, Math.ceil(snap.header.width)),
                height: Math.ceil(snap.header.height + 12),
              },
            });
          }
        }
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    }
  } finally {
    await context.close();
  }
  assert.deepEqual(failures, [], `continuous resize failures: ${JSON.stringify(failures.slice(0, 12))}`);
});

test('running reset menu command stays clickable when narrow header wraps into multiple rows', async () => {
  const context = await browser.newContext();
  try {
    const { page } = await openHeaderPage(context, {
      viewport: { width: 360, height: 800 },
      sidebar: false,
      rail: true,
      daemon: true,
      watcherState: makeWatcherSnapshot({ panelMembers: PANEL_IDS }),
    });
    await page.evaluate(() => window.__f335Header.setRunning(true));
    await page.getByTestId('thread-title-menu-toggle').click();
    const menu = page.getByTestId('thread-title-menu');
    await menu.waitFor();
    const isReachable = await menu
      .locator('button')
      .first()
      .evaluate((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return document.elementFromPoint(x + width / 2, y + height / 2)?.closest('button') === element;
      });
    assert.equal(isReachable, true, 'wrapped actions do not cover the run menu command');
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
  } finally {
    await context.close();
  }
});
