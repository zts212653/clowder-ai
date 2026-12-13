import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, extname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

// The production PDL app, default theme, and dsh-system package are real; only the Host is a fixture.
// This proves that only the member editor demands a model catalog: the settings landing list, ext
// list/detail switching and a plugin console reading host.members demand none, and returning to the
// same editor context reuses the fresh success until an explicit recheck.
const web = fileURLToPath(new URL('../../', import.meta.url));
const publicRoot = join(web, 'public');
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve('vitest/package.json'))('vite');
const origin = 'https://member-model-request-isolation.test';
const themeAssetPrefix = '/api/console-themes/packages/default/assets/';

const plugin = {
  pluginId: 'fixture.members',
  displayName: 'Member fixture plugin',
  source: { kind: 'catalog', trust: 'official' },
  category: 'other',
  summaryZh: '',
  keywords: [],
  capabilityTags: [],
  platforms: ['win32', 'darwin', 'linux'],
  artifact: 'installed',
  intent: 'enabled',
  live: 'running',
  config: 'ready',
  auth: 'not-required',
  installedVersion: '1.0.0',
  availableVersion: '1.0.0',
  consolePdl: 'none',
  packageDigest: 'fixture-digest',
  actions: { install: false, setEnabled: true, uninstall: true, blockingReasons: [] },
  configFields: [],
  contributions: [],
};

async function serveBrowserFixture(route, responses) {
  const { origin: source, pathname } = new URL(route.request().url());
  if (source !== origin) return route.abort();
  const response = responses.get(pathname);
  if (response) return route.fulfill(response);
  const path = pathname.startsWith(themeAssetPrefix)
    ? join(publicRoot, 'pdl/themes/default/assets', basename(decodeURIComponent(pathname)))
    : join(publicRoot, pathname);
  if (!(await stat(path).catch(() => null))?.isFile()) return route.fulfill({ status: 404 });
  const contentType = {
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.png': 'image/png',
  }[extname(path)];
  return route.fulfill({ path, ...(contentType ? { contentType } : {}) });
}

