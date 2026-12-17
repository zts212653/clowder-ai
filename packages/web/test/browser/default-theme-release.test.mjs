import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyPluginLifecycle } from './default-theme-plugin-lifecycle.mjs';

test('bundled theme supports customization and plugin lifecycle', { timeout: 90000 }, async (t) => {
  const apiRequire = createRequire(new URL('../../../api/package.json', import.meta.url));
  const unregister = apiRequire('tsx/esm/api').register();
  t.after(unregister);
  const { listPackages, readPackage, themeRoots } = await import('../../../api/src/domains/console-themes/packages.ts');
  const root = fileURLToPath(new URL('../../../../', import.meta.url)),
    out = process.env.DEFAULT_THEME_EVIDENCE_DIR || (await fs.mkdtemp(path.join(tmpdir(), 'default-theme-release-')));
  if (!process.env.DEFAULT_THEME_EVIDENCE_DIR) t.after(() => fs.rm(out, { recursive: true, force: true }));
  await fs.mkdir(out, { recursive: true });
  const require = createRequire(path.join(root, 'packages/web/package.json'));
  const { chromium } = require('playwright');
  const { build } = createRequire(require.resolve('vitest/package.json'))('vite');
  const order = JSON.parse(await fs.readFile(path.join(root, 'packages/web/public/pdl/load-order.json'), 'utf8'));
  // pdl-assets.ts is the one manifest for the engine and app scripts; runtime.ts only re-exports it.
  const assets = await fs.readFile(path.join(root, 'packages/web/src/pdl/pdl-assets.ts'), 'utf8');
  const app = [...new Set([...assets.matchAll(/['"](\/pdl-app\/[^'"]+)['"]/g)].map(([, file]) => file.slice(1)))];
  assert.ok(app.length > 0, 'pdl-assets.ts must list the app layer');
  assert.ok(app.includes('pdl-app/api.js'), 'pdl-assets.ts must list the app API layer');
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
        input: path.join(root, 'packages/web/test/browser/fixtures/default-theme-release.ts'),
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
    '<script src="/proof.js"></script>';
  await fs.writeFile(path.join(out, 'proof.html'), html);
  await fs.writeFile(path.join(out, 'proof.js'), bundle);
  const roots = themeRoots(path.join(out, 'isolated-owner'), path.join(root, 'packages/web/public/pdl/themes'));
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  const report = { errors: [], checks: [], frames: [] };
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.on('pageerror', (e) => report.errors.push(e.message));
    await page.route('**/*', async (r) => {
      const u = new URL(r.request().url()),
        p = decodeURIComponent(u.pathname);
      try {
        if (p === '/') return r.fulfill({ contentType: 'text/html', body: html });
        if (p === '/proof.js') return r.fulfill({ contentType: 'text/javascript', body: bundle });
        if (p === '/api/console-themes/packages') return r.fulfill({ json: { packages: await listPackages(roots) } });
        if (p.includes('/assets/')) {
          const name = p.split('/').pop();
          const base = path.join(root, 'packages/web/public/pdl/themes/default/assets');
          const filename = (await fs.readdir(base)).find((x) => x === name || x.startsWith(name + '.'));
          return r.fulfill({
            body: await fs.readFile(path.join(base, filename)),
            contentType: filename.endsWith('.svg')
              ? 'image/svg+xml'
              : filename.endsWith('.woff2')
                ? 'font/woff2'
                : 'image/jpeg',
          });
        }
        if (p.startsWith('/api/console-themes/packages/'))
          return r.fulfill({ json: await readPackage(roots, p.split('/').pop()) });
        if (u.hostname === 'theme2286.test' && !p.includes('..')) {
          const body = await fs.readFile(path.join(root, 'packages/web/public', p));
          const ext = path.extname(p);
          return r.fulfill({
            body,
            contentType:
              {
                '.js': 'text/javascript',
                '.css': 'text/css',
                '.svg': 'image/svg+xml',
                '.woff2': 'font/woff2',
                '.png': 'image/png',
                '.jpg': 'image/jpeg',
                '.webp': 'image/webp',
              }[ext] || 'application/octet-stream',
          });
        }
        return r.fulfill({ status: 404, body: '' });
      } catch (e) {
        return r.fulfill({ status: 404, body: String(e) });
      }
    });
    await page.goto('https://theme2286.test/#chat-pdl-test');
    await page.waitForFunction('window.themeReady||window.themeError');
    assert.equal(await page.evaluate('window.themeError'), undefined);
    assert.equal(await page.evaluate('pdlThemes().active'), 'pkg:dsh-system');
    assert.equal(await page.evaluate('PDL_THEME.version'), '0.3.1');
    assert.equal(await page.evaluate('pdlThemeName()'), 'DSH Workbench · 系统底包');
    assert.deepEqual(await page.evaluate('PACK_LIST.map(p=>p.id)'), ['dsh-system']);
    const packageReads = await page.evaluate(() =>
      window.themeCalls.filter((path) => path.startsWith('/api/console-themes/packages')),
    );
    assert.ok(packageReads.includes('/api/console-themes/packages/dsh-system'));
    assert.equal(
      packageReads.some((path) => !/^\/api\/console-themes\/packages(?:\/(?:default|dsh-system))?$/.test(path)),
      false,
      'a fresh owner must not import or probe another theme package',
    );
    assert.ok(await page.locator('#chat-input').count());
    await page.waitForFunction(() => [...document.images].every((img) => img.complete && img.naturalWidth > 0));
    report.checks.push(
      'Fresh owner starts the defaultSelected built-in package without import or unrelated package request',
    );
    for (const [width, mode] of [
      [1440, 'light'],
      [1440, 'dark'],
      [390, 'light'],
      [390, 'dark'],
    ]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.evaluate((m) => {
        A.set({ path: 's.tweaks.theme', v: m });
        render(true);
      }, mode);
      await page.waitForTimeout(150);
      const frame = `chat-${width}-${mode}.png`;
      await page.screenshot({ path: path.join(out, frame) });
      report.frames.push(frame);
      assert.ok(await page.locator('#chat-input').isVisible());
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.evaluate('go("home");render(true)');
    await page.waitForFunction(() => [...document.images].every((img) => img.complete && img.naturalWidth > 0));
    await page.screenshot({ path: path.join(out, 'home.png') });
    report.frames.push('home.png');
    report.checks.push('Home and chat render at desktop/mobile widths in light and dark modes');
    await page.evaluate('go("appearance");render(true)');
    await page.getByText('DSH Workbench · 系统底包', { exact: true }).waitFor({ state: 'visible' });
    await page.screenshot({ path: path.join(out, 'appearance.png') });
    report.frames.push('appearance.png');
    report.checks.push('Appearance lists the bundled default package as DSH Workbench · 系统底包');
    await page.evaluate(
      'go("chat"); pdlDocEdit(function(full){full.tokens=full.tokens||{};full.tokens.base=Object.assign({},full.tokens.base,{"--owner-marker":"17px"});});render(true)',
    );
    const personal = await page.evaluate('pdlThemeActive()');
    assert.ok(personal.id);
    assert.equal(personal.full.tokens.base['--owner-marker'], '17px');
    assert.equal(personal.from, 'pkg:dsh-system');
    report.checks.push('Native customization creates an owner copy from the new default and retains edited token');
    await verifyPluginLifecycle(page);
    report.checks.push('Plugin route, frame, popup and bridge retire on disable and uninstall without a 404');
    assert.deepEqual(report.errors, []);
    await page.close();
  } finally {
    await browser.close();
    await fs.writeFile(path.join(out, 'browser-proof.json'), JSON.stringify(report, null, 2));
  }
  console.log(JSON.stringify(report, null, 2));
});
