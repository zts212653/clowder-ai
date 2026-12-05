import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { findFreePort, stopServer, waitForPage } from './_harness.mjs';
import { trajectoryFixture } from './f295-trajectory-fixture.mjs';
import { runWorkGroupsJourney } from './f295-work-groups.journey.mjs';
import { ensureWorkspaceOpen } from './f307-workspace-open.mjs';
import { runF322BExecutionLocationJourney } from './f322-b-execution-location.journey.mjs';
import { runHappeningProjectsJourney } from './happening-projects.journey.mjs';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NEXT_BIN = path.resolve(WEB_ROOT, '../../node_modules/next/dist/bin/next');
const PRODUCTION_BUILD_ID_PATH = path.join(WEB_ROOT, '.next', 'BUILD_ID');
const THREAD_ID = 'thread-f295-parallel';
const HOST_THREAD_ID = 'thread-f295-host';

async function readProductionBuildId() {
  if (!existsSync(PRODUCTION_BUILD_ID_PATH)) return null;
  return readFile(PRODUCTION_BUILD_ID_PATH, 'utf8');
}

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

const FIXED_API_FIXTURES = new Map([
  ['/api/session', { userId: 'f295-parallel-user', csrfToken: 'fixture-only' }],
  ['/api/health', { status: 'ok' }],
  ['/api/ready', { status: 'ok' }],
  [
    '/api/cats',
    {
      cats: [
        {
          id: 'codex-sol',
          displayName: '小太阳·砚砚',
          color: { primary: 'var(--color-codex-primary)', secondary: 'var(--color-codex-bg)' },
          mentionPatterns: ['@codex-sol'],
          carrier: 'cli',
          clientId: 'openai',
          defaultModel: 'gpt-5.6-sol',
          avatar: '',
          roleDescription: '',
          personality: '',
          roster: { available: true },
        },
      ],
    },
  ],
  ['/api/config/cat-order', { catOrder: ['codex-sol'] }],
  ['/api/plugin-manager/plugins', { plugins: [] }],
  ['/api/accounts', { providers: [] }],
  ['/api/config/quota-pin', { pinned: false, selectedAccountRefs: null }],
  ['/api/config/onboarding', { completed: true }],
  ['/api/config/onboarding/entry', { show: false }],
  ['/api/config', { ui: { bubbleDefaults: { thinking: 'collapsed', cliOutput: 'collapsed' } } }],
  ['/api/config/thread-attention', { open: {}, collapsedPeek: {} }],
  ['/api/config/conversation-view', { stored: null, effective: { mode: 'group' }, source: 'product' }],
  [
    '/api/concierge/work/decisions',
    {
      status: 'available',
      items: [],
      totalCount: 0,
      attentionCount: 0,
      page: { offset: 0, limit: 20, hasMore: false },
    },
  ],
  ['/api/concierge/confirmations', { confirmations: [] }],
  ['/api/memory/recall', { records: [], hasMore: false, nextCursor: null }],
  ['/api/services', { items: [] }],
  ['/api/labels', []],
  ['/api/messages', { messages: [], hasMore: false }],
  ['/api/tasks', { tasks: [] }],
  ['/api/bootcamp/threads', { threads: [] }],
  [
    '/api/threads',
    { threads: [THREAD_ID, HOST_THREAD_ID].map((id) => ({ id, title: id, projectPath: '/project/cat-cafe' })) },
  ],
  [`/api/threads/${THREAD_ID}`, { id: THREAD_ID, title: 'Parallel sampling', projectPath: '/project/cat-cafe' }],
  [`/api/threads/${HOST_THREAD_ID}`, { id: HOST_THREAD_ID, title: 'Host chat', projectPath: '/project/cat-cafe' }],
]);

