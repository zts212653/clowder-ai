import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, extname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const web = fileURLToPath(new URL('../../', import.meta.url));
const publicRoot = join(web, 'public');
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve('vitest/package.json'))('vite');
const pluginId = 'fixture.native-agent';
const ref = `plugin:${pluginId}/native`;
const label = 'Fixture native client';
const history = 'Fixture imported session preview';
const origin = 'https://agent-plugin-lifecycle.test';

test(
  'disable and uninstall remove Agent choices and history without breaking the conversation',
  { timeout: 120_000 },
  async (t) => {
    const apiRequire = createRequire(new URL('../../../api/package.json', import.meta.url));
    t.after(apiRequire('tsx/esm/api').register());
    const { readPackage, themeRoots } = await import('../../../api/src/domains/console-themes/packages.ts');
    const themes = themeRoots(join(web, 'node_modules/fixture-owner'), join(publicRoot, 'pdl/themes'));
    const defaultTheme = await readPackage(themes, 'default');
    const order = JSON.parse(await readFile(join(publicRoot, 'pdl/load-order.json'), 'utf8'));
    const runtime = await readFile(join(web, 'src/pdl/runtime.ts'), 'utf8');
    const scripts = [
      ...order.scripts.map((file) => `/pdl/${file}`),
      ...Array.from(runtime.matchAll(/'(\/pdl-app\/[^']+)'/g), ([, file]) => file),
    ];
    const result = await build({
      root: web,
      configFile: false,
      logLevel: 'silent',
      resolve: { alias: { '@': join(web, 'src') } },
      define: { 'process.env.NODE_ENV': '"test"' },
      build: {
        write: false,
        minify: false,
        rollupOptions: {
          input: join(web, 'test/browser/fixtures/default-theme-release.ts'),
          output: { format: 'iife', inlineDynamicImports: true },
        },
      },
    });
    const bundle = result.output.find((entry) => entry.type === 'chunk').code;
    const html = [
      '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">',
      ...order.styles.map((file) => `<link rel="stylesheet" href="/pdl/${file}">`),
      '<div id="app"></div>',
      ...scripts.map((file) => `<script src="${file}"></script>`),
      '<script src="/fixture.js"></script>',
    ].join('');
    const browser = await chromium.launch({ headless: true });
    try {
      for (const finalState of ['disabled', 'uninstalled']) {
        const context = await browser.newContext();
        try {
          let lifecycle = 'enabled';
          const errors = [];
          const retiredRequests = [];
          const notFound = [];
          await context.addInitScript(
            ({ ref, pluginId, label }) => {
              let fixture;
              async function api(path, body) {
                const response = await fetch(
                  path,
                  body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) },
                );
                if (!response.ok) throw new Error(`${response.status} ${path}`);
                return response.json();
              }
              Object.defineProperty(window, 'fixturePort', {
                get: () => fixture,
                set(port) {
                  fixture = port;
                  Object.assign(port.data.chat.cats[0], {
                    agentProvider: ref,
                    carrier: 'cli',
                    clientId: 'openai',
                    configurationSource: 'native_tool',
                  });
                  const originalGet = port.get;
                  port.get = (path, params) =>
                    path.startsWith('/api/local-sessions') ? api(path) : originalGet(path, params);
                  const originalAction = port.action;
                  port.action = async (name, args) => {
                    if (name === 'memberRuntimeModels') return api('/api/cats/runtime-models', JSON.parse(args.value));
                    if (name === 'settingsPluginsRead') return [];
                    if (name !== 'membersRead') return originalAction(name, args);
                    const { state } = await api('/api/fixture/agent');
                    const installed = state !== 'uninstalled';
                    const available = state === 'enabled';
                    const form = chatRead('memberSettings').cats[0].form;
                    return {
                      blank: form,
                      codex: {},
                      strategies: [],
                      templates: [],
                      accounts: [],
                      clients: [{ id: 'openai', label: 'CLI', carriers: [['cli', 'CLI']], accounts: [] }],
                      libraries: installed ? [{ pluginId, clients: [{ ref, available }] }] : [],
                      runtimes: available
                        ? [{ id: ref, label, clientId: 'openai', installed: true, memberCarriers: ['cli'], form }]
                        : [],
                      implicitBindings: [],
                      dshMembers: [],
                    };
                  };
                },
              });
            },
            { ref, pluginId, label },
          );
          await context.route('**/*', async (route) => {
            const request = route.request();
            const { origin: source, pathname } = new URL(request.url());
            if (source !== origin) return route.abort();
            if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
            if (pathname === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
            if (pathname === '/api/console-themes/packages') return route.fulfill({ json: [] });
            if (pathname === '/api/console-themes/packages/default') return route.fulfill({ json: defaultTheme });
            if (pathname.startsWith('/api/console-themes/packages/default/assets/'))
              return route.fulfill({
                path: join(publicRoot, 'pdl/themes/default/assets', basename(decodeURIComponent(pathname))),
              });
            if (pathname === '/api/fixture/agent') return route.fulfill({ json: { state: lifecycle } });
            if (pathname === '/api/local-sessions')
              return route.fulfill({ json: { catIds: lifecycle === 'enabled' ? ['codex'] : [] } });
            if (pathname === '/api/cats/runtime-models' || pathname.startsWith('/api/local-sessions/codex')) {
              if (lifecycle !== 'enabled') {
                retiredRequests.push(pathname);
                return route.fulfill({ status: 404, json: { error: 'Fixture adapter is unavailable' } });
              }
              if (pathname === '/api/cats/runtime-models') return route.fulfill({ json: { models: [] } });
              return route.fulfill({ json: { sessions: [{ sessionId: 'fixture-session', firstPrompt: history }] } });
            }
            const path = join(publicRoot, pathname);
            if (!(await stat(path).catch(() => null))?.isFile()) return route.fulfill({ status: 404 });
            const contentType = { '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }[
              extname(path)
            ];
            return route.fulfill({ path, ...(contentType ? { contentType } : {}) });
          });
          const [memberPage, chatPage] = await Promise.all([context.newPage(), context.newPage()]);
          for (const page of [memberPage, chatPage]) {
            page.setDefaultTimeout(10_000);
            page.on('pageerror', (error) => errors.push(error.message));
            page.on('response', (response) => {
              if (response.status() === 404) notFound.push(new URL(response.url()).pathname);
            });
            await page.goto(`${origin}/#chat-pdl-test`);
            await page.waitForFunction('window.themeReady || window.themeError');
            assert.equal(await page.evaluate('window.themeError'), undefined);
          }
          await memberPage.evaluate("go('member-codex')");
          await memberPage.waitForFunction('VM.member()?.form?.hasPluginRuntimes === true');
          await memberPage.getByText(ref, { exact: true }).waitFor();
          await chatPage.evaluate("go('home')");
          await chatPage.locator('[data-act="modal"][data-v="import"]').click();
          await chatPage.getByText(history, { exact: true }).waitFor();

          lifecycle = finalState;
          for (const page of [memberPage, chatPage])
            await page.evaluate(
              (pluginId) => window.clowderChat.emit('cat-cafe:plugin-operation-changed', { pluginId }),
              pluginId,
            );
          await memberPage.getByText(ref, { exact: true }).waitFor({ state: 'hidden' });
          await memberPage.locator('[data-view="page.member"]').waitFor();
          assert.equal(await memberPage.evaluate('VM.member().form.runtimeChoice'), ref);
          await chatPage.getByText(history, { exact: true }).waitFor({ state: 'hidden' });
          await chatPage.evaluate("A.cafeImVerify({ v: 'fixture-session' })");
          await chatPage.evaluate("CS.modal = null; go('chat-pdl-test'); render(true)");
          await chatPage.locator('#chat-input').waitFor();
          await chatPage.locator('#stream').getByText('消息已接入', { exact: true }).waitFor();
          assert.deepEqual(errors, [], finalState);
          assert.deepEqual(retiredRequests, [], finalState);
          assert.deepEqual(notFound, [], finalState);
        } finally {
          await context.close();
        }
      }
    } finally {
      await browser.close();
    }
  },
);
