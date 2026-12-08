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
  const views = {
    'fixture.page': { ...frame, route: 'fixture-browser', bridge: { loginPopup: true } },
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
  const popupSources = [];
  const html = `<p data-test="message">Frame ready</p>
<button id="owner" type="button">Owner operation</button>
<button id="sign-in" type="button">Sign in</button>
<script>
const channel = '${channel}';
addEventListener('message', ({ source, data }) => {
  if (source !== parent || data?.channel !== channel || data.nonce !== name) return;
  if (data.type === 'theme')
    document.querySelector('[data-test="message"]').textContent = data.theme;
  if (data.requestId === 'fixture-owner' && data.result?.body?.accepted)
    document.querySelector('#owner').textContent = 'Owner operation accepted';
});
document.querySelector('#owner').onclick = () => parent.postMessage({
  channel, nonce: name, type: 'http', requestId: 'fixture-owner',
  request: { path: 'owner-action', method: 'POST', body: { requested: true } }
}, '*');
document.querySelector('#sign-in').onclick = () => window.open('${loginPage}', '_blank');
parent.postMessage({ channel, nonce: name, type: 'ready' }, '*');
</script>`;
  page.on('response', (response) => {
    if (response.status() === 404) responses404.push(response.url());
  });
  await page.route(publicFrame, (route) => route.fulfill({ contentType: 'text/html', body: html }));
  await page
    .context()
    .route(loginPage, (route) => route.fulfill({ contentType: 'text/html', body: '<p>Plugin sign-in page</p>' }));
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
            context: {
              path: 'context',
              query: { threadId: '@threadId', messageId: '@messageId', blockId: '@blockId' },
            },
          },
        },
      });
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
