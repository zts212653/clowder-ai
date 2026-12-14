import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, extname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import {
  history,
  nativeSessionId,
  openAgentPluginLifecycleHost,
  ref,
} from './fixtures/agent-plugin-lifecycle-host.mjs';

const web = fileURLToPath(new URL('../../', import.meta.url));
const publicRoot = join(web, 'public');
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve('vitest/package.json'))('vite');
const catId = 'codex';
const origin = 'https://agent-plugin-lifecycle.test';
const hostRoute = /^\/api\/(?:agent-providers|local-sessions|plugin-manager)(?:\/|$)/;
const themeAssetPrefix = '/api/console-themes/packages/default/assets/';

async function serveBrowserFixture(route, responses) {
  const { origin: source, pathname } = new URL(route.request().url());
  if (source !== origin) return route.abort();
  const response = responses.get(pathname);
  if (response) return route.fulfill(response);
  const path = pathname.startsWith(themeAssetPrefix)
    ? join(publicRoot, 'pdl/themes/default/assets', basename(decodeURIComponent(pathname)))
    : join(publicRoot, pathname);
  if (!(await stat(path).catch(() => null))?.isFile()) return route.fulfill({ status: 404 });
  const contentType = { '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }[extname(path)];
  return route.fulfill({ path, ...(contentType ? { contentType } : {}) });
}

test(
  'disable and uninstall remove Agent choices and history without breaking the conversation',
  { timeout: 180_000 },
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
    const responses = new Map([
      ['/', { contentType: 'text/html', body: html }],
      ['/fixture.js', { contentType: 'text/javascript', body: bundle }],
      ['/api/console-themes/packages', { json: [] }],
      ['/api/console-themes/packages/default', { json: defaultTheme }],
    ]);
    const browser = await chromium.launch({ headless: true });
    try {
      for (const finalState of ['disabled', 'uninstalled']) {
        await t.test(finalState, async (scenario) => {
          const host = await openAgentPluginLifecycleHost(scenario, catId);
          const context = await browser.newContext();
          scenario.after(() => context.close());
          let retired = false;
          const errors = [];
          const retiredRequests = [];
          const notFound = [];
          await context.addInitScript(
            ({ ref }) => {
              let fixture;
              window.addEventListener('cat-cafe:plugin-operation-changed', (event) => {
                window.clowderChat.emit(event.type, event.detail);
              });
              async function api(path, body) {
                const response = await fetch(
                  path,
                  body === undefined
                    ? {}
                    : {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify(body),
                      },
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
                    clientId: 'kimi',
                    configurationSource: 'native_tool',
                  });
                  const originalGet = port.get;
                  port.get = (path, params) =>
                    /^\/api\/(?:local-sessions|plugin-manager)(?:\/|$)/.test(path)
                      ? api(path)
                      : originalGet(path, params);
                  const originalAction = port.action;
                  port.action = async (name, args) => {
                    switch (name) {
                      case 'memberRuntimeModels':
                        return api('/api/agent-providers/models', { ref });
                      case 'settingsPluginsRead':
                        return api('/api/plugin-manager/plugins');
                      case 'membersRead':
                        break;
                      default:
                        return originalAction(name, args);
                    }
                    const { libraries, implicitBindings } = await api('/api/agent-providers');
                    const form = chatRead('memberSettings').cats[0].form;
                    return {
                      blank: form,
                      codex: {},
                      strategies: [],
                      templates: [],
                      accounts: [],
                      clients: [{ id: 'kimi', label: 'Kimi', carriers: [['cli', 'CLI']], accounts: [] }],
                      libraries,
                      runtimes: libraries.flatMap(({ clients }) =>
                        clients
                          .filter((entry) => entry.available)
                          .map((entry) => ({
                            id: entry.ref,
                            label: entry.name,
                            clientId: entry.clientId,
                            installed: true,
                            memberCarriers: entry.carriers,
                            isFirstParty: entry.isFirstParty,
                            form,
                          })),
                      ),
                      implicitBindings,
                      dshMembers: [],
                    };
                  };
                },
              });
            },
            { ref },
          );
          await context.route('**/*', (route) => serveBrowserFixture(route, responses));
          await context.route(
            (url) => url.origin === origin && hostRoute.test(url.pathname),
            async (route) => {
              const request = route.request();
              const { pathname, search } = new URL(request.url());
              if (
                retired &&
                (pathname === '/api/agent-providers/models' || pathname.startsWith(`/api/local-sessions/${catId}`))
              )
                retiredRequests.push(pathname);
              const response = await host.inject({
                url: pathname + search,
                method: request.method(),
                payload: request.postDataJSON() ?? undefined,
              });
              return route.fulfill({ status: response.statusCode, json: response.json() });
            },
          );
          const [memberPage, chatPage] = await Promise.all([context.newPage(), context.newPage()]);
          for (const page of [memberPage, chatPage]) {
            page.setDefaultTimeout(10_000);
            page.on('pageerror', (error) => errors.push(error.stack ?? error.message));
            page.on('response', (response) => {
              if (response.status() === 404) notFound.push(new URL(response.url()).pathname);
            });
            await page.goto(`${origin}/#chat-pdl-test`);
            await page.waitForFunction('window.themeReady || window.themeError');
            assert.equal(await page.evaluate('window.themeError'), undefined);
          }
          await memberPage.evaluate("go('member-codex')");
          await memberPage.waitForFunction('VM.member()?.form?.preferences?.catalogRead === true');
          await chatPage.evaluate("go('home')");
          await chatPage.locator('[data-act="modal"][data-v="import"]').click();
          await chatPage.getByText(history, { exact: true }).waitFor();

          const changed = await host.change(finalState);
          retired = true;
          for (const page of [memberPage, chatPage])
            await page.evaluate(
              (detail) => window.dispatchEvent(new CustomEvent('cat-cafe:plugin-operation-changed', { detail })),
              changed,
            );
          await memberPage.waitForFunction('VM.member()?.form?.preferences?.catalogRead === false');
          await memberPage.locator('#f-runtime').waitFor({ state: 'hidden' });
          await memberPage.locator('[data-view="page.member"]').waitFor();
          assert.equal(await memberPage.evaluate('VM.member().form.runtimeChoice'), ref);
          await chatPage.getByText(history, { exact: true }).waitFor({ state: 'hidden' });
          await chatPage.evaluate((id) => A.cafeImVerify({ v: id }), nativeSessionId);
          await chatPage.evaluate("CS.modal = null; go('chat-pdl-test'); render(true)");
          await chatPage.locator('#chat-input').waitFor();
          await chatPage.locator('#stream').getByText('消息已接入', { exact: true }).waitFor();
          assert.deepEqual(errors, [], finalState);
          assert.deepEqual(retiredRequests, [], finalState);
          assert.deepEqual(notFound, [], finalState);
        });
      }
    } finally {
      await browser.close();
    }
  },
);
