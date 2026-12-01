import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { register } from 'tsx/esm/api';

register();
const { startArtifactPreview } = await import('./fixtures/message-artifacts-server.mts');

test(
  'ordinary messages and hold notices share compact artifact links in both themes and open native file preview',
  { timeout: 60000 },
  async () => {
    const app = await startArtifactPreview(),
      browser = await chromium.launch({ headless: true });
    try {
      for (const theme of ['sys:1', 'pkg:v2'])
        for (const mobile of [false, true]) {
          const page = await browser.newPage({
            viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 850 },
          });
          const errors = [];
          page.on('pageerror', (error) => {
            errors.push(error.message);
            console.error(error.stack);
          });
          page.on('console', (m) => {
            if (m.type() === 'error') console.error(m.text());
          });
          try {
            await page.goto(app.url + '/?theme=' + theme);
            await page.waitForFunction(() => window.artifactFixtureReady, undefined, { timeout: 10000 });
            if (mobile) await page.evaluate("A.set({path:'s.tweaks.theme',v:'dark'})");
            const message = page.locator('[data-stream] > [data-mid="hold-notice"]');
            const dock = message.locator('[data-artifact-dock]');
            await dock.waitFor();
            await message.locator('a.artifact-inline--commit').waitFor();
            assert.equal(await page.locator('[data-stream] [data-artifact-dock]').count(), 2);
            assert.equal(await dock.locator('a').count(), 4);
            await page
              .context()
              .route('https://github.com/**', (route) =>
                route.fulfill({ contentType: 'text/html', body: '<p>External artifact destination</p>' }),
              );
            const [popup] = await Promise.all([page.waitForEvent('popup'), dock.locator('a').first().click()]);
            await popup.waitForLoadState();
            assert.equal(popup.url(), 'https://github.com/acme/app/pull/2131#issuecomment-42');
            await popup.close();
            const inline = message.locator('a.artifact-inline--pr');
            assert.equal(await inline.getAttribute('href'), 'https://github.com/acme/app/pull/2131#issuecomment-42');
            const [inlinePopup] = await Promise.all([page.waitForEvent('popup'), inline.click()]);
            await inlinePopup.waitForLoadState();
            assert.equal(inlinePopup.url(), 'https://github.com/acme/app/pull/2131#issuecomment-42');
            await inlinePopup.close();
            const fileInline = message.locator('button.artifact-inline--file');
            assert.equal(await fileInline.evaluate((el) => getComputedStyle(el).userSelect), 'text');
            await page.mouse.move(5, 5);
            assert.equal(await inline.evaluate((el) => getComputedStyle(el).textDecorationLine), 'none');
            assert.equal(await dock.locator('.artifact-segment--issue svg').count(), 1);
            assert.equal(await dock.locator('button').getAttribute('data-v'), 'docs/SOP.md');
            const quote = await page.evaluate(() => {
              const value = document.querySelector('[data-mid="hold-notice"] .artifact-inline--commit');
              const range = document.createRange();
              range.selectNodeContents(value);
              const selection = window.getSelection();
              selection.removeAllRanges();
              selection.addRange(range);
              const quote = window.artifactReadSelection();
              selection.removeAllRanges();
              return quote;
            });
            assert.equal(quote.text, 'f4212a2d84adf58e18fdd04968e988bdab586b02');
            assert.equal(quote.renderedOccurrences, 1);
            const start = await message.locator('.artifact-prose').evaluate((prose) => {
              const walker = document.createTreeWalker(prose, NodeFilter.SHOW_TEXT);
              const first = walker.nextNode();
              const range = document.createRange();
              range.setStart(first, 0);
              range.setEnd(first, 1);
              const rect = range.getBoundingClientRect();
              return { x: rect.x + 0.5, y: rect.y + rect.height / 2 };
            });
            const fileBounds = await fileInline.boundingBox();
            await page.mouse.move(start.x, start.y);
            await page.mouse.down();
            await page.mouse.move(fileBounds.x + fileBounds.width + 1, fileBounds.y + fileBounds.height / 2, {
              steps: 16,
            });
            await page.mouse.up();
            const dragged = await page.evaluate(() => window.artifactReadSelection());
            assert.ok(dragged.text.includes('docs/SOP.md'), dragged.text);
            assert.ok(dragged.text.includes('f4212a2d84adf58e18fdd04968e988bdab586b02'), dragged.text);
            await page.evaluate(() => window.getSelection().removeAllRanges());
            const bounds = await dock.boundingBox();
            assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= (mobile ? 390 : 1280));
            if (process.env.ARTIFACT_SCREENSHOTS) {
              await mkdir(process.env.ARTIFACT_SCREENSHOTS, { recursive: true });
              await page.screenshot({
                path:
                  process.env.ARTIFACT_SCREENSHOTS + '/' + theme.replace(':', '-') + (mobile ? '-mobile' : '') + '.png',
                animations: 'disabled',
              });
            }
            await fileInline.click();
            await page.waitForFunction(() => window.artifactOpenedPath === 'docs/SOP.md');
            await page.getByText('Clowder AI 开发 SOP', { exact: false }).first().waitFor({ timeout: 5000 });
            assert.deepEqual(errors, []);
          } finally {
            await page.close();
          }
        }
      for (const theme of ['sys:1', 'pkg:v2']) {
        const page = await browser.newPage();
        try {
          await page.goto(app.url + '/?theme=' + theme + '&repo=none');
          await page.waitForFunction(() => window.artifactFixtureReady);
          const message = page.locator('[data-stream] > [data-mid="hold-notice"]');
          await message.locator('[data-artifact-dock]').waitFor();
          assert.equal(await message.locator('.artifact-inline--commit').count(), 0);
          assert.equal(
            await message
              .locator('.artifact-prose')
              .innerText()
              .then(
                (t) =>
                  t.includes('#2128') && t.includes('#2130') && t.includes('f4212a2d84adf58e18fdd04968e988bdab586b02'),
              ),
            true,
          );
          assert.equal(await message.locator('[data-artifact-dock] a').count(), 1);
          assert.equal(await message.locator('.artifact-prose a').count(), 1);
          assert.equal(
            await message.locator('a.artifact-inline--pr').getAttribute('href'),
            'https://github.com/acme/app/pull/2131#issuecomment-42',
          );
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