function fixtureForApi(url) {
  const fixed = FIXED_API_FIXTURES.get(url.pathname);
  if (fixed) return fixed;
  if (url.pathname.endsWith('/task-progress')) return { taskProgress: {} };
  if (url.pathname.endsWith('/queue')) return { queue: [], paused: false, activeInvocations: [] };
  if (url.pathname.endsWith('/freshness-closures')) return { closures: [], supplements: [] };
  if (url.pathname.endsWith('/executions/active')) return { projectPath: 'default', executions: [] };
  if (url.pathname.endsWith('/invocations')) return { total: 0, invocations: [] };
  if (url.pathname === '/api/workspace/worktrees') return { worktrees: [] };
  if (url.pathname === '/api/workspace/tree') return { tree: [] };
  if (url.pathname === '/api/workspace/search') return { results: [] };
  if (url.pathname === '/api/preview/status') return { available: false, gatewayPort: 0 };
  if (url.pathname.startsWith('/api/accounts/') && url.pathname.endsWith('/members')) return { members: [] };
  if (url.pathname === `/api/threads/${THREAD_ID}/artifacts`) return { threadId: THREAD_ID, artifacts: [] };
  if (url.pathname === '/api/config/console-themes') return { themes: { active: 'pkg:default', customs: [] } };
  if (url.pathname === '/api/console-themes/packages') return { packages: themePackagesFixture };
  if (url.pathname.startsWith('/api/console-themes/packages/')) {
    const pkg = themePackageDataFixture.get(url.pathname.split('/').at(-1));
    if (pkg) return pkg;
  }
  if (url.pathname === '/api/config/chat-background') return { threads: {} };
  if (url.pathname === '/api/config/chat-background/images') return { images: [] };
  if (url.pathname === '/api/plugin-ui') return { entries: [] };
  if (url.pathname === '/api/plugin-manager/addressed-targets') return { targets: [], knownTargets: [] };
  return {};
}

let server;
let browser;
let baseUrl;
let productionBuildId;
let testDistDirPath;
let testTsconfigPath;
let themePackagesFixture = [];
let themePackageDataFixture = new Map();

before(async () => {
  const { listPackages, readPackage, themeRoots } = await import(
    '../../../api/dist/domains/console-themes/packages.js'
  );
  const sync = spawnSync(process.execPath, [path.resolve(WEB_ROOT, 'scripts/sync-vendor-assets.mjs')], {
    cwd: WEB_ROOT,
    encoding: 'utf8',
  });
  assert.equal(sync.status, 0, `vendor token sync failed:\n${sync.stdout}\n${sync.stderr}`);
  productionBuildId = await readProductionBuildId();
  testDistDirPath = await mkdtemp(path.join(WEB_ROOT, '.next-test-f295-parallel-'));
  const themes = themeRoots(testDistDirPath, path.join(WEB_ROOT, 'public/pdl/themes'));
  themePackagesFixture = await listPackages(themes);
  themePackageDataFixture = new Map(
    await Promise.all(['default', 'v2'].map(async (id) => [id, await readPackage(themes, id)])),
  );
  const testDistDir = path.basename(testDistDirPath);
  testTsconfigPath = path.join(WEB_ROOT, `tsconfig.${testDistDir.slice(1)}.json`);
  await writeFile(
    testTsconfigPath,
    `${JSON.stringify(
      {
        extends: './tsconfig.json',
        compilerOptions: { noEmit: true },
        include: ['next-env.d.ts', '**/*.ts', '**/*.tsx', `${testDistDir}/types/**/*.ts`],
        exclude: ['node_modules'],
      },
      null,
      2,
    )}\n`,
  );
  const port = await findFreePort();
  const output = [];
  server = spawn(process.execPath, [NEXT_BIN, 'dev', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: WEB_ROOT,
    env: {
      ...process.env,
      NEXT_PUBLIC_API_URL: `http://127.0.0.1:${port}`,
      API_SERVER_PORT: '',
      CAT_CAFE_DEPLOYMENT_ID: 'feature-test',
      CAT_CAFE_WEB_TEST_DIST_DIR: testDistDir,
      CAT_CAFE_WEB_TEST_TSCONFIG: path.basename(testTsconfigPath),
      NEXT_TELEMETRY_DISABLED: '1',
      NODE_ENV: 'development',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (chunk) => output.push(chunk.toString()));
  server.stderr.on('data', (chunk) => output.push(chunk.toString()));
  baseUrl = `http://127.0.0.1:${port}/thread/${THREAD_ID}`;
  await waitForPage(baseUrl, server, output);
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  if (browser) await browser.close();
  if (server) await stopServer(server);
  if (testDistDirPath) await rm(testDistDirPath, { recursive: true, force: true });
  if (testTsconfigPath) await rm(testTsconfigPath, { force: true });
  if (productionBuildId !== null) {
    assert.equal(
      await readProductionBuildId(),
      productionBuildId,
      'F295 Next dev must preserve the production .next/BUILD_ID artifact',
    );
  }
});

for (const theme of ['default', 'v2']) {
  test(`preparation exposes a clickable exact Stop in ${theme}`, { timeout: 90_000 }, async () => {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const executionId = 'preparing-parent';
    const catId = 'codex-sol';
    const cancelPath = `/api/threads/${THREAD_ID}/executions/live/${executionId}/cancel`;
    let stopped = false;
    try {
      if (theme === 'v2') {
        await context.addInitScript(() => localStorage.setItem('cat-cafe:shell-presentation', 'v2'));
      }
      const page = await context.newPage();
      await page.route('**/api/**', async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/api/config/console-themes') {
          return json(route, { themes: { active: `pkg:${theme}`, customs: [] } });
        }
        if (url.pathname.startsWith('/api/console-themes/packages/') && url.pathname.includes('/assets/')) {
          return route.fulfill({ status: 404 });
        }
        if (url.pathname === cancelPath) {
          stopped = true;
          return json(route, { ok: true, cancelled: true, phase: 'preparing', entryId: 'claimed-row' });
        }
        if (url.pathname === '/api/executions/active') {
          return json(route, {
            scope: 'all',
            executions: stopped
              ? []
              : [
                  {
                    executionId,
                    threadId: THREAD_ID,
                    threadTitle: 'Parallel sampling',
                    catId,
                    kind: 'live_invocation',
                    phase: 'preparing',
                    startedAt: Date.now(),
                    cancelability: {
                      state: 'cancelable',
                      target: { kind: 'live_invocation', threadId: THREAD_ID, catId, executionId },
                    },
                  },
                ],
          });
        }
        if (url.pathname.endsWith('/queue')) {
          return json(route, {
            activeInvocations: [],
            queue: stopped
              ? []
              : [
                  {
                    id: 'claimed-row',
                    threadId: THREAD_ID,
                    userId: 'f295-parallel-user',
                    from: { kind: 'user', userId: 'f295-parallel-user' },
                    content: 'Still preparing',
                    targetCats: [catId],
                    status: 'processing',
                    createdAt: Date.now(),
                  },
                ],
          });
        }
        return json(route, fixtureForApi(url));
      });
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      const stop = page.locator('[data-act="cafeRunStop"]').first();
      if (theme === 'default') {
        const cap = page.locator('.cap').filter({ has: stop }).first();
        await cap.waitFor({ state: 'visible', timeout: 30_000 });
        await cap.hover();
      }
      await stop.waitFor({ state: 'visible', timeout: 30_000 });
      const request = page.waitForRequest((candidate) => new URL(candidate.url()).pathname === cancelPath);
      await stop.click();
      assert.deepEqual((await request).postDataJSON(), { catId, expectedPreparation: true });
      await stop.waitFor({ state: 'detached' });
    } finally {
      await context.close();
    }
  });
}