test(
  'member model catalogs are demanded only by the member editor, not settings/ext switching',
  { timeout: 180_000 },
  async (t) => {
    const apiRequire = createRequire(new URL('../../../api/package.json', import.meta.url));
    t.after(apiRequire('tsx/esm/api').register());
    const { listPackages, readPackage, themeRoots } = await import(
      '../../../api/src/domains/console-themes/packages.ts'
    );
    const themes = themeRoots(join(web, 'node_modules/fixture-owner'), join(publicRoot, 'pdl/themes'));
    const defaultTheme = await readPackage(themes, 'default');
    const dshSystemTheme = await readPackage(themes, 'dsh-system');
    const order = JSON.parse(await readFile(join(publicRoot, 'pdl/load-order.json'), 'utf8'));
    const assets = await readFile(join(web, 'src/pdl/pdl-assets.ts'), 'utf8');
    const scripts = [
      ...order.scripts.map((file) => `/pdl/${file}`),
      ...Array.from(assets.matchAll(/'(\/pdl-app\/[^']+)'/g), ([, file]) => file),
    ];
    const result = await build({
      root: web,
      configFile: false,
      logLevel: 'silent',
      esbuild: { jsx: 'automatic' },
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
      ['/api/console-themes/packages', { json: { packages: [] } }],
      ['/api/console-themes/packages/default', { json: defaultTheme }],
    ]);
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext();
      const modelPosts = [];
      const pageErrors = [];
      await context.addInitScript(() => {
        let fixture;
        window.__memberModelBodies = [];
        Object.defineProperty(window, 'fixturePort', {
          configurable: true,
          get: () => fixture,
          set(port) {
            fixture = port;
            const catalogRefs = ['plugin:fixture.one/local', 'plugin:fixture.two/local', 'plugin:fixture.three/local'];
            const catalogCats = catalogRefs.map((ref, index) => ({
              id: ['one', 'two', 'three'][index],
              name: 'Member ' + (index + 1),
              displayName: 'Member ' + (index + 1),
              nickname: 'Member ' + (index + 1),
              mentionPatterns: ['@' + ['one', 'two', 'three'][index]],
              color: { primary: '#5B8C5A', secondary: '#D4E6D3' },
              avatar: index === 0 ? '/avatars/family/opus55.png' : '',
              clientId: 'kimi',
              carrier: 'cli',
              agentProvider: ref,
              configurationSource: 'native_tool',
              accountRef: '',
              defaultModel: '',
              roster: { family: 'maine-coon', roles: [], lead: false, available: true, evaluation: '' },
            }));
            port.data = {
              ...port.data,
              chat: {
                ...port.data.chat,
                cats: [
                  {
                    id: 'codex',
                    name: 'Codex',
                    displayName: 'Codex',
                    nickname: 'Codex',
                    mentionPatterns: ['@codex'],
                    color: { primary: '#527b99', secondary: '#e8eff5' },
                    avatar: '',
                    clientId: 'openai',
                    carrier: 'app_server',
                    configurationSource: 'native_tool',
                    accountRef: '',
                    defaultModel: 'GPT',
                    isDefaultResponder: true,
                    roster: { family: 'maine-coon', roles: [], lead: false, available: true, evaluation: '' },
                  },
                  ...catalogCats,
                ],
              },
            };
            const originalAction = port.action;
            const originalGet = port.get;
            port.get = (path, params, options) =>
              path === '/api/agent-providers' ? api('/api/agent-providers') : originalGet(path, params, options);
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
            port.action = async (name, args, ...rest) => {
              if (name === 'memberRuntimeModels') {
                window.__memberModelBodies.push(JSON.parse(args.value));
                return api('/api/agent-providers/models', JSON.parse(args.value));
              }
              if (name === 'membersRead') {
                const form = chatRead('memberSettings').cats[0].form;
                return {
                  blank: form,
                  codex: { sandboxMode: 'workspace-write', approvalPolicy: 'on-request' },
                  strategies: [],
                  templates: [],
                  accounts: [],
                  clients: [],
                  libraries: [],
                  dshMembers: [],
                  owner: { name: 'Owner', mentionPatterns: ['@owner'] },
                  runtimes: catalogRefs.map((ref, index) => ({
                    id: ref,
                    label: 'Member ' + (index + 1),
                    clientId: 'kimi',
                    installed: true,
                    isFirstParty: true,
                    memberCarriers: ['cli'],
                    form: { ...form, acpAgentProvider: ref, clientId: 'kimi', carrier: 'cli' },
                  })),
                };
              }
              if (name === 'memberVoicesRead') return [];
              if (name === 'memberCanonRead') return { bound: false, versions: [] };
              return originalAction(name, args, ...rest);
            };
          },
        });
      });
      await context.route('**/*', (route) => serveBrowserFixture(route, responses));
      await context.route(
        (url) => url.origin === origin && url.pathname.startsWith('/api/'),
        async (route) => {
          const { pathname } = new URL(route.request().url());
          if (pathname.startsWith(themeAssetPrefix)) return route.fallback();
          if (pathname.startsWith('/api/console-themes/')) {
            const response = responses.get(pathname);
            return response ? route.fulfill(response) : route.fulfill({ status: 404 });
          }
          if (pathname === '/api/plugin-manager/plugins') return route.fulfill({ json: { plugins: [plugin] } });
          if (pathname === '/api/plugin-manager/initial-setup')
            return route.fulfill({ json: { status: 'complete', completed: 0, total: 0 } });
          if (pathname === '/api/agent-providers') return route.fulfill({ json: { libraries: [] } });
          if (pathname === '/api/agent-providers/models')
            return route.fulfill({
              json: {
                status: 'configured',
                models: [{ value: 'fixture-model', label: 'Fixture model' }],
                defaultModel: 'fixture-model',
                defaultModelLabel: 'Fixture model',
              },
            });
          return route.fulfill({ json: {} });
        },
      );
      const page = await context.newPage();
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (error) => pageErrors.push(error.stack ?? error.message));
      page.on('request', (request) => {
        const { pathname } = new URL(request.url());
        if (pathname === '/api/agent-providers/models' && request.method() === 'POST')
          modelPosts.push(request.postDataJSON());
      });
      await page.goto(`${origin}/#chat-pdl-test`);
      await page.waitForFunction('window.themeReady || window.themeError');
      assert.equal(await page.evaluate('window.themeError'), undefined);
      const bodies = () => page.evaluate('window.__memberModelBodies.length');

      // Startup and the settings landing (the member list) never start a plugin catalog probe: the
      // list is an identity surface, only the member editor reads a catalog. Settings -> plugin
      // extension is the reported cold-open path.
      assert.equal(await bodies(), 0, 'startup must not probe member catalogs');
      await page.evaluate("go('members')");
      await page.waitForFunction('VM.members()?.rows?.length === 4');
      assert.equal(await bodies(), 0, 'the settings landing must not probe plugin member catalogs');
      await page.evaluate('VM.members(); VM.members(); render(true)');
      await page.waitForTimeout(100);
      assert.equal(await bodies(), 0, 'repeated renders of the settings landing demand no catalog');

      const openedAt = Date.now();
      await page.evaluate("go('ext')");
      await page.waitForFunction('VM.ext()?.picked === false');
      await page.evaluate("go('extItem-" + plugin.pluginId + "')");
      await page.waitForFunction('VM.ext()?.sel?.key === ' + JSON.stringify(plugin.pluginId));
      assert.ok(Date.now() - openedAt < 2_000, 'opening the plugin extension from settings stays under 2s');

      // Three serial settings -> ext list/detail switches still demand no member model catalog.
      for (let i = 0; i < 3; i++) {
        await page.evaluate("go('members')");
        await page.waitForFunction('VM.members()?.rows?.length === 4');
        await page.evaluate("go('ext')");
        await page.waitForFunction('VM.ext()?.picked === false');
        await page.evaluate("go('extItem-" + plugin.pluginId + "')");
        await page.waitForFunction('VM.ext()?.sel?.key === ' + JSON.stringify(plugin.pluginId));
      }
      await page.waitForTimeout(100);
      const onExt = await bodies();
      assert.equal(onExt, 0, 'switching settings/ext must not demand plugin member catalogs');

      for (let i = 0; i < 3; i++) {
        await page.evaluate("go('ext')");
        await page.waitForFunction('VM.ext()?.picked === false');
        await page.evaluate("go('extItem-" + plugin.pluginId + "')");
        await page.waitForFunction('VM.ext()?.sel?.key === ' + JSON.stringify(plugin.pluginId));
      }
      await page.waitForTimeout(100);
      assert.equal(await bodies(), onExt, 'switching ext list/detail must not demand member catalogs');

      // A picker retained from a previous cafe screen is not a visible member-selection surface on
      // settings. Its render used to add every member's catalog to the Host demand set.
      await page.evaluate("CS.pop={kind:'target',i:0,up:true,span:5}; render(true)");
      await page.waitForTimeout(150);
      assert.equal(await bodies(), onExt, 'a retained picker on ext must not demand member catalogs');

      for (let i = 0; i < 3; i++) {
        await page.evaluate("go('ext')");
        await page.waitForFunction('VM.ext()?.picked === false');
        await page.evaluate("go('extItem-" + plugin.pluginId + "')");
        await page.waitForFunction('VM.ext()?.sel?.key === ' + JSON.stringify(plugin.pluginId));
      }
      await page.waitForTimeout(100);
      assert.equal(await bodies(), onExt, 'ext switching with a retained picker must not demand member catalogs');
      await page.evaluate('CS.pop=null; render(true)');

      // A plugin console may read host.members on its own page; that identity projection still must
      // not probe a catalog.
      await page.evaluate('VM.members()');
      await page.waitForTimeout(150);
      assert.equal(await bodies(), onExt, 'a plugin console reading host.members must not demand catalogs');

      // The member editor is the model-displaying surface: it demands exactly its own catalog.
      await page.evaluate("go('member-one')");
      await page.waitForFunction('VM.member()?.form?.preferences?.catalogRead === true');
      await page.waitForFunction(`window.__memberModelBodies.length === ${onExt + 1}`);
      const onMember = await bodies();
      assert.equal(
        (await page.evaluate('window.__memberModelBodies.at(-1)')).ref,
        'plugin:fixture.one/local',
        'the member editor reads only its own adapter catalog',
      );

      // Three serial member/plugin switches reuse the fresh success instead of probing again.
      for (let i = 0; i < 3; i++) {
        await page.evaluate("go('ext')");
        await page.waitForFunction('VM.ext()?.picked === false');
        await page.evaluate("go('extItem-" + plugin.pluginId + "')");
        await page.waitForFunction('VM.ext()?.sel?.key === ' + JSON.stringify(plugin.pluginId));
        await page.evaluate("go('member-one')");
        await page.waitForFunction('VM.member()?.form?.preferences?.catalogRead === true');
      }
      await page.waitForTimeout(150);
      assert.equal(await bodies(), onMember, 'three serial member/ext switches reuse the fresh catalog');

      // An explicit recheck still reaches the Host even though the same catalog is in hand.
      await page.evaluate('A.memberCatalogRefresh()');
      await page.waitForFunction(`window.__memberModelBodies.length === ${onMember + 1}`);
      const last = await page.evaluate('window.__memberModelBodies.at(-1)');
      assert.equal(last.refresh, true, 'an explicit model recheck must still reach the Host');
      await page.waitForTimeout(100);
      assert.equal(modelPosts.length, await bodies(), 'every member catalog action became a real POST to the Host');
      assert.ok(modelPosts.some((body) => body.refresh === true));
      assert.deepEqual(pageErrors, []);

      // Regression: the identity block must paint a configured member avatar as the real image.
      // Both the bundled default theme and the dsh-system token package render the same member
      // settings surface, so neither may fall back to the initial-letter circle.
      const memberAvatarPath = '/avatars/family/opus55.png';
      const renderedIdentityAvatar = () =>
        page.evaluate(() => {
          const avatar = document.querySelector('#ms-identity .ava-up .avatar[data-kind="member"]');
          if (!avatar) return null;
          return {
            dataImg: avatar.hasAttribute('data-img'),
            text: avatar.textContent.trim(),
            customImage: avatar.style.getPropertyValue('--av-img'),
            paintedImage: getComputedStyle(avatar, '::before').backgroundImage,
          };
        });
      const assertIdentityAvatar = async (theme) => {
        assert.equal(await page.evaluate('pdlThemes().active'), theme);
        await page.evaluate("go('member-one')");
        await page.waitForFunction(`VM.member()?.form?.d?.avatarPath === ${JSON.stringify(memberAvatarPath)}`);
        await page.waitForFunction('document.querySelector(\'#ms-identity .ava-up .avatar[data-kind="member"]\')');
        const avatar = await renderedIdentityAvatar();
        assert.ok(avatar, `${theme} renders the member settings identity avatar`);
        assert.equal(avatar.dataImg, true, `${theme} marks the identity avatar as an image`);
        assert.equal(avatar.text, '', `${theme} must not draw the initial-letter fallback over the image`);
        assert.match(avatar.customImage, /\/avatars\/family\/opus55\.png/);
        assert.match(avatar.paintedImage, /\/avatars\/family\/opus55\.png/);
      };

      await assertIdentityAvatar('sys:1');

      // dsh-system is a token overlay on the same bundled default base. Activate it like a real
      // owner would, boot the app again, and verify the identity image once more.
      responses.set('/api/console-themes/packages', { json: { packages: await listPackages(themes) } });
      responses.set('/api/console-themes/packages/dsh-system', { json: dshSystemTheme });
      await page.reload();
      await page.waitForFunction('window.themeReady || window.themeError');
      assert.equal(await page.evaluate('window.themeError'), undefined);
      await assertIdentityAvatar('pkg:dsh-system');
      assert.deepEqual(pageErrors, []);
      await context.close();
    } finally {
      await browser.close();
    }
  },
);
