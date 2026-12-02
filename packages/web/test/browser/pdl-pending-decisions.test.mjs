import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { register } from 'tsx/esm/api';

register();
const { startPendingPreview } = await import('./fixtures/pending-decisions-server.mts');

test(
  'published-card verification follows the server cursor across a reordered history boundary',
  { timeout: 30000 },
  async () => {
    const app = await startPendingPreview();
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const block = {
      kind: 'card',
      v: 1,
      id: 'profile-update-browser',
      title: 'Original profile proposal',
      bodyMarkdown: 'Unchanged published content',
      meta: { approval: { producerId: 'F231', canonicalProposalId: 'browser' } },
    };
    const cursors = [];
    const writes = [];
    page.on('request', (request) => {
      if (request.method() !== 'GET') writes.push(request.method() + ' ' + request.url());
    });
    await page.route(`${app.url}/api/session`, (route) => route.fulfill({ json: { userId: 'fixture-owner' } }));
    await page.route(`${app.url}/api/messages?*`, (route) => {
      const before = new URL(route.request().url()).searchParams.get('before');
      cursors.push(before);
      return route.fulfill({
        json: !before
          ? {
              messages: Array.from({ length: 50 }, (_, index) => ({
                id: index === 0 ? 'boundary' : `newer-${index}`,
                timestamp: index === 0 ? 100 : 200 + index,
              })),
              hasMore: true,
              historyPageCursor: '200:boundary',
            }
          : {
              messages:
                before === '200:boundary'
                  ? [
                      {
                        id: 'original-profile',
                        timestamp: 150,
                        userId: 'fixture-owner',
                        threadId: 'pdl-test',
                        extra: { rich: { blocks: [block] } },
                      },
                    ]
                  : [],
              hasMore: false,
              historyPageCursor: null,
            },
      });
    });
    try {
      await page.goto(app.url);
      await page.waitForFunction(() => window.fixtureReady);
      await page.evaluate((card) => window.verifyOlderPublication(card), block);
      assert.deepEqual(cursors, [null, '200:boundary']);
      assert.deepEqual(writes, []);
    } finally {
      await browser.close();
      await app.close();
    }
  },
);

test(
  'both built-in themes expose pending decisions and locate the selected original message',
  { timeout: 60000 },
  async () => {
    const app = await startPendingPreview();
    const browser = await chromium.launch({ headless: true });
    try {
      for (const scenario of [
        { theme: 'sys:1', mobile: false },
        { theme: 'pkg:v2', mobile: false },
        { theme: 'sys:1', mobile: true },
        { theme: 'pkg:v2', mobile: true },
      ]) {
        const { theme, mobile } = scenario;
        const page = await browser.newPage({
          viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 850 },
          colorScheme: mobile ? 'dark' : 'light',
        });
        const errors = [];
        page.on('console', (m) => {
          if (m.type() === 'error') console.error('fixture console:', m.text());
        });
        page.on('pageerror', (e) => {
          errors.push(e.message);
          console.error('fixture page:', e.message);
        });
        try {
          await page.goto(app.url + '/?theme=' + theme);
          await page.waitForFunction(() => window.fixtureReady, undefined, { timeout: 10000 });
          if (mobile) {
            await page.evaluate("A.set({path:'s.tweaks.theme',v:'dark'})");
            assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
          }
          const entry = page.locator('.typing-scope [data-act="pendingDecisions"]');
          await entry.waitFor();
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
          assert.match(await entry.innerText(), /2/);
          assert.equal(await page.locator('[data-tid="pdl-test"] [data-act="pendingDecisions"]').count(), 1);
          await entry.click();
          const target = page.locator('[data-act="msgJump"]').filter({ hasText: 'Review an older taste proposal' });
          await target.click();
          await page.locator('[data-stream] > [data-mid="old-approval"].emph').waitFor({ timeout: 5000 });
          if (theme === 'sys:1') {
            const marker = await page
              .locator('.cafe-tick.wait')
              .first()
              .evaluate((tick) => {
                const pending = getComputedStyle(tick, '::before');
                const waiting = { color: pending.backgroundColor, height: parseFloat(pending.height) };
                tick.classList.remove('wait');
                const ordinary = getComputedStyle(tick, '::before');
                const normal = { color: ordinary.backgroundColor, height: parseFloat(ordinary.height) };
                tick.classList.add('wait');
                return { waiting, normal };
              });
            assert.notEqual(
              marker.waiting.color,
              marker.normal.color,
              'pending decisions need a visible warning marker',
            );
            assert.ok(marker.waiting.height > marker.normal.height, 'pending markers must also differ in shape');
          }
          if (process.env.PENDING_SCREENSHOTS) {
            await mkdir(process.env.PENDING_SCREENSHOTS, { recursive: true });
            await page.screenshot({
              path:
                process.env.PENDING_SCREENSHOTS + '/' + theme.replace(':', '-') + (mobile ? '-mobile' : '') + '.png',
              animations: 'disabled',
            });
          }
          await page.evaluate(() => window.settlePending());
          assert.equal(await entry.count(), 0);
          assert.equal(await page.locator('#chat-input').inputValue(), 'Keep this draft');
          assert.deepEqual(errors, []);
        } catch (error) {
          console.error('fixture body:', (await page.locator('body').innerText()).slice(0, 1400));
          throw error;
        } finally {
          await page.close();
        }
      }
    } finally {
      await browser.close();
      await app.close();
    }
  },
);

test('partial decision pages retain conversation navigation in both themes', { timeout: 90000 }, async (t) => {
  const app = await startPendingPreview();
  const browser = await chromium.launch({ headless: true });
  try {
    for (const theme of ['sys:1', 'pkg:v2']) {
      for (const mobile of [false, true]) {
        for (const pendingCase of ['cold', 'refresh']) {
          await t.test(`${theme} ${mobile ? 'mobile' : 'desktop'} ${pendingCase}`, async () => {
            const page = await browser.newPage({
              viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 850 },
            });
            const errors = [];
            page.on('pageerror', (error) => errors.push(error.message));
            try {
              await page.goto(`${app.url}/?theme=${theme}&pendingCase=${pendingCase}`);
              await page.waitForFunction(() => window.fixtureReady);
              const entry = page.locator('.typing-scope [data-act="pendingDecisions"]');
              await entry.waitFor();
              if (pendingCase === 'refresh') await page.evaluate(() => window.degradePending());
              assert.match(await entry.innerText(), /2.*known|known.*2|已知.*2/i);
              assert.equal(await page.locator('[data-tid="pdl-test"] [data-act="pendingDecisions"]').count(), 1);
              await entry.click();
              await page.locator('[data-act="msgJump"]').filter({ hasText: 'Review an older taste proposal' }).click();
              await page.locator('[data-stream] > [data-mid="old-approval"].emph').waitFor();
              assert.equal(await page.locator('#chat-input').inputValue(), 'Keep this draft');
              await page.evaluate(() => window.settlePending());
              assert.equal(await entry.count(), 0);
              assert.deepEqual(errors, []);
            } finally {
              await page.close();
            }
          });
        }
      }
    }
  } finally {
    await browser.close();
    await app.close();
  }
});