const parallelExecutions = ['codex-astra', 'fable5'].map((catId) => ({
  kind: 'live_invocation',
  executionId: 'shared-parent',
  turnInvocationId: `turn-${catId}`,
  threadId: THREAD_ID,
  threadTitle: 'Parallel sampling',
  catId,
  startedAt: 100,
  cancelability: {
    state: 'cancelable',
    target: { kind: 'live_invocation', threadId: THREAD_ID, catId, executionId: 'shared-parent' },
  },
}));

for (const [width, language] of [
  [1440, 'zh'],
  [390, 'en'],
]) {
  test(`F322 exact live/managed original Thread location (${width}px ${language})`, { timeout: 90_000 }, () =>
    runF322BExecutionLocationJourney({
      browser,
      baseUrl,
      threadId: THREAD_ID,
      fixtureForApi,
      viewport: { width, height: 900 },
      language,
      olderResponse: width === 1440,
    }),
  );
}

test('F322 cold Workspace with an existing foreground opens exact managed Home detail', { timeout: 90_000 }, () =>
  runF322BExecutionLocationJourney({
    browser,
    baseUrl,
    threadId: THREAD_ID,
    fixtureForApi,
    viewport: { width: 1440, height: 900 },
    language: 'zh',
    coldStart: true,
  }),
);

for (const viewport of [
  { width: 1600, height: 1000 },
  { width: 390, height: 844 },
])
  test(`live and background activities share one work row (${viewport.width}px)`, { timeout: 90_000 }, () =>
    runWorkGroupsJourney({
      browser,
      baseUrl,
      viewport,
      threadId: THREAD_ID,
      liveExecutions: parallelExecutions,
      fixtureForApi,
    }),
  );

