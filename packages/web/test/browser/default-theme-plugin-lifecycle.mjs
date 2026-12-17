import assert from 'node:assert/strict';

export async function verifyPluginLifecycle(page) {
  page.setDefaultTimeout(8_000);
  const id = 'dev.frame-fixture';
  const url = `/api/plugin-manager/pdl/${id}`;
  const api = `/api/plugins/${id}/`;
  const settings = `/api/plugin-manager/plugins/${id}`;
  const invalidRequests = [];
  const responses404 = [];
  const requests = [];
  const row = {
    pluginId: id,
    displayName: 'Plugin Fixture',
    packageDigest: 'frame-fixture',
    artifact: 'installed',
    intent: 'disabled',
    consolePdl: 'present',
    actions: { setEnabled: true, uninstall: true },
    capabilitySummary: [],
    lifecycleRevision: 1,
  };
  const frame = { type: 'frame', src: { request: 'frame' } };
  const htmlViewFrame = { type: 'frame', src: { request: 'htmlFrame' } };
  const views = {
    'fixture.page': { ...frame, route: 'fixture-browser', bridge: { loginPopup: true, openUrl: true } },
    'fixture.html': { ...htmlViewFrame, route: 'fixture-html', bridge: { openUrl: true } },
    'fixture.htmlDenied': { ...htmlViewFrame, route: 'fixture-html-denied' },
    'fixture.dialog': { type: 'frame', popup: 'fixture-popup', src: { request: 'context' } },
  };
  const index = {
    id,
    views,
    inserts: [
      {
        id: 'fixture-entry',
        anchor: 'plugins.navigation',
        at: 'inside',
        node: { title: 'Plugin Fixture', icon: 'box', open: { node: 'fixture.page' } },
      },
      {
        id: 'fixture-popup',
        anchor: 'chat.message.actions',
        at: 'inside',
        node: {
          title: 'Plugin Popup',
          icon: 'box',
          open: {
            action: 'open',
            args: {
              node: 'fixture.dialog',
              as: 'float',
              threadId: '@threadId',
              messageId: '@messageId',
              blockId: '@blockId',
            },
          },
        },
      },
    ],
  };
  const channel = 'clowder-plugin-ui/v1';
  const publicFrame = 'https://plugin-frame-fixture.test/panel';
  const loginPage = 'https://plugin-frame-fixture.test/sign-in';
  const openedUrl = 'https://open-url-fixture.test/help';
  const popupSources = [];
  const html = `<p data-test="message">Frame ready</p>
<button id="owner" type="button">Owner operation</button>
<button id="sign-in" type="button">Sign in</button>
<button id="open-src" type="button">Open from source</button>
<script>
const channel = '${channel}';
addEventListener('message', ({ source, data }) => {
  if (source !== parent || data?.channel !== channel || data.nonce !== name) return;
  if (data.type === 'theme')
    document.querySelector('[data-test="message"]').textContent = data.theme;
  if (data.requestId === 'fixture-owner' && data.result?.body?.accepted)
    document.querySelector('#owner').textContent = 'Owner operation accepted';
  if (data.requestId === 'fixture-src')
    document.querySelector('#open-src').textContent = data.error ? 'source rejected' : 'source opened';
});
document.querySelector('#owner').onclick = () => parent.postMessage({
  channel, nonce: name, type: 'http', requestId: 'fixture-owner',
  request: { path: 'owner-action', method: 'POST', body: { requested: true } }
}, '*');
document.querySelector('#sign-in').onclick = () => window.open('${loginPage}', '_blank');
document.querySelector('#open-src').onclick = () => parent.postMessage({
  channel, nonce: name, type: 'openUrl', requestId: 'fixture-src', value: '${openedUrl}?from=src'
}, '*');
parent.postMessage({ channel, nonce: name, type: 'ready' }, '*');
</script>`;
  const openUrlHtml = `<p data-test="message">HTML frame ready</p>
<button id="open-help" type="button">Open help</button>
<button id="unsafe-url" type="button">Try unsafe URLs</button>
<p data-test="auto"></p>
<p data-test="result"></p>
<script>
const channel = '${channel}';
const waiting = new Map();
addEventListener('message', ({ source, data }) => {
  if (source !== parent || data?.channel !== channel || data.nonce !== name) return;
  if (data.type === 'theme')
    document.querySelector('[data-test="message"]').textContent = data.theme;
  const settle = data.requestId && waiting.get(data.requestId);
  if (!settle) return;
  waiting.delete(data.requestId);
  settle(data);
});
let seq = 0;
const ask = (value) => new Promise((resolve) => {
  const requestId = 'open-' + ++seq;
  waiting.set(requestId, resolve);
  parent.postMessage({ channel, nonce: name, type: 'openUrl', value, requestId }, '*');
});
window.autoOpen = () => ask('${openedUrl}?from=auto').then((reply) => {
  document.querySelector('[data-test="auto"]').textContent =
    reply.error ? 'auto rejected: ' + reply.error : 'auto opened';
});
document.querySelector('#open-help').onclick = async () => {
  const reply = await ask('${openedUrl}?from=plugin');
  document.querySelector('[data-test="result"]').textContent = reply.error ? 'error: ' + reply.error : 'opened';
};
document.querySelector('#unsafe-url').onclick = async () => {
  const values = [
    'http://open-url-fixture.test/help',
    'https://user:pass@open-url-fixture.test/help',
    'javascript:alert(1)',
    ' https://open-url-fixture.test/help',
    'https://open-url-fixture.test/' + 'a'.repeat(2049),
    42,
  ];
  let rejected = 0;
  for (const value of values) if ((await ask(value)).error) rejected += 1;
  document.querySelector('[data-test="result"]').textContent = 'rejected ' + rejected + '/' + values.length;
};
parent.postMessage({ channel, nonce: name, type: 'ready' }, '*');
void window.autoOpen();
</script>`;
  page.on('response', (response) => {
    if (response.status() === 404) responses404.push(response.url());
  });
  await page.route(publicFrame, (route) => route.fulfill({ contentType: 'text/html', body: html }));
  await page
    .context()
    .route(loginPage, (route) => route.fulfill({ contentType: 'text/html', body: '<p>Plugin sign-in page</p>' }));
  await page
    .context()
    .route(openedUrl + '**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<p data-test="opened">Opened help</p>' }),
    );
  await page.route('**/api/**', async (route) => {
    const address = new URL(route.request().url());
    const path = address.pathname;
    requests.push(path);
    if (path === '/api/plugin-manager/plugins')
      return route.fulfill({ json: { plugins: row.artifact === 'installed' ? [row] : [] } });
    if (path === `${settings}/set-enabled`) {
      row.intent = route.request().postDataJSON().enabled ? 'enabled' : 'disabled';
      return route.fulfill({ json: { plugin: row } });
    }
    if (path === `${settings}/uninstall`) {
      row.artifact = 'absent';
      return route.fulfill({ json: { plugin: row } });
    }
    if (path !== url && path !== `${url}/index` && !path.startsWith(api)) return route.fallback();
    if (row.intent !== 'enabled' || row.artifact !== 'installed') {
      invalidRequests.push(path);
      return route.fulfill({ status: 404, json: { error: 'Contribution removed' } });
    }
    if (path === `${url}/index`) return route.fulfill({ json: { fragment: index } });
    if (path === url)
      return route.fulfill({
        json: {
          views,
          popups: { 'fixture-popup': { at: 'center' } },
          requests: {
            frame: { path: 'frame' },
            htmlFrame: { path: 'html-frame' },
            context: {
              path: 'context',
              query: { threadId: '@threadId', messageId: '@messageId', blockId: '@blockId' },
            },
          },
        },
      });
    if (path === `${api}html-frame`) return route.fulfill({ json: { html: openUrlHtml } });
    if (path === `${api}frame`) return route.fulfill({ json: { src: publicFrame } });
    if (path === `${api}owner-action`)
      return route.fulfill({ json: { accepted: route.request().postDataJSON()?.requested === true } });
    popupSources.push(Object.fromEntries(address.searchParams));
    return route.fulfill({ json: { html } });
  });

  const entry = page.getByRole('button', { name: 'Plugin Fixture', exact: true });
  const popup = page.locator('[data-entry="plugin:dev.frame-fixture/fixture-popup"][data-message-id="reply-1"]');
  const iframe = (node) => page.locator(`iframe[data-frame-key="fixture.${node}"]`);
  const theme = (node, mode) => iframe(node).contentFrame().getByText(mode, { exact: true }).waitFor({ timeout: 5000 });
  const toggle = () => page.evaluate((pluginId) => A.togglePlugin({ k: pluginId }), id);
  const verifyWithdrawn = async () => {
    await entry.waitFor({ state: 'detached', timeout: 5000 });
    await popup.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(await page.locator('iframe[data-frame-key^="fixture."]').count(), 0);
    await page.evaluate(() => go('fixture-browser'));
    const input = page.locator('#chat-input');
    const sent = await page.evaluate(() => window.themeActions.filter(({ name }) => name === 'send').length);
    await input.fill('Host chat still works');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await page.waitForFunction(
      (before) => window.themeActions.filter(({ name }) => name === 'send').length > before,
      sent,
    );
    assert.ok(!page.url().endsWith('#fixture-browser'));
    assert.deepEqual(invalidRequests, []);
    assert.deepEqual(responses404, []);
  };
  console.log('browser stage fresh disabled');
  await page.goto('https://theme2286.test/?plugins=fixture#fixture-browser');
  await page.waitForFunction('window.themeReady || window.themeError');
  assert.equal(await page.evaluate('window.themeError'), undefined);
  await page.evaluate(() => {
    const action = window.fixturePort.action;
    window.fixturePort.action = (name, args) => {
      if (name !== 'platform:openUrl') return action(name, args);
      const recorded = action(name, args);
      window.open(args.url, '_blank', 'noopener,noreferrer');
      return recorded;
    };
  });
  await page
    .waitForFunction((pluginId) => S.plugins[pluginId]?.installed, id, { timeout: 5000 })
    .catch(async (error) => {
      const state = await page.evaluate(() => ({
        plugins: S.plugins,
        calls: window.themeCalls,
        actions: window.themeActions,
      }));
      throw new Error(JSON.stringify({ state, requests, responses404 }), { cause: error });
    });
  await verifyWithdrawn();
  console.log('browser stage enable');
  await toggle();
  await page.waitForFunction(() => PDL_VIEWS['fixture.page'], undefined, { timeout: 5000 });
  await page.evaluate(() => {
    A.set({ path: 's.tweaks.theme', v: 'light' });
    go('fixture-browser');
  });
  await iframe('page').waitFor({ timeout: 5000 });
  await theme('page', 'light');
  await page.evaluate(() => A.set({ path: 's.tweaks.theme', v: 'dark' }));
  await theme('page', 'dark');
  console.log('browser stage source view open url denied');
  const sourcePages = page.context().pages().length;
  await iframe('page')
    .contentFrame()
    .getByRole('button', { name: 'Open from source', exact: true })
    .click({ timeout: 5000 });
  await iframe('page').contentFrame().getByText('source rejected', { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(page.context().pages().length, sourcePages);
  console.log('browser stage owner operation');
  const pluginFrame = iframe('page').contentFrame();
  await pluginFrame.getByRole('button', { name: 'Owner operation', exact: true }).click({ timeout: 5000 });
  await pluginFrame.getByRole('button', { name: 'Owner operation accepted', exact: true }).waitFor({ timeout: 5000 });
  assert.match(await iframe('page').getAttribute('sandbox'), /allow-popups allow-popups-to-escape-sandbox/);
  const loginPromise = page.waitForEvent('popup', { timeout: 5000 });
  await pluginFrame.getByRole('button', { name: 'Sign in', exact: true }).click({ timeout: 5000 });
  const login = await loginPromise;
  await login.getByText('Plugin sign-in page', { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(await login.evaluate(() => !!window.opener && window.opener.parent !== window.opener), true);
  await login.close();
  console.log('browser stage html view open url');
  // page.evaluate only navigates the host. The srcdoc calls autoOpen itself while initializing,
  // before any click inside the frame, so the host's activation/focus checks must reject it.
  await page.evaluate(() => go('fixture-html'));
  await iframe('html').waitFor({ timeout: 5000 });
  await theme('html', 'dark');
  assert.equal(await iframe('html').getAttribute('sandbox'), 'allow-scripts');
  assert.ok(await iframe('html').getAttribute('srcdoc'), 'the HTML view must initialize from srcdoc');
  const htmlFrame = iframe('html').contentFrame();
  const autoPages = page.context().pages().length;
  await htmlFrame.getByText(/^auto rejected: User activation is required to open a URL$/).waitFor({ timeout: 5000 });
  assert.equal(page.context().pages().length, autoPages);
  console.log('browser stage html view open url host failure');
  const failedPages = page.context().pages().length;
  await page.evaluate(() => {
    window.openUrlHostAction = window.fixturePort.action;
    window.fixturePort.action = (name, args) =>
      name === 'platform:openUrl' ? false : window.openUrlHostAction(name, args);
  });
  // A real click focuses the iframe for the host's activeElement check and supplies user activation.
  await iframe('html').focus();
  await htmlFrame.getByRole('button', { name: 'Open help', exact: true }).click({ timeout: 5000 });
  await htmlFrame.getByText('error: Open URL is unavailable', { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(page.context().pages().length, failedPages);
  await page.evaluate(() => {
    window.fixturePort.action = window.openUrlHostAction;
  });
  const openedPromise = page.context().waitForEvent('page', { timeout: 5000 });
  await iframe('html').focus();
  await htmlFrame.getByRole('button', { name: 'Open help', exact: true }).click({ timeout: 5000 });
  const openedPage = await openedPromise;
  await openedPage.getByText('Opened help', { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(openedPage.url(), openedUrl + '?from=plugin');
  assert.equal(await openedPage.evaluate(() => window.opener), null);
  assert.equal(await openedPage.evaluate(() => document.referrer), '');
  await openedPage.close();
  await htmlFrame.getByText('opened', { exact: true }).waitFor({ timeout: 5000 });
  const unsafePages = page.context().pages().length;
  await iframe('html').focus();
  await htmlFrame.getByRole('button', { name: 'Try unsafe URLs', exact: true }).click({ timeout: 5000 });
  await htmlFrame.getByText('rejected 6/6', { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(page.context().pages().length, unsafePages);
  console.log('browser stage html view open url denied');
  await page.evaluate(() => go('fixture-html-denied'));
  await iframe('htmlDenied').waitFor({ timeout: 5000 });
  await theme('htmlDenied', 'dark');
  const deniedFrame = iframe('htmlDenied').contentFrame();
  const deniedPages = page.context().pages().length;
  await deniedFrame.getByRole('button', { name: 'Open help', exact: true }).click({ timeout: 5000 });
  await deniedFrame.getByText(/^error: .*not granted/).waitFor({ timeout: 5000 });
  assert.equal(page.context().pages().length, deniedPages);
  assert.deepEqual(
    await page.evaluate(() =>
      window.themeActions.filter(({ name }) => name === 'platform:openUrl').map(({ args }) => args.url),
    ),
    [openedUrl + '?from=plugin'],
  );
  console.log('browser stage message popup');
  await entry.waitFor({ timeout: 5000 });
  await page.evaluate(() => go('chat-pdl-test', { address: true }));
  await page.locator('[data-stream="chat"] > [data-mid="reply-1"]').first().hover();
  await popup.click();
  await theme('dialog', 'dark');
  assert.equal(await iframe('dialog').getAttribute('sandbox'), 'allow-scripts');
  assert.deepEqual(popupSources, [{ threadId: 'pdl-test', messageId: 'reply-1' }]);
  console.log('browser stage disable');
  await toggle();
  await verifyWithdrawn();
  await toggle();
  await entry.click({ timeout: 5000 });
  await theme('page', 'dark');
  console.log('browser stage uninstall');
  await page.evaluate((pluginId) => A.remove({ entity: 'plugin', id: pluginId }), id);
  await page.getByRole('button', { name: '卸载', exact: true }).click({ timeout: 5000 });
  await verifyWithdrawn();
  assert.equal(row.artifact, 'absent');
}
