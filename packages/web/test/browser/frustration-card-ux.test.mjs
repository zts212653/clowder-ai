import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Real browser render of the PDL chat host with the real backend card builder.
// The fixture boots the shipped engine/app bundles with a synthetic conversation whose
// frustration message carries the card the backend produces, so the visual contract is
// measured on the same DOM the product draws (no hand-written card markup).
test(
  'frustration card: quiet hierarchy, wide card, hover toolbar clear of the head, light/dark',
  { timeout: 180_000 },
  async (t) => {
    const apiRequire = createRequire(new URL('../../../api/package.json', import.meta.url));
    const unregister = apiRequire('tsx/esm/api').register();
    t.after(unregister);
    const { listPackages, readPackage, themeRoots } = await import(
      '../../../api/src/domains/console-themes/packages.ts'
    );
    const root = fileURLToPath(new URL('../../../../', import.meta.url));
    const out =
      process.env.FRUSTRATION_CARD_EVIDENCE_DIR || (await fs.mkdtemp(path.join(tmpdir(), 'frustration-card-ux-')));
    if (!process.env.FRUSTRATION_CARD_EVIDENCE_DIR) t.after(() => fs.rm(out, { recursive: true, force: true }));
    await fs.mkdir(out, { recursive: true });
    const require = createRequire(path.join(root, 'packages/web/package.json'));
    const { chromium } = require('playwright');
    const { build } = createRequire(require.resolve('vitest/package.json'))('vite');
    const order = JSON.parse(await fs.readFile(path.join(root, 'packages/web/public/pdl/load-order.json'), 'utf8'));
    const assets = await fs.readFile(path.join(root, 'packages/web/src/pdl/pdl-assets.ts'), 'utf8');
    const app = [...new Set([...assets.matchAll(/['"](\/pdl-app\/[^'"]+)['"]/g)].map(([, file]) => file.slice(1)))];
    assert.ok(app.includes('pdl-app/chat.js'), 'pdl-assets.ts must list the chat app layer');
    const scripts = [...order.scripts.map((x) => 'pdl/' + x), ...app];
    const result = await build({
      root,
      configFile: false,
      logLevel: 'silent',
      resolve: { alias: { '@': path.join(root, 'packages/web/src') } },
      define: { 'process.env.NODE_ENV': '"test"' },
      build: {
        write: false,
        minify: false,
        rollupOptions: {
          input: path.join(root, 'packages/web/test/browser/fixtures/frustration-card-ux.ts'),
          output: { format: 'iife', inlineDynamicImports: true },
        },
      },
    });
    const bundle = result.output.find((x) => x.type === 'chunk').code;
    const html =
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      order.styles.map((x) => '<link rel="stylesheet" href="/pdl/' + x + '">').join('') +
      '<div id="app"></div>' +
      scripts.map((x) => '<script src="/' + x + '"></script>').join('') +
      '<script src="/fixture.js"></script>';
    const roots = themeRoots(path.join(out, 'isolated-owner'), path.join(root, 'packages/web/public/pdl/themes'));
    const themeDir = path.join(root, 'packages/web/public/pdl/themes');
    const assetType = (name) =>
      name.endsWith('.svg')
        ? 'image/svg+xml'
        : name.endsWith('.woff2')
          ? 'font/woff2'
          : name.endsWith('.woff')
            ? 'font/woff'
            : name.endsWith('.png')
              ? 'image/png'
              : name.endsWith('.webp')
                ? 'image/webp'
                : 'image/jpeg';
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    });
    const report = { errors: [], checks: [], measurements: [], frames: [] };
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
      page.on('pageerror', (error) => report.errors.push(error.message));
      await page.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        const pathname = decodeURIComponent(url.pathname);
        try {
          if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
          if (pathname === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
          const packageMatch = pathname.match(/^\/api\/console-themes\/packages\/([^/]+)\/assets\/(.+)$/);
          if (packageMatch) {
            const file = path.join(themeDir, packageMatch[1], 'assets', packageMatch[2]);
            return route.fulfill({ body: await fs.readFile(file), contentType: assetType(packageMatch[2]) });
          }
          if (pathname === '/api/console-themes/packages') {
            return route.fulfill({ json: { packages: await listPackages(roots) } });
          }
          if (pathname.startsWith('/api/console-themes/packages/')) {
            const id = pathname.split('/').pop();
            return route.fulfill({ json: await readPackage(roots, id) });
          }
          if ((pathname.startsWith('/pdl/') || pathname.startsWith('/pdl-app/')) && !pathname.includes('..')) {
            const file = path.join(root, 'packages/web/public', pathname);
            return route.fulfill({
              body: await fs.readFile(file),
              contentType: pathname.endsWith('.js')
                ? 'text/javascript'
                : pathname.endsWith('.css')
                  ? 'text/css'
                  : 'application/octet-stream',
            });
          }
          return route.fulfill({ status: 404, body: '' });
        } catch (error) {
          return route.fulfill({ status: 404, body: String(error) });
        }
      });
      await page.goto('https://frustration-card.test/');
      await page.waitForFunction('window.themeReady || window.themeError');
      assert.equal(await page.evaluate('window.themeError'), undefined);
      assert.equal(await page.evaluate('pdlThemes().active'), 'pkg:dsh-system');
      await page.waitForFunction(() => [...document.images].every((image) => image.complete && image.naturalWidth > 0));
      const card = page.locator('.cafe-m[data-mid="frustration-1"]');
      await card.waitFor({ state: 'visible' });
      await card.scrollIntoViewIfNeeded();

      const measure = async () =>
        card.evaluate((message) => {
          const cardEl = message.querySelector('.vw-card');
          const title = message.querySelector('.vw-card-t');
          const head = message.querySelector('.author-row');
          const acts = message.querySelector('.cafe-acts');
          const rect = (el) => (el ? el.getBoundingClientRect().toJSON() : null);
          const style = cardEl ? getComputedStyle(cardEl) : null;
          const toggle = message.querySelector('button.fold-tg');
          const disclosure = [...message.querySelectorAll('button, .disclosure, [aria-expanded]')]
            .map((el) => el.textContent?.trim())
            .filter((text) => text && /上下文|context/i.test(text));
          return {
            message: rect(message),
            card: rect(cardEl),
            title: rect(title),
            head: rect(head),
            acts: rect(acts),
            actsVisible: acts
              ? getComputedStyle(acts).visibility === 'visible' && getComputedStyle(acts).opacity !== '0'
              : null,
            background: style?.backgroundColor,
            border: style?.borderColor,
            tone: cardEl?.getAttribute('data-tone'),
            boxShadow: style?.boxShadow,
            plusControls: message.querySelectorAll('.field-add, [data-act="fieldAddToggle"]').length,
            text: message.innerText,
            contextToggles: disclosure,
            foldToggles: toggle ? 1 : 0,
            contextOpen: message.querySelector('.ws-fold-h')?.getAttribute('aria-expanded') ?? null,
            buttons: [...message.querySelectorAll('button')].map((el) => el.textContent?.trim()).filter(Boolean),
          };
        });

      const setMode = async (mode) => {
        await page.evaluate((value) => {
          A.set({ path: 's.tweaks.theme', v: value });
          render(true);
        }, mode);
        await page.waitForTimeout(250);
      };
      const clearTransientHover = async () => {
        await page.evaluate(() => {
          document.activeElement?.blur();
          document.querySelectorAll('.cafe-m.tap-on').forEach((element) => element.classList.remove('tap-on'));
        });
      };
      const shot = async (name, options = {}) => {
        await page.screenshot({ path: path.join(out, name), ...options });
        report.frames.push(name);
      };

      for (const mode of ['light', 'dark']) {
        await setMode(mode);
        await card.scrollIntoViewIfNeeded();
        await page.mouse.move(0, 0);
        await clearTransientHover();
        // The hover toolbar fades out after --reveal-hold + --reveal-fade.
        await page.waitForTimeout(1200);
        report.measurements.push({ mode, state: 'normal', ...(await measure()) });
        await shot(`frustration-card-${mode}-normal.png`);
        await card.locator('.vw-card').screenshot({ path: path.join(out, `frustration-card-${mode}-card.png`) });
        report.frames.push(`frustration-card-${mode}-card.png`);

        await card.hover();
        await page.waitForTimeout(700);
        const hovered = await measure();
        report.measurements.push({ mode, state: 'hover', ...hovered });
        await shot(`frustration-card-${mode}-hover.png`);
        assert.ok(hovered.acts, 'hovering the message shows its action toolbar');
        assert.ok(hovered.actsVisible, 'the hover toolbar is visible');
        const overlaps = (a, b) =>
          !!a && !!b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
        assert.equal(
          overlaps(hovered.acts, hovered.head),
          false,
          `${mode}: hover toolbar must not cover the author row`,
        );
        assert.equal(
          overlaps(hovered.acts, hovered.title),
          false,
          `${mode}: hover toolbar must not cover the card title`,
        );
        assert.equal(hovered.plusControls, 0, `${mode}: no stray add-field "+" control inside the card`);
        assert.equal(/^(?:🐱|👤|⚙️)\s*$/mu.test(hovered.text), false, `${mode}: no emoji-only zombie rows`);
        assert.ok(hovered.card && hovered.card.width >= 420, `${mode}: card is wide enough (${hovered.card?.width}px)`);
        assert.ok(hovered.foldToggles === 0, `${mode}: no orphan centered fold caret`);
        assert.equal(hovered.tone, 'warn', `${mode}: the warning tone comes from card tokens`);
        assert.notEqual(hovered.boxShadow, 'none', `${mode}: the warning tone draws its left accent bar`);
        assert.ok(hovered.text.includes('额度会在下一次窗口重置'), `${mode}: the hint is on the first screen`);
        assert.equal(hovered.text.includes('quota_exceeded'), false, `${mode}: diagnostics stay folded`);

        const contextButton = card.getByRole('button', { name: /查看上下文|context/i }).first();
        if (await contextButton.count()) {
          await contextButton.click();
          await page.waitForTimeout(200);
          const expanded = await measure();
          report.measurements.push({ mode, state: 'expanded', ...expanded });
          await shot(`frustration-card-${mode}-expanded.png`);
          await card.locator('.vw-card').screenshot({
            path: path.join(out, `frustration-card-${mode}-card-expanded.png`),
          });
          report.frames.push(`frustration-card-${mode}-card-expanded.png`);
          assert.equal(expanded.contextOpen, 'true', `${mode}: the context disclosure opens`);
          await contextButton.click();
          await page.waitForTimeout(200);
        }
      }

      await page.setViewportSize({ width: 390, height: 900 });
      await setMode('light');
      await card.scrollIntoViewIfNeeded();
      await clearTransientHover();
      await page.waitForTimeout(1200);
      report.measurements.push({ viewport: 390, state: 'normal', ...(await measure()) });
      await shot('frustration-card-mobile-normal.png');

      // Neutral issueReport handoff: the same card confirm must open whichever
      // mutually-exclusive feedback variant is installed, and stay local when none is.
      for (const [variant, pk, popup] of [
        ['public', 'official.feedback', 'feedback'],
        ['intern', 'official.feedback-intern', 'feedbackIntern'],
        ['none', '', ''],
      ]) {
        await page.goto(`https://frustration-card.test/?intentVariant=${variant}`);
        await page.waitForFunction('window.themeReady || window.themeError');
        assert.equal(await page.evaluate('window.themeError'), undefined, `${variant}: the fixture boots`);
        const intentCard = page.locator('.cafe-m[data-mid="frustration-1"]');
        await intentCard.waitFor({ state: 'visible' });
        await intentCard.scrollIntoViewIfNeeded();
        await page.mouse.move(0, 0);
        await page.waitForTimeout(1200);
        const confirm = intentCard.getByRole('button', { name: /记录问题|去反馈/ });
        assert.equal(await confirm.count(), 1, `${variant}: the primary action is available`);
        await confirm.click();
        await page.waitForTimeout(600);
        const intentState = await page.evaluate(() => ({
          popOn: { ...S.popOn },
          intents: Object.fromEntries(
            Object.entries(S.plug || {}).map(([plugin, value]) => [plugin, value['intent.issueReport']]),
          ),
        }));
        if (variant === 'none') {
          assert.equal(intentState.popOn[popup], undefined, 'no plugin: no panel is opened');
          assert.deepEqual(Object.values(intentState.intents).filter(Boolean), [], 'no plugin: no prefill stashed');
        } else {
          assert.equal(intentState.popOn[popup], true, `${variant}: the declared panel opens`);
          const prefill = intentState.intents[pk];
          assert.ok(prefill, `${variant}: the prefill lands in the plugin state`);
          assert.equal(prefill.source, 'auto-diagnostic');
          assert.equal(prefill.issueId, 'fi_card_ux');
          assert.match(String(prefill.detailsMarkdown), /quota_exceeded/);
        }
        report.checks.push(`issueReport ${variant}`);
        await shot(`intent-${variant}.png`);
      }
      assert.deepEqual(report.errors, []);
    } finally {
      await browser.close();
      await fs.writeFile(path.join(out, 'frustration-card-report.json'), JSON.stringify(report, null, 2));
    }
    console.log(JSON.stringify(report.measurements, null, 2));
  },
);