for (const viewport of [
  { width: 1600, height: 1000 },
  { width: 390, height: 844 },
])
  test(
    `parallel cats open exact details, navigate to Chat and cancel independently (${viewport.width}px)`,
    { timeout: 90_000 },
    async () => {
      const context = await browser.newContext({ viewport });
      const page = await context.newPage();
      const pageErrors = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));
      const cancelTargets = [];
      const requestedInvocations = [];
      let executions = [...parallelExecutions];
      await page.route('**/api/**', async (route) => {
        const url = new URL(route.request().url());
        const trajectory = trajectoryFixture(url, THREAD_ID, requestedInvocations);
        if (trajectory) return json(route, trajectory.body, trajectory.status);
        if (url.pathname === '/api/debug/callback-auth') return json(route, { error: 'forbidden' }, 403);
        if (url.pathname === '/api/executions/active') {
          return json(route, { projectPath: '/project/cat-cafe', executions });
        }
        if (url.pathname.endsWith('/executions/live/shared-parent/cancel')) {
          const { catId } = route.request().postDataJSON();
          cancelTargets.push({ pathname: url.pathname, catId });
          executions = executions.filter((execution) => execution.catId !== catId);
          return json(route, { ok: true, cancelled: true });
        }
        return json(route, fixtureForApi(url));
      });
      try {
        await page.goto(baseUrl.replace(THREAD_ID, HOST_THREAD_ID), { waitUntil: 'domcontentloaded' });
        await page.getByRole('navigation', { name: '主导航' }).waitFor({ timeout: 20_000 });
        await page.locator('[data-chat-container]').waitFor();
        await ensureWorkspaceOpen(page);
        const surface = page.getByTestId('workspace-developing');
        await surface.waitFor();
        await surface.getByRole('heading', { name: '2 件工作正在进行' }).waitFor();
        const rows = surface.getByTestId('workspace-running-object');
        assert.equal(await rows.count(), 2);
        await rows.first().getByRole('link', { name: 'Chat', exact: true }).click();
        await page.waitForURL(`**/thread/${THREAD_ID}`);
        await page.getByTestId('f307-experience-workbench').waitFor({ state: 'hidden' });
        await ensureWorkspaceOpen(page);
        for (const catId of ['codex-astra', 'fable5']) {
          await rows.filter({ hasText: catId }).getByTestId('workspace-open-running-object').click();
          const detail = page.locator('[data-testid="invocation-trajectory-detail"]:visible');
          await detail.waitFor();
          await detail.locator('header').getByText(`turn-${catId}`, { exact: true }).waitFor();
          await page.getByRole('link', { name: 'Chat', exact: true }).click();
          await page.waitForURL(`**/thread/${THREAD_ID}`);
          await page.getByTestId('f307-experience-workbench').waitFor({ state: 'hidden' });
          await ensureWorkspaceOpen(page);
          await page.getByTestId('f307-add-surface').click();
          await surface.getByRole('heading', { name: '2 件工作正在进行' }).waitFor();
        }
        assert.equal(await page.getByTestId('f307-tab-kind-agent-run').count(), 2);
        assert.deepEqual([...new Set(requestedInvocations)].sort(), ['turn-codex-astra', 'turn-fable5']);
        await page.screenshot({ path: path.join(tmpdir(), `f295-running-navigation-${viewport.width}.png`) });
        assert.match(await rows.nth(0).innerText(), /codex-astra/);
        assert.match(await rows.nth(1).innerText(), /fable5/);
        console.log(`F295 browser: ${baseUrl} shows both parallel cats`);
        if (process.env.F295_SCREENSHOT_PATH) await surface.screenshot({ path: process.env.F295_SCREENSHOT_PATH });
        await surface
          .getByRole('button', { name: 'Stop codex-astra live_invocation shared-parent', exact: true })
          .click();
        await surface.getByRole('heading', { name: '一件工作正在进行' }).waitFor();
        assert.equal(await rows.count(), 1);
        assert.match(await rows.first().innerText(), /fable5/);
        assert.equal(
          await surface
            .getByRole('button', { name: 'Stop fable5 live_invocation shared-parent', exact: true })
            .isEnabled(),
          true,
        );
        assert.deepEqual(cancelTargets, [
          { pathname: `/api/threads/${THREAD_ID}/executions/live/shared-parent/cancel`, catId: 'codex-astra' },
        ]);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await ensureWorkspaceOpen(page);
        await page.getByTestId('f307-add-surface').click();
        await surface.getByRole('heading', { name: '一件工作正在进行' }).waitFor();
        assert.equal(await rows.count(), 1);
        assert.match(await rows.first().innerText(), /fable5/);
        assert.deepEqual(pageErrors, []);
        console.log('F295 browser: stopping Astra leaves Fable visible and cancelable; reload preserves Fable');
      } finally {
        await context.close();
      }
    },
  );

for (const [width, language] of [
  [1440, 'zh'],
  [390, 'en'],
]) {
  test(
    `Happening Now projects fold, persist, navigate and stop exactly (${width}px ${language})`,
    { timeout: 120_000 },
    () =>
      runHappeningProjectsJourney({
        browser,
        baseUrl,
        threadId: THREAD_ID,
        fixtureForApi,
        viewport: { width, height: 1000 },
        language,
      }),
  );
}
