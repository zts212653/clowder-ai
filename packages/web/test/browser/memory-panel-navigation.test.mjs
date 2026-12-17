import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import 'tsx';
import { findFreePort, stopServer, waitForPage } from './_harness.mjs';
import { CURRENT_THREAD, createChatProofApi } from './fixtures/f322-chat-real-page-data.mjs';
import { createNextDevTestEnvironment } from './next-dev-test-environment.mjs';

const web = fileURLToPath(new URL('../..', import.meta.url));
const profileBody = '这是共同画像的具体内容。';
const profile = {
  id: 'shared-profile',
  revision: `sha256:${'a'.repeat(64)}`,
  title: '共同画像',
  content: `## 技术与数学背景\n${profileBody}\n\n## 近期目标\n用真实字段验证可读卡片和出处。`,
  uri: 'profile://corpus',
  type: 'profile',
  status: 'active',
  layer: 'corpus',
  relationshipKey: null,
  proposals: [],
};

test(
  'memory details stay beside the conversation and empty scan windows resolve without a phantom More',
  { timeout: 900_000 },
  async () => {
    const { installPackage, listPackages, readPackage, themeRoots } = await import(
      '../../../api/src/domains/console-themes/packages.ts'
    );
    const env = await createNextDevTestEnvironment('memory-panel-navigation');
    const port = await findFreePort();
    const origin = `http://127.0.0.1:${port}`;
    const server = spawn(
      process.execPath,
      [path.join(web, 'node_modules/next/dist/bin/next'), 'dev', '-H', '127.0.0.1', '-p', String(port)],
      {
        cwd: web,
        env: env.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const output = [];
    for (const stream of [server.stdout, server.stderr]) stream.on('data', (chunk) => output.push(chunk.toString()));
    const evidence =
      process.env.MEMORY_NAV_EVIDENCE_DIR ?? path.join(os.tmpdir(), 'cat-cafe-evidence', `memory-panel-${Date.now()}`);
    await mkdir(evidence, { recursive: true });
    let browser;
    try {
      const roots = themeRoots(env.distDirPath, path.join(web, 'public/pdl/themes'));
      let candidate;
      if (process.env.MEMORY_THEME_PACKAGE) {
        const installed = await installPackage(roots, await readFile(process.env.MEMORY_THEME_PACKAGE));
        candidate = await readPackage(roots, installed.id);
      }
      const packages = await listPackages(roots);
      const theme = await readPackage(roots, 'default');
      // A real host-supported layout declaration, with the same memory landing as Yuki's Nest.
      const entry = theme.pdl.slots['nav.cafe'].kids.find((item) => item.id === 'memory');
      entry.open = { page: 'memory', node: 'mem', anchor: 'panel', as: 'beside' };
      await waitForPage(`${origin}/thread/${CURRENT_THREAD}`, server, output, { timeoutMs: 600_000 });
      browser = await chromium.launch({
        headless: true,
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      });
      const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
      try {
        const fixture = createChatProofApi(Date.now(), false, true);
        let scan = 'pending';
        let releaseScan;
        const scanGate = new Promise((resolve) => {
          releaseScan = resolve;
        });
        let releasePartial;
        const partialGate = new Promise((resolve) => {
          releasePartial = resolve;
        });
        const cursors = [];
        const searches = [];
        const forgetWrites = [];
        const memoryRequests = [];
        let forgotten = false;
        await context.route('**/*', async (route) => {
          const request = route.request(),
            url = new URL(request.url());
          if (![origin, env.env.NEXT_PUBLIC_API_URL].includes(url.origin)) return route.abort();
          if (!url.pathname.startsWith('/api/')) return route.continue();
          if (url.pathname.startsWith('/api/memory/'))
            memoryRequests.push({ path: url.pathname, method: request.method(), body: request.postData() });
          const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' };
          if (request.method() === 'OPTIONS')
            return route.fulfill({
              status: 204,
              headers: {
                ...headers,
                'access-control-allow-headers': request.headers()['access-control-request-headers'] ?? '',
                'access-control-allow-methods': 'GET, POST',
              },
            });
          const json = (body, status = 200) => route.fulfill({ status, headers, json: body });
          if (url.pathname === '/api/config/console-themes')
            return json({ themes: { active: candidate ? `pkg:${candidate.id}` : 'sys:1', customs: [] } });
          if (url.pathname === '/api/console-themes/packages') return json({ packages });
          if (url.pathname === '/api/console-themes/packages/default') return json(theme);
          if (candidate && url.pathname === `/api/console-themes/packages/${candidate.id}`) return json(candidate);
          if (url.pathname === '/api/memory/search') {
            searches.push(url.searchParams.get('q'));
            return json({
              query: url.searchParams.get('q'),
              readStatus: 'ready',
              groups: [
                {
                  type: 'documents',
                  status: 'ready',
                  hasMore: false,
                  results: [
                    {
                      id: 'source-row',
                      title: 'Original search source',
                      snippet: 'Source excerpt',
                      displayType: 'document',
                      authority: null,
                      updatedAt: null,
                      destination: { kind: 'document', collection: 'library', anchor: 'source-anchor' },
                      graph: { collection: 'library', anchor: 'source-anchor' },
                    },
                  ],
                },
              ],
            });
          }
          if (url.pathname === '/api/memory/search/document')
            return json({ title: 'Original search source', content: 'Source document body' });
          if (url.pathname === '/api/memory/matters/matter-owner')
            return json({
              matter: { matterId: 'matter-owner', title: 'Opened matter', revision: 1, summaryStatus: 'current' },
              entries: [],
              nextCursor: null,
            });
          if (url.pathname === '/api/memory/matters') {
            const items = [
              {
                matterId: 'local',
                title: '记忆面板重设计',
                description: '保留六项分类，直接展示可读内容。',
                hasThreadSource: true,
                status: 'active',
                entryCount: 3,
                updatedAt: 100,
                descriptionAuthor: { kind: 'agent', catId: 'codex' },
              },
              {
                matterId: 'recent',
                title: '主题使用约定',
                description: '新版本保留旧包，按实际呈现验收。',
                hasThreadSource: false,
                status: 'active',
                summaryStatus: 'sources_changed',
                entryCount: 2,
                updatedAt: 90,
              },
              { matterId: 'missing', revision: 1, status: 'active', unavailable: true },
            ].filter((item) => !url.searchParams.get('query') || item.title?.includes(url.searchParams.get('query')));
            return json({ items, nextCursor: null });
          }
          if (url.pathname === '/api/memory/profile/shared-profile/actions') {
            const body = request.postDataJSON();
            assert.equal(body.action, 'hard_forget');
            forgetWrites.push(body);
            if (forgetWrites.length === 1) return json({ error: 'Simulated write failure' }, 503);
            forgotten = true;
            return json({ action: body.action, outcome: 'applied' });
          }
          if (url.pathname === '/api/memory/profile')
            return json({
              readStatus: 'ready',
              entries: forgotten
                ? []
                : [
                    {
                      ...profile,
                      preview: {
                        readCount: 7,
                        sources: {
                          status: 'ready',
                          sources: [
                            { label: '共同背景原话', canOpen: true, threadId: CURRENT_THREAD, messageId: 'source' },
                          ],
                        },
                      },
                    },
                  ],
            });
          if (url.pathname === '/api/memory/profile/shared-profile') return json(profile);
          if (url.pathname === '/api/memory/profile/shared-profile/source')
            return json({ status: 'not_recorded', sources: [] });
          if (url.pathname === '/api/memory/profile/shared-profile/usage')
            return json({
              memoryId: profile.id,
              revision: profile.revision,
              openingMode: 'enabled',
              historyComplete: false,
              directReadRecordedSince: 1,
              earliestRecordedAt: null,
              currentVersion: { opening: 0, read: 0 },
              allVersions: { opening: 0, read: 0 },
              recent: [],
            });
          if (url.pathname === '/api/memory/people')
            return json({
              readStatus: 'ready',
              entries: [],
              meta: { count: 0, limit: 20, offset: 0, hasMore: false },
            });
          if (url.pathname === '/api/memory/people/deferred') {
            const cursor = url.searchParams.get('cursor');
            cursors.push(cursor);
            if (scan === 'error') return json({}, 503);
            if (scan === 'partial') {
              if (cursor === '0')
                return json({
                  entries: [
                    {
                      receiptId: 'retained-clue',
                      revision: 'r1',
                      subject: 'Retained clue',
                      state: 'deferred',
                      createdAt: 1,
                      updatedAt: 1,
                      sourceCount: 1,
                    },
                  ],
                  nextCursor: 'gap',
                });
              if (cursor === 'gap') return json({ entries: [], nextCursor: 'fail-window' });
              await partialGate;
              return json({}, 503);
            }
            if (cursor === '0') return json({ entries: [], nextCursor: 'last-window' });
            await scanGate;
            return json({ entries: [], nextCursor: null });
          }
          if (url.pathname === '/api/memory/taste')
            return json({
              readStatus: 'ready',
              entries: [
                {
                  id: 'paper',
                  title: '纸面层次',
                  dimension: 'visual-quality',
                  takeaway: '卡片要有纸面层次',
                  scene: '阅读记忆列表时',
                  quotes: ['保留温暖的纸面'],
                  recall: { namedDelivery: null, search: { hits: 4, opened: 0, unverified: 0 } },
                  revision: profile.revision,
                  status: 'active',
                  visibility: 'private',
                  when: '2026-12-08',
                  tags: [],
                  catId: null,
                },
              ],
              coverage: null,
            });
          if (url.pathname === '/api/memory/entities')
            return json({
              readStatus: 'ready',
              entries: [
                {
                  id: 'nest',
                  type: 'entity',
                  revision: profile.revision,
                  canonicalName: "Yuki's Nest",
                  entityType: 'concept',
                  aliases: ['暖纸主题', '磨砂纸面'],
                  stance: 'endorsed',
                  status: 'active',
                  visibilityScope: 'private',
                  updatedAt: '2026-12-08T00:00:00Z',
                  provenanceCount: 1,
                },
              ],
            });
          if (url.pathname === '/api/memory/events')
            return json({
              events: [
                {
                  eventId: 'correction',
                  ownerUserId: 'default-user',
                  revision: profile.revision,
                  pendingCorrectionCount: 0,
                  preview:
                    url.searchParams.get('preview') === 'true'
                      ? {
                          sources: {
                            status: 'ready',
                            sources: [
                              {
                                label: '纠偏原话',
                                occurredAt: 100,
                                canOpen: true,
                                threadId: CURRENT_THREAD,
                                messageId: 'source',
                              },
                            ],
                          },
                        }
                      : undefined,
                  type: '第一性原理',
                  trigger: 'human_brake',
                  cat: 'codex',
                  summary: '回到目标与事实，直接呈现原话和记忆内容。',
                  timestamp: 100,
                  updatedAt: 100,
                  status: 'active',
                  threadId: CURRENT_THREAD,
                  messageId: 'source',
                  cognitiveTransition: 'user_brake',
                  relatedHarness: null,
                  confidence: 'high',
                },
              ],
              meta: { count: 1, limit: 20, offset: 0, hasMore: false },
            });
          const response = fixture.respond(request, url) ?? { status: 404, body: '{}' };
          return route.fulfill({ ...response, headers: { ...response.headers, ...headers } });
        });
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await page.goto(`${origin}/thread/${CURRENT_THREAD}`, { waitUntil: 'domcontentloaded' });
        await page.locator('#stream').waitFor({ timeout: 120_000 });
        await page.locator('button[data-entry="memory"]').filter({ visible: true }).first().click();
        const panel = page.locator('[data-lc="panel/mem"] [data-view="cafe.memory"]').first();
        await panel.waitFor();
        const category = (family) =>
          candidate
            ? panel.locator(`[data-note="yn-memory-browse"] button[data-v="${family}|all"]`)
            : panel.locator(`[data-path="cs.m.cat"][data-v="${family}"]`);
        await category('profile').click();
        const row = panel.locator('[data-act="memOpen"][data-id="shared-profile"]').first();
        await row.waitFor().catch(async (error) => {
          await page.screenshot({ path: path.join(evidence, 'failure.png') });
          await writeFile(path.join(evidence, 'panel.html'), await panel.innerHTML());
          await writeFile(path.join(evidence, 'requests.json'), JSON.stringify(fixture.requests));
          throw error;
        });
        await writeFile(
          path.join(evidence, 'card-before-check.json'),
          JSON.stringify(
            await page.evaluate(() => ({
              profile: projectData('memory').reads.profile,
              items: projectMemory(undefined, true).cafeMemory.all?.items,
              template: PDL_ROWS['memory.ownerItem'],
            })),
            null,
            2,
          ),
        );
        await writeFile(path.join(evidence, 'card-before-check.html'), await panel.innerHTML());
        await page.screenshot({ path: path.join(evidence, 'card-before-check.png') });
        if (!candidate) await row.getByText('共同画像', { exact: true }).waitFor();
        if (candidate) {
          await panel.getByText('已记录读取 7 次', { exact: false }).waitFor();
          await panel.getByRole('button', { name: '共同背景原话', exact: true }).waitFor();
          await panel.getByText('未设置', { exact: true }).first().waitFor();
          await panel.getByText('技术与数学背景', { exact: true }).waitFor();
          await page.screenshot({ path: path.join(evidence, 'profile-readable-card.png') });
        }
        for (const [family, text] of [
          ['taste', candidate ? '保留温暖的纸面' : '卡片要有纸面层次'],
          ['entity', candidate ? '暖纸主题' : "Yuki's Nest"],
          ['event', '回到目标与事实，直接呈现原话和记忆内容。'],
        ]) {
          await category(family).click();
          await panel.getByText(text, { exact: true }).waitFor();
          if (candidate && family === 'event') {
            assert.match(await panel.locator('[data-note="memory-card-meta"]').innerText(), / · /);
            await panel.getByRole('button', { name: '纠偏原话', exact: true }).waitFor();
          }
          if (candidate) {
            const tabs = panel.locator('[data-note="yn-memory-browse"] button.chip');
            assert.equal(await category(family).getAttribute('aria-pressed'), 'true');
            assert.deepEqual(
              await tabs.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-pressed'))),
              ['matters', 'person', 'profile', 'event', 'entity', 'taste'].map((name) =>
                name === family ? 'true' : 'false',
              ),
            );
          }
          await page.screenshot({ path: path.join(evidence, `${family}-readable-card.png`) });
        }
        if (candidate) {
          const counts = await panel.locator('[data-note="yn-memory-browse"] .c.num').allTextContents();
          assert.deepEqual(counts, ['3', '0', '1', '1', '1', '1']);
          await panel.locator('[data-note="yn-memory-browse"] button[data-v="person|matters"]').click();
          assert.equal(await panel.locator('#mem-q').inputValue(), '', 'Directory query starts empty');
          await panel.getByText('与当前对话相关', { exact: true }).waitFor();
          await panel.getByText('其他对话近期更新', { exact: true }).waitFor();
          await panel.getByText('来源有更新', { exact: true }).waitFor();
          await panel.getByText('来源已不可用，请重新读取。', { exact: true }).waitFor();
          await panel.getByRole('button', { name: '新建事情', exact: true }).click();
          await page.locator('#matter-title').waitFor({ state: 'visible' });
          await page.keyboard.press('Escape');
          assert.equal(await panel.locator('#mem-q, #matter-query').count(), 1);
          await panel.locator('#mem-q').fill('主题');
          await panel.getByText('记忆面板重设计', { exact: true }).waitFor({ state: 'hidden' });
          await panel.getByText('主题使用约定', { exact: true }).waitFor();
          assert.equal(await panel.locator('#mem-q').inputValue(), '主题', 'Directory query survives a render');
          await panel.locator('#mem-q').press('Enter');
          assert.ok(!searches.includes('主题'), 'Directory search does not submit a second library search');
          await panel.locator('#mem-q').fill('');
          assert.equal(await panel.locator('#mem-q').inputValue(), '', 'Clearing renders an empty directory query');
          await panel.getByText('来源已不可用，请重新读取。', { exact: true }).waitFor();
          await page.screenshot({ path: path.join(evidence, 'matters-readable-groups.png') });
          await category('profile').click();
          const sizes = [];
          for (const width of [320, 380, 460]) {
            await panel.evaluate((el, width) => {
              S.ws.width = width;
              document.documentElement.style.setProperty('--ws-w', width + 'px');
              render(true);
            }, width);
            await page.waitForTimeout(100);
            sizes.push(
              await panel.evaluate((el) => {
                const root = el.getBoundingClientRect();
                return {
                  width: el.clientWidth,
                  asideWidth: el.closest('aside').getBoundingClientRect().width,
                  scrollWidth: el.scrollWidth,
                  overflow: [...el.querySelectorAll('*')]
                    .filter((n) => n.getBoundingClientRect().right > root.right + 1)
                    .slice(0, 20)
                    .map((n) => ({
                      tag: n.tagName,
                      cls: n.className,
                      note: n.dataset.note,
                      width: n.clientWidth,
                      flex: getComputedStyle(n).flex,
                      display: getComputedStyle(n).display,
                    })),
                };
              }),
            );
            await page.screenshot({ path: path.join(evidence, `profile-width-${width}.png`) });
            if (width === 320) {
              await page.evaluate(() => {
                S.lang = 'en';
                render(true);
              });
              await panel.getByText('Shared background and facts', { exact: true }).first().waitFor();
              await panel.getByRole('button', { name: 'View content and sources', exact: true }).waitFor();
              assert.ok(
                await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
                'English card must fit the actual 320px panel',
              );
              await page.screenshot({ path: path.join(evidence, 'profile-width-320-en.png') });
              await page.evaluate(() => {
                S.lang = 'zh';
                render(true);
              });
              await panel.getByText('共同背景与事实', { exact: true }).first().waitFor();
            }
          }
          await writeFile(path.join(evidence, 'panel-widths.json'), JSON.stringify(sizes, null, 2));
          assert.ok(
            sizes.every((s, i) => Math.abs(s.asideWidth - [320, 380, 460][i]) <= 1 && s.scrollWidth <= s.width + 1),
            JSON.stringify(sizes),
          );
          await page.evaluate(() => {
            S.tweaks.theme = 'dark';
            applyThemeVals();
            applyTheme();
            render(true);
          });
          await page.waitForTimeout(250);
          assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
          await page.screenshot({ path: path.join(evidence, 'profile-dark.png') });
          await page.evaluate(() => {
            S.tweaks.theme = 'light';
            applyThemeVals();
            applyTheme();
            render(true);
          });
          await panel.evaluate((el) => {
            const aside = el.closest('aside');
            aside.style.removeProperty('width');
            aside.style.removeProperty('min-width');
            aside.style.removeProperty('max-width');
          });
          const expand = page.locator('[data-act="toggle"][data-path="s.panelWide"]').filter({ visible: true }).first();
          await expand.click();
          await row.waitFor();
          await page.screenshot({ path: path.join(evidence, 'profile-expanded.png') });
          for (const entrance of [row, panel.getByRole('button', { name: '查看内容与出处', exact: true })]) {
            assert.equal(await entrance.getAttribute('data-act'), 'memOpen');
            await entrance.click();
            await panel.locator('[data-act="back"][data-c="panel/mem"]').filter({ visible: true }).first().waitFor();
            await panel.getByText(profileBody, { exact: true }).waitFor();
            await page.locator('[data-act="back"][data-c="panel/mem"]').filter({ visible: true }).first().click();
            await row.waitFor();
          }
          await page.locator('[data-act="toggle"][data-path="s.panelWide"]').filter({ visible: true }).first().click();
        } else {
          await panel.locator('[data-path="cs.m.view"][data-v="matters"]').click();
          await panel.locator('#matter-query').fill('主题');
          await panel.getByText('主题使用约定', { exact: true }).waitFor();
          await panel.getByText('记忆面板重设计', { exact: true }).waitFor({ state: 'hidden' });
          assert.equal(await panel.locator('#mem-q').inputValue(), '', 'Directory input leaves global search alone');
          await panel.locator('#mem-q').fill('native-global');
          assert.equal(
            await panel.locator('#matter-query').inputValue(),
            '主题',
            'Global input leaves directory search alone',
          );
          await Promise.all([
            page.waitForResponse(
              (r) =>
                new URL(r.url()).pathname === '/api/memory/search' &&
                new URL(r.url()).searchParams.get('q') === 'native-global',
            ),
            panel.locator('#mem-q').press('Enter'),
          ]);
          assert.ok(searches.includes('native-global'), 'The default matters header retains cross-library search');
          await panel.locator('#mem-q').fill('');
          await panel.locator('[data-path="cs.m.view"][data-v="all"]').click();
        }
        await page.locator('#stream').evaluate((stream) => {
          window.originalMemoryChat = stream;
        });
        await category('profile').click();
        if (candidate) await panel.getByRole('button', { name: '查看内容与出处', exact: true }).click();
        else await row.click();
        await panel.locator('[data-act="back"][data-c="panel/mem"]').filter({ visible: true }).first().waitFor();
        await panel.getByText(profileBody, { exact: true }).waitFor();
        assert.ok(await page.evaluate(() => window.originalMemoryChat === document.getElementById('stream')));
        assert.ok(await page.locator('#stream').isVisible());
        await page.screenshot({ path: path.join(evidence, 'profile-in-right-panel.png') });
        await panel.locator('#mem-q').fill('inside-profile');
        await Promise.all([
          page.waitForResponse(
            (r) =>
              new URL(r.url()).pathname === '/api/memory/search' &&
              new URL(r.url()).searchParams.get('q') === 'inside-profile',
          ),
          panel.locator('#mem-q').press('Enter'),
        ]);
        await panel.getByText('Original search source', { exact: true }).waitFor();
        assert.ok(searches.includes('inside-profile'));
        assert.equal(await panel.getByText(profileBody, { exact: true }).count(), 0);
        await page.screenshot({ path: path.join(evidence, 'detail-search-results.png') });
        await panel.locator('#mem-q').fill('');
        if (candidate) {
          await panel.locator('[data-note="yn-memory-primary"] button[data-v="matters"]').click();
          await category('profile').click();
        } else await panel.locator('[data-path="cs.m.view"][data-v="all"]').click();
        await row.click();
        await page.locator('[data-act="back"][data-c="panel/mem"]').filter({ visible: true }).first().click();
        await row.waitFor();
        await panel.locator('#mem-q').fill('source');
        await Promise.all([
          page.waitForResponse(
            (r) =>
              new URL(r.url()).pathname === '/api/memory/search' && new URL(r.url()).searchParams.get('q') === 'source',
          ),
          panel.locator('#mem-q').press('Enter'),
        ]);
        const source = panel
          .locator(
            '[data-act="memOpen"], [data-act="recallSource"], [data-act="ynMemOpen"], [data-act="ynRecallSource"]',
          )
          .filter({ hasText: 'Original search source' })
          .first();
        await source.waitFor();
        await source.click();
        await panel.getByText('Source document body', { exact: true }).waitFor();
        await page.screenshot({ path: path.join(evidence, 'search-document-right.png') });
        await panel.locator('#mem-q').fill('inside-document');
        await Promise.all([
          page.waitForResponse(
            (r) =>
              new URL(r.url()).pathname === '/api/memory/search' &&
              new URL(r.url()).searchParams.get('q') === 'inside-document',
          ),
          panel.locator('#mem-q').press('Enter'),
        ]);
        await source.waitFor();
        assert.ok(searches.includes('inside-document'));
        assert.equal(await panel.getByText('Source document body', { exact: true }).count(), 0);
        await source.click();
        await panel.getByText('Source document body', { exact: true }).waitFor();
        await page.locator('[data-act="back"][data-c="panel/mem"]').filter({ visible: true }).first().click();
        await source.waitFor();
        await page.screenshot({ path: path.join(evidence, 'search-back-results.png') });
        await source.click();
        await panel.getByText('Source document body', { exact: true }).waitFor();
        await page.evaluate(() => A.memoryGroupOpen({ target: 'matter', id: 'matter-owner' }));
        await panel.getByText('Opened matter', { exact: true }).waitFor();
        assert.ok(await page.locator('#stream').isVisible());
        await page.screenshot({ path: path.join(evidence, 'detail-to-matter.png') });
        await panel.locator('#mem-q').fill('');
        if (candidate) {
          await panel.locator('[data-note="yn-memory-primary"] button[data-v="matters"]').click();
          await category('profile').click();
          assert.equal(
            await panel.locator('#mem-q').inputValue(),
            'inside-document',
            'Directory input preserves the last global query',
          );
          await panel.locator('#mem-q').fill('');
        } else await panel.locator('[data-path="cs.m.view"][data-v="all"]').click();
        await row.click();
        await panel.getByText(profileBody, { exact: true }).waitFor();
        await panel.getByRole('button', { name: '更多操作', exact: true }).click();
        const forgetSource = await page
          .locator('[data-act="cafeMemAct"][data-op="forget"]')
          .filter({ visible: true })
          .evaluate((el) => ({
            chain: trigChain(el),
            source: memorySourceContainer(el),
            focus: navFocusC(),
          }));
        await page.locator('[data-act="cafeMemAct"][data-op="forget"]').filter({ visible: true }).click();
        await page
          .locator('label.cafe-check')
          .filter({ has: page.locator('#dlg-ck') })
          .click();
        assert.ok(await page.locator('#dlg-ck').isChecked());
        const confirmForget = page.locator('[role="dialog"][data-form="dialog"] button[type="submit"]');
        await Promise.all([
          page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname.endsWith('/shared-profile/actions') && response.status() === 503,
            { timeout: 10_000 },
          ),
          confirmForget.click(),
        ]).catch(async (error) => {
          await page.screenshot({ path: path.join(evidence, 'forget-confirm-failure.png') });
          await writeFile(
            path.join(evidence, 'forget-confirm-failure.json'),
            JSON.stringify(
              {
                memoryRequests,
                state: await page.evaluate(() => ({
                  dialog: S.dialog && { error: S.dialog.error, fields: S.dialog.fields },
                  detail: projectData('memory').detail,
                  selected: navArg('detail', 'panel/mem'),
                })),
              },
              null,
              2,
            ),
          );
          throw error;
        });
        await confirmForget.waitFor({ state: 'visible' });
        await writeFile(path.join(evidence, 'forget-failed-panel.html'), await panel.innerHTML());
        await page.screenshot({ path: path.join(evidence, 'forget-failed-panel.png') });
        assert.equal(await row.filter({ visible: true }).count(), 0, 'A failed forget keeps the detail selected');
        assert.ok(await panel.getByText(profileBody, { exact: true }).filter({ visible: true }).first().isVisible());
        assert.equal(forgetWrites.length, 1);
        // The native retry dialog asks for acknowledgment again; use its visible label.
        if (!(await page.locator('#dlg-ck').isChecked()))
          await page
            .locator('label.cafe-check')
            .filter({ has: page.locator('#dlg-ck') })
            .click();
        await Promise.all([
          page.waitForResponse(
            (response) => new URL(response.url()).pathname.endsWith('/shared-profile/actions') && response.ok(),
          ),
          confirmForget.click(),
        ]);
        await page
          .waitForFunction(() => !navArg('detail', 'panel/mem'), undefined, { timeout: 10_000 })
          .catch(async (error) => {
            await page.screenshot({ path: path.join(evidence, 'forget-back-failure.png') });
            await writeFile(
              path.join(evidence, 'forget-back-failure.json'),
              JSON.stringify(
                {
                  forgetSource,
                  forgetWrites,
                  state: await page.evaluate(() => ({
                    focus: navFocusC(),
                    stacks: NAV.st,
                    forward: NAV.fwd,
                    dialog: S.dialog && S.dialog.error,
                  })),
                },
                null,
                2,
              ),
            );
            throw error;
          });
        await row.waitFor({ state: 'hidden' });
        assert.equal(forgetWrites.length, 2);
        assert.equal(forgetWrites[0].requestId, forgetWrites[1].requestId);
        assert.equal(await page.evaluate(() => navForward('panel/mem')), false);
        await page.screenshot({ path: path.join(evidence, 'forget-back-to-list.png') });
        const continued = page.waitForRequest((request) => {
          const url = new URL(request.url());
          return url.pathname === '/api/memory/people/deferred' && url.searchParams.get('cursor') === 'last-window';
        });
        await category('person').click();
        await continued;
        assert.equal(await panel.getByText('当前没有暂存的人物线索', { exact: true }).count(), 0);
        assert.equal(await panel.locator('[data-act="personDeferredMore"]').count(), 0);
        await page.screenshot({ path: path.join(evidence, 'deferred-loading.png') });
        scan = 'empty';
        releaseScan();
        await page.waitForFunction(() => !projectMemory(undefined, true).cafeMemory.deferred);
        assert.equal(await panel.getByText('暂存的人物线索', { exact: true }).count(), 0);
        if (candidate) await panel.getByText(/第三方熟人/).waitFor();
        assert.equal(await panel.locator('[data-act="personDeferredMore"]').count(), 0);
        await page.screenshot({ path: path.join(evidence, 'deferred-empty.png') });
        scan = 'error';
        await page.locator('button[data-entry="memory"]').filter({ visible: true }).first().click();
        // Refresh the owner read through the existing native action, without replacing the reader or renderer.
        await page.evaluate(() => A.personDeferredRefresh({}));
        await panel.locator('[data-act="personDeferredRefresh"]').waitFor();
        assert.equal(await panel.locator('[data-act="personDeferredMore"]').count(), 0);
        await page.screenshot({ path: path.join(evidence, 'deferred-error.png') });
        scan = 'partial';
        await panel.locator('[data-act="personDeferredRefresh"]').click();
        const retained = panel.getByText(/Retained clue/).first();
        await retained.waitFor();
        const partialRequested = page.waitForRequest(
          (request) => new URL(request.url()).searchParams.get('cursor') === 'fail-window',
        );
        await panel.locator('[data-act="personDeferredMore"]').click();
        await partialRequested;
        assert.ok(await retained.isVisible());
        releasePartial();
        await panel.locator('[data-act="personDeferredRefresh"]').waitFor();
        assert.ok(await retained.isVisible());
        await page.screenshot({ path: path.join(evidence, 'deferred-partial-error.png') });
        assert.deepEqual(errors, []);
        await writeFile(
          path.join(evidence, 'result.json'),
          JSON.stringify({ status: 'passed', cwd: web, origin, cursors, searches, forgetWrites, errors }, null, 2),
        );
        console.log(`Memory navigation evidence: ${evidence}`);
      } finally {
        await context.close();
      }
    } catch (error) {
      await writeFile(path.join(evidence, 'failure.log'), `${error.stack}\n${output.join('').slice(-5000)}`);
      throw error;
    } finally {
      await browser?.close();
      await stopServer(server);
      await env.cleanup();
    }
  },
);
