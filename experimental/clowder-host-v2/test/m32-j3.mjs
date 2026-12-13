import { webPort as configuredPort } from '../src/port.mjs';
// Development UI evidence only. Both modes require a new, already-running instance.
// normal: six available clients. setup: five clients, one needing configuration,
// plus a sixth client in the trusted catalog that has not yet been installed.
import assert from 'node:assert/strict';
import { evidenceRoot } from './evidence-root.mjs';
import { browserEnvironment } from './m32-browser-env.mjs';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const mode = process.argv[2];
assert.ok(['normal', 'setup'].includes(mode), 'Usage: node test/m32-j3.mjs <normal|setup>');
const normal = mode === 'normal';
const root = fileURLToPath(new URL('../', import.meta.url));
assert.equal(resolve(root), resolve('.'));
assert.equal(process.platform, 'win32');
for (const [disk, gb] of [[process.env.SystemRoot, 15], [root, 30]]) {
  const { bavail, bsize } = statfsSync(disk);
  assert.ok(bavail * bsize >= gb * 1024 ** 3, 'Low disk. Stop.');
}
const temp = realpathSync(join(root, '.tmp'));
assert.equal(temp.toLowerCase(), resolve(root, '.tmp').toLowerCase());
const output = resolve(evidenceRoot, 'j3', mode);
mkdirSync(output, { recursive: true });
const sandbox = mkdtempSync(join(temp, 'm32-j3-' + mode + '-'));
Object.assign(process.env, { TEMP: sandbox, TMP: sandbox, TMPDIR: sandbox, PLAYWRIGHT_BROWSERS_PATH: join(temp, 'playwright') });
const url = 'http://127.0.0.1:'+configuredPort();
const screens = [{ width: 1280, height: 800 }, { width: 390, height: 844 }];
const required = normal ? [1, 4, 5, 6, 7, 8, 9, 10, 11, 13] : [2, 3];
const code = n => 'J3-' + String(n).padStart(2, '0');
const report = {
  mode, started: new Date().toISOString(), status: 'RUNNING', url, screens: [], requests: [], errors: [], external: [],
  checks: Object.fromEntries(required.map(n => [code(n), { status: 'NOT_RUN' }])), busy: {},
};
const save = () => writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
const phase = id => { report.current = code(id); save(); };
function pass(id, facts) {
  report.checks[code(id)] = { status: 'PASS', ...facts };
  save();
}
let browser, context, page, delay;
const $ = selector => page.locator(selector);
const cards = '#providers > .client';
const row = id => $(cards + '[data-id="' + id + '"]');
async function shot(name) {
  const file = name + '.png';
  await page.screenshot({ path: join(output, file), animations: 'disabled', timeout: 12000 });
  report.screens.push(file);
  return file;
}

async function boot() {
  const executablePath = process.env.SPIKE_CHROME || process.env.CHROME_PATH ||
    join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe');
  assert.ok(existsSync(executablePath), 'Chrome executable missing');
  const { chromium } = await import('playwright-core');
  browser = await chromium.launch({
    executablePath, headless: true, downloadsPath: sandbox,
    env: browserEnvironment(sandbox),
    args: ['--enable-automation', '--disable-background-networking', '--disable-component-update', '--disable-breakpad',
      '--disable-crash-reporter', '--disable-sync', '--no-first-run', '--no-default-browser-check',
      '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disk-cache-dir=' + join(sandbox, 'cache')],
  });
  const cdp = await browser.newBrowserCDPSession();
  report.pid = (await cdp.send('SystemInfo.getProcessInfo')).processInfo.find(p => p.type === 'browser').id;
  const argv = (await cdp.send('Browser.getBrowserCommandLine')).arguments;
  const profile = argv.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
  assert.ok(realpathSync(profile).startsWith(sandbox + sep), 'Chrome profile outside allocated scratch directory');
  report.isolatedProfile = true;
  save();
  context = await browser.newContext({ viewport: screens[0], locale: 'zh-CN', colorScheme: 'light', serviceWorkers: 'block' });
  await context.route('**/*', async route => {
    const req = route.request();
    const u = new URL(req.url());
    if (u.protocol === 'data:' || u.protocol === 'blob:') return route.continue();
    if (u.origin !== url) {
      report.external.push(u.protocol);
      return route.abort('internetdisconnected');
    }
    if (delay && delay.match(req)) {
      const gate = delay;
      delay = null;
      gate.reached.resolve({ req, start: Date.now() });
      await gate.release.promise;
    }
    return route.continue();
  });
  await context.routeWebSocket('**/*', socket => {
    report.external.push('unexpected websocket');
    return socket.close();
  });
  page = await context.newPage();
  page.setDefaultTimeout(18000);
  page.setDefaultNavigationTimeout(90000);
  page.on('pageerror', error => report.errors.push(error.message.slice(0, 250)));
  page.on('console', message => {
    if (message.type() === 'error') report.errors.push(message.text().slice(0, 250));
  });
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (!path.startsWith('/api/')) return;
    const body = req.method() === 'POST' ? req.postDataJSON() : null;
    report.requests.push({ time: Date.now(), path, method: req.method(), action: body?.type || body?.action });
  });
  page.on('response', response => {
    if (response.status() >= 400) report.errors.push([response.status(), new URL(response.url()).pathname]);
  });
}

async function read(path) {
  const response = await context.request.get(url + '/api/' + path, { maxRedirects: 0, timeout: 10000 });
  assert.equal(response.status(), 200, 'GET ' + path);
  const body = await response.json();
  await response.dispose();
  return body;
}
const projection = threadId => read('projection' + (threadId ? '?threadId=' + encodeURIComponent(threadId) : ''));
const ids = items => items.map(item => item.id).sort();
const requests = action => report.requests.filter(req => req.action === action).length;
async function ready(count) {
  const end = Date.now() + 65000;
  let providers;
  do {
    providers = (await read('providers')).filter(p => p.carrier !== 'mcp');
    if (providers.length === count && providers.every(p => !p.probing)) {
      const ui = await rows();
      if (ui.length === count && providers.every(p => ui.some(r => r.id === p.id && r.enabled === !!p.available &&
          r.status === (p.status || '')))) return providers;
    }
    await wait(250);
  } while (Date.now() < end);
  report.lastReadiness = providers.map(p => ({ id: p.id, status: p.status, available: p.available, probing: p.probing }));
  throw Error('Host detection and visible client cards did not converge');
}

async function rows() {
  return $(cards).evaluateAll(nodes => nodes.map(node => {
    const get = selector => node.querySelector(selector);
    const client = get('select[name=provider]');
    const account = get('select[name=accountId]');
    const invite = get('input[type=checkbox]');
    return {
      id: node.dataset.id, pluginId: node.dataset.plugin, status: node.dataset.status, selected: client.value,
      options: [...client.options].map(o => ({ id: o.value, name: o.text, enabled: !o.disabled })),
      title: client.selectedOptions[0].text, checked: invite.checked, enabled: !invite.disabled,
      account: account && JSON.parse(account.value),
      accounts: account && [...account.options].map(o => o.value).sort(),
      model: get('input[name=model]')?.title, shownModel: get('input[name=model]')?.value, effort: get('select[name=effort]')?.value,
      subtitle: get('.effective')?.innerText, nickname: get('input[name=name]')?.value,
    };
  }));
}

async function openSettings() {
  const [response] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/extensions' && r.request().method() === 'GET'),
    $('#setup-settings').click(),
  ]);
  assert.ok(response.ok());
  const inventory = await response.json();
  await $('#extensions [data-provider]').first().waitFor();
  return inventory;
}
async function close(selector) {
  await $(selector + ' .bar button').click();
  await $(selector).waitFor({ state: 'detached' });
}

async function clickPost(locator, path, action) {
  const [response] = await Promise.all([
    page.waitForResponse(r => {
      if (new URL(r.url()).pathname !== '/api/' + path || r.request().method() !== 'POST') return false;
      const body = r.request().postDataJSON();
      return (body.type || body.action) === action;
    }, { timeout: 45000 }),
    locator.click(),
  ]);
  assert.ok(response.ok(), action + ' returned ' + response.status());
  return { body: response.request().postDataJSON(), result: await response.json() };
}

async function probeView() {
  return page.evaluate(() => {
    const metrics = selector => {
      const node = document.querySelector(selector);
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height };
    };
    const find = selector => document.querySelector(selector);
    return {
      summary: metrics('#probe-summary'), first: metrics('#providers > .client'),
      text: find('#probe-summary').innerText.trim(), label: find('#probe').textContent.trim(),
      busy: find('#probe').getAttribute('aria-busy') === 'true',
      banner: !find('#error').hidden && find('#error').innerText.trim(),
      pending: document.querySelectorAll('#providers [data-status=probing]').length,
    };
  });
}

// Hold the browser request before forwarding it unchanged. No intercepted
// response, client options, DOM state or successful business result is injected.
async function withFeedback(action, control, busy, count) {
  const path = { probe: 'probe', create: 'commands', models: 'models' }[action];
  const before = await probeView();
  const previous = (await busy.innerText()).trim();
  const gate = {
    reached: Promise.withResolvers(), release: Promise.withResolvers(),
    match: req => new URL(req.url()).pathname === '/api/' + path &&
      (action === 'models' ? req.method() === 'GET' : req.method() === 'POST') &&
      (action !== 'create' || req.postDataJSON().type === 'project.create'),
  };
  delay = gate;
  const deadline = setTimeout(() => gate.reached.reject(Error('No browser request for ' + action)), 15000);
  const detail = report.busy[action] = { path, before, samples: [], delayOnly: true };
  let response, req;
  try {
    const [event] = await Promise.all([gate.reached.promise, control.click()]);
    req = event.req;
    await wait(210);
    const during = await probeView();
    detail.samples.push(during);
    detail.busyLabel = (await busy.innerText()).trim();
    assert.ok(await busy.isVisible());
    assert.equal(await busy.getAttribute('aria-busy'), 'true');
    assert.ok(detail.busyLabel && previous !== detail.busyLabel, action + ' lacks visible local feedback');
    if (action !== 'probe') {
      assert.equal(during.busy, false);
      assert.equal(during.label, before.label);
    }
    if (action === 'models') {
      assert.equal(await $('.model-options[aria-busy=true]').count(), 1);
      assert.ok((await busy.locator('.model-status').innerText()).trim());
    } else assert.ok(await control.isDisabled());
    detail.image = await shot(action + '-pending');
    detail.holdMs = Date.now() - event.start;
    assert.ok(detail.holdMs > 150);
  } finally {
    clearTimeout(deadline);
    delay = undefined;
    gate.release.resolve();
  }
  response = await req.response();
  assert.ok(response?.ok(), action + ' did not reach the real endpoint');
  const result = await response.json();
  detail.status = response.status();
  if (action === 'probe') {
    assert.ok(result.some(p => p.probing), 'no actual recheck started');
    detail.started = result.filter(p => p.probing).map(p => p.id);
    const end = Date.now() + 40000;
    do {
      const sample = await probeView();
      if (!sample.busy) break;
      detail.samples.push(sample);
      await wait(100);
    } while (Date.now() < end);
    const complete = await ready(count);
    detail.completed = complete.map(p => ({ id: p.id, status: p.status }));
    assert.deepEqual(ids(result), ids(complete));
  }
  await page.waitForFunction(() => !document.querySelector('#probe[aria-busy], #create[aria-busy], #providers .model-options[aria-busy]'));
  assert.equal(await busy.getAttribute('aria-busy'), null);
  assert.equal((await $('#probe').textContent()).trim(), before.label);
  detail.cleared = true;
  if (action === 'models') assert.equal((await busy.locator('.model-status').innerText()).trim(), '');
  if (action === 'probe') {
    assert.ok(before.text && !before.banner && !before.busy);
    detail.maxShift = Math.max(...detail.samples.flatMap(sample => {
      assert.ok(sample.text && !sample.banner);
      return ['summary','first'].flatMap(item => {
        assert.ok(sample[item].height > 0 && sample[item].width > 0);
        return ['x', 'y'].map(key => Math.abs(before[item][key] - sample[item][key]));
      });
    }));
    assert.ok(detail.maxShift <= 8, 'probe controls shifted by ' + detail.maxShift + 'px');
    if (normal) pass(8, { image: detail.image, samples: detail.samples.length, maxShift: detail.maxShift });
  }
  return { result, body: action === 'models' ? null : req.postDataJSON(), url: req.url() };
}

async function demo() {
  phase(11);
  await $('#demo').click();
  const timeline = [];
  for (let cycle = 0; cycle < 2; cycle++) {
    if (cycle) await $('#replay').click();
    const observed = [];
    for (let step = 0; step < 3; step++) {
      const stage = $('#demo-stage[data-step="' + step + '"]');
      await stage.waitFor({ timeout: 8000 });
      const text = await stage.innerText();
      assert.ok(text.trim());
      assert.equal(await stage.locator('article:visible').count(), step + 1);
      observed.push({ step, text, image: await shot('demo-' + cycle + '-' + step) });
    }
    assert.equal(new Set(observed.map(row => row.text)).size, 3);
    timeline.push(observed);
  }
  assert.deepEqual(timeline[0].map(row => row.text), timeline[1].map(row => row.text));
  assert.equal(requests('project.create'), 0);
  await close('#demo-dialog');
  pass(11, { timeline });
}

async function modelMenu(client) {
  phase(6);
  const card = row(client.id);
  const input = card.locator('input[name=model]');
  const toggle = card.locator('.model-toggle');
  const box = card.locator('.model-box');
  const list = $('.model-list[role=listbox]');
  const status = card.locator('.model-options');
  const geometry = async () => {
    await list.waitFor();
    assert.equal(await list.count(), 1);
    const options = await list.locator('[role=option]:visible').allInnerTexts();
    assert.ok(options.some(text => text.trim()), 'empty menu');
    const field = await box.boundingBox(), menu = await list.boundingBox();
    assert.ok(field?.width > 0 && menu?.height > 0 && menu.width > 0);
    const left = Math.abs(menu.x - field.x);
    assert.ok(left <= 24 && menu.width >= field.width * 0.9, 'model menu not aligned');
    return { field, menu, left, options };
  };
  await input.scrollIntoViewIfNeeded();
  const loaded = await withFeedback('models', input, status);
  assert.equal(new URL(loaded.url).searchParams.get('provider'), client.id);
  const first = { ...await geometry(), image: await shot('models-input') };
  await page.keyboard.press('Escape');
  await list.waitFor({ state: 'detached' });
  const cycles = [];
  for (let i = 0; i < 3; i++) {
    const [response] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/models'),
      toggle.click(),
    ]);
    assert.ok(response.ok());
    await card.locator('.model-options:not([aria-busy])').waitFor();
    const opened = await geometry();
    if (!i) opened.image = await shot('models-toggle');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    if (i === 2) await page.keyboard.press('Escape');
    else await toggle.click();
    await list.waitFor({ state: 'detached' });
    assert.equal(await $('.model-list').count(), 0);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    cycles.push({ opened, closedBy: i === 2 ? 'Escape' : 'toggle' });
  }
  pass(6, { client: client.id, input: first, toggle: cycles[0].opened });
  pass(10, { client: client.id, cycles });
}
async function setupChanges(providers) {
  phase(2);
  const pending = providers.filter(p => !p.available);
  assert.ok(pending.some(p => p.requiresSetup || /setup|config|login|auth|credential|missing/i.test(p.status)),
    'needs a genuinely unconfigured client');
  const configured = [];
  for (const provider of pending) {
    const cta = row(provider.id).locator('button[data-plugin-id]');
    assert.equal(await cta.getAttribute('data-plugin-id'), provider.pluginId);
    await cta.click();
    const card = $('#extensions [data-configure]');
    await card.waitFor();
    assert.equal(await card.count(), 1);
    assert.equal(await card.getAttribute('data-configure'), provider.pluginId);
    const image = await shot('configure-' + configured.length);
    const { body } = await clickPost(card.getByRole('button', { name: '保存配置', exact: true }), 'extensions', 'configure');
    assert.equal(body.provider, provider.id);
    assert.equal(body.id, provider.pluginId);
    const inventory = await read('extensions');
    assert.ok(inventory.operator);
    const saved = inventory.profiles.find(item => item.provider === provider.id);
    assert.ok(saved);
    for (const key of ['model','effort','carrier','accountId']) assert.equal(saved[key], body[key]);
    configured.push({ provider: provider.id, pluginId: provider.pluginId, image, saved, action: body.action });
    await $('#extensions [data-provider]').first().waitFor();
    await close('#extensions');
  }
  pass(2, { configured });

  phase(3);
  const initial = await rows();
  const available = initial.filter(r => r.enabled).slice(0, 2);
  assert.equal(available.length, 2);
  const select = available.map(item => initial.findIndex(r => r.id === item.id));
  const chosen = initial[0].options.slice(0, -1).filter(item => item.enabled).slice(0, 2).reverse();
  assert.equal(chosen.length, 2);
  for (const [i, index] of select.entries()) {
    const card = $(cards).nth(index);
    await card.locator('select[name=provider]').selectOption(chosen[i].id);
    await card.locator('input[name=name]').fill('复核成员' + (i + 1));
  }
  const before = await rows();
  assert.deepEqual(select.map(i => before[i].selected), chosen.map(choice => choice.id));
  const inventory = await openSettings();
  const missing = inventory.catalog.filter(pack => !inventory.installed.some(item => item.id === pack.id));
  const candidates = missing.filter(item => item.clients?.length || item.adapters?.length || /agent|client/i.test(item.kind));
  const choices = candidates.length ? candidates : missing;
  assert.equal(choices.length, 1, 'setup catalog must identify one uninstalled client');
  const next = choices[0];
  const pack = $('#extensions [data-catalog="' + next.id + '"][data-version="' + next.version + '"]');
  const preview = await clickPost(pack.locator('button'), 'extensions', 'preview');
  assert.equal(preview.result.sha256, next.sha256);
  const confirm = $('#extensions [data-preview="' + next.id + '"]');
  await confirm.waitFor();
  const installImage = await shot('client-before-install');
  const installed = await clickPost(confirm.locator('button'), 'extensions', 'install');
  assert.equal(installed.body.id, next.id);
  assert.equal(installed.result.sha256, next.sha256);
  await $('#extensions [data-installed="' + next.id + '"]').waitFor({ timeout: 45000 });
  await close('#extensions');
  await ready(initial.length + 1);
  await $('#probe').scrollIntoViewIfNeeded();
  await withFeedback('probe', $('#probe'), $('#probe'), initial.length + 1);
  const after = await rows();
  const added = after.filter(item => !before.some(prev => prev.id === item.id));
  assert.equal(added.length, 1);
  assert.equal(added[0].pluginId, next.id);
  await row(added[0].id).scrollIntoViewIfNeeded();
  const image = await shot('client-after-recheck');
  for (const [i, index] of select.entries()) {
    const a = before[index], b = after[index];
    assert.ok(a.subtitle && a.title && b.checked && b.enabled);
    for (const key of ['id','selected','title','subtitle','nickname']) assert.equal(b[key], a[key]);
    assert.equal(b.selected, chosen[i].id);
    assert.notEqual(b.options.at(-1).id, b.selected);
    assert.ok(b.options.some(item => item.id === added[0].id));
  }
  return { initialIds: ids(initial), select, before, added, after, installImage, image, packageSHA256: next.sha256 };
}

function shown(model) {
  const pair=/^\s*\[\s*"([^"\\]+)"\s*,\s*"([^"\\]+)"\s*\]\s*$/.exec(model);
  return pair ? pair[1]+' / '+pair[2] : model;
}

function effective(model, effort) {
  return [shown(model) || '模型未知', effort || '强度未知'].join(' · ');
}

async function compareClients(providers) {
  phase(4);
  const observed = await rows();
  assert.equal(new Set(ids(providers)).size, providers.length);
  assert.deepEqual(ids(observed), ids(providers));
  const record = [];
  for (const p of providers) {
    const card = observed.find(r => r.id === p.id);
    const title = p.name || p.label || p.id;
    assert.equal(card.selected, p.id);
    assert.equal(card.enabled, p.available);
    assert.ok(card.title.includes(title));
    assert.equal(card.pluginId, p.pluginId);
    assert.deepEqual(ids(card.options), ids(providers));
    const raw = p.accounts.map(a => JSON.stringify([a.carrier, a.accountId || ''])).sort();
    assert.equal(new Set(raw).size, raw.length);
    assert.deepEqual(card.accounts, raw);
    assert.equal(card.options.find(o => o.id === p.id).name, card.title);
    assert.equal(new Set(card.options.map(item => item.name)).size, card.options.length, 'indistinguishable client options');
    record.push({ id: p.id, label: title, raw, card });
  }
  pass(4, { candidates: record, image: await shot('client-options') });

  phase(5);
  const truth = [];
  for (const p of providers) {
    const r = observed.find(item => item.id === p.id);
    const [carrier, accountId] = r.account;
    const account = p.accounts.find(a => a.carrier === carrier && a.accountId === accountId);
    assert.ok(account);
    const data = await read('models?' + new URLSearchParams({ provider: p.id, carrier, accountId }));
    const model = p.model || data.model || account.configuredModel || p.defaultModel || '';
    const effort = p.effort || data.effort || account.configuredEffort || '';
    assert.equal(r.model, model);
    assert.equal(r.shownModel,shown(model));
    assert.equal(r.effort, effort);
    assert.equal(r.subtitle, effective(model, effort));
    const subtitle = row(r.id).locator('.effective');
    await subtitle.scrollIntoViewIfNeeded();
    assert.ok(await subtitle.isVisible());
    assert.ok(await subtitle.evaluate(el => el.scrollWidth <= el.clientWidth + 2 && el.scrollHeight <= el.clientHeight + 2));
    truth.push({ id: p.id, carrier, accountId, model, effort, configuredModel: account.configuredModel,
      configuredEffort: account.configuredEffort, endpointModel: data.model, endpointEffort: data.effort, subtitle: r.subtitle });
  }
  pass(5, { truth });
  return truth;
}

async function checkMembers(thread, truth) {
  phase(9);
  const expected = thread.members.map(member => {
    const p = truth.find(item => item.id === member.provider && item.carrier === member.carrier && item.accountId === member.accountId);
    assert.ok(p);
    const label = effective(member.model || p.model, member.effort || p.effort);
    return { id: member.id, kind: member.kind, name: member.name, label };
  });
  assert.ok(expected.length);
  const observations = [];
  for (const viewport of screens) {
    await page.setViewportSize(viewport);
    for (const [trigger, selector] of [
      ['#members-open', '#members-dialog'], ['#mention', '.mentions'], ['#recipient-picker', '.recipients'],
    ]) {
      await $(trigger).click();
      const items = $(selector + ' [data-member]');
      await items.first().waitFor();
      assert.equal(await items.count(), expected.length);
      const entries = [];
      for (const member of expected) {
        const card = $(selector + ' [data-member="' + member.id + '"]');
        const text = selector === '#members-dialog' ? card.locator('strong').first() : card;
        await text.scrollIntoViewIfNeeded();
        const value = await text.innerText();
        const bounds = await text.evaluate(el => {
          const { left, right, top, bottom } = el.getBoundingClientRect();
          return { left, right, top, bottom, clipX: el.scrollWidth - el.clientWidth, clipY: el.scrollHeight - el.clientHeight };
        });
        assert.ok(await text.isVisible());
        for (const part of [member.kind, member.name, member.label]) assert.ok(part && value.includes(part), value);
        assert.ok(bounds.left >= -2 && bounds.right <= viewport.width + 2 && bounds.clipX <= 2 && bounds.clipY <= 2,
          'clipped identity in ' + selector + ' ' + member.id);
        entries.push({ id: member.id, value, bounds });
      }
      const image = await shot('identity-' + viewport.width + '-' + selector.slice(1));
      observations.push({ viewport, selector, entries, image });
      if (selector === '#members-dialog') await close(selector);
      else {
        await page.keyboard.press('Escape');
        await $(selector).waitFor({ state: 'detached' });
      }
    }
  }
  pass(9, { expected, observations });
}

async function addMembers(threadId) {
  phase(13);
  const trials = [];
  for (const viewport of screens) {
    await page.setViewportSize(viewport);
    await $('#members-open').click();
    await $('#member-add').click();
    const name = '新成员' + viewport.width, alias = 'review-' + viewport.width;
    const description = '核对这次讨论的公开结论';
    const prior = (await projection(threadId)).thread.members;
    const start = requests('member.add');
    await $('#member-form [name=name]').fill(name);
    await $('#member-form [name=description]').fill(description);
    const input = $('#alias');
    await input.click();
    await input.pressSequentially(alias, { delay: 40 });
    const since = Date.now();
    await wait(5550);
    const heldMs = Date.now() - since;
    const focused = await input.evaluate(el => document.activeElement === el);
    assert.equal(await input.inputValue(), alias);
    await page.keyboard.press('Enter');
    await wait(250);
    const labels = () => $('#member-form [data-alias]').evaluateAll(items => items.map(item => item.dataset.alias));
    const entered = await labels();
    const trial = { viewport, heldMs, focused, entered, beforeAdd: requests('member.add') - start };
    trials.push(trial);
    report.aliasTrials = trials;
    if (!entered.length && await input.isVisible()) {
      await input.fill(alias);
      await $('#alias-confirm').click();
      trial.positiveControl = await labels();
    }
    assert.deepEqual(entered, [alias], 'Enter must confirm exactly one current alias');
    assert.ok(heldMs >= 5500 && focused);
    assert.equal(trial.beforeAdd, 0);
    assert.equal(requests('project.create'), 1);
    assert.equal(await $('#member-form').count(), 1);
    assert.doesNotMatch(await $('body').innerText(), /Invalid request/i);
    assert.equal((await projection(threadId)).thread.members.length, prior.length);
    trial.enter = await shot('alias-' + viewport.width + '-enter');
    const { body, result } = await clickPost($('#member-save'), 'commands', 'member.add');
    assert.equal(body.threadId, threadId);
    assert.equal(body.name, name);
    assert.equal(body.description, description);
    assert.deepEqual(body.aliases, [alias]);
    assert.ok(result.memberId && !prior.some(member => member.id === result.memberId));
    const added = $('#members-dialog [data-member="' + result.memberId + '"]');
    await added.waitFor();
    await added.scrollIntoViewIfNeeded();
    assert.ok((await added.innerText()).includes('@' + alias));
    const { members } = (await projection(threadId)).thread;
    assert.equal(members.length, prior.length + 1);
    assert.equal(requests('member.add') - start, 1);
    const matching = members.filter(member => member.id === result.memberId || member.aliases.includes(alias));
    assert.equal(matching.length, 1);
    assert.equal(matching[0].name, name);
    assert.equal(matching[0].description, description);
    assert.deepEqual(matching[0].aliases, [alias]);
    trial.receipt = result;
    trial.saved = await shot('alias-' + viewport.width + '-saved');
    await close('#members-dialog');
  }
  pass(13, { trials });
}

async function start(reload = false) {
  if (reload) await page.reload({ waitUntil: 'domcontentloaded' });
  else await page.goto(url, { waitUntil: 'domcontentloaded' });
  await $('#app:not([hidden])').waitFor({ timeout: 50000 });
  await page.waitForFunction(() => document.querySelector('#connection')?.classList.contains('online'));
  await page.evaluate(() => document.fonts.ready);
}

async function exercise() {
  phase(normal ? 1 : 2);
  await boot();
  await start();
  await $('#setup').waitFor();
  const empty = await projection();
  assert.deepEqual(empty.projects, []);
  assert.deepEqual(empty.teams, []);
  assert.equal(empty.thread, null);
  const clients = await ready(normal ? 6 : 5);
  report.empty = { projects: 0, teams: 0, providers: ids(clients), image: await shot('clean-start') };
  const name = '协作体验 ' + mode;
  let truth, reroute;
  if (normal) {
    assert.ok(clients.every(client => client.available), 'normal requires all six real clients');
    const inventory = await openSettings();
    assert.ok(inventory.installed.length);
    report.settings = await shot('first-settings');
    await close('#extensions');
    await $('#name').fill(name);
    // Two members intentionally share a nickname. All subsequent comparisons
    // must use the independently observed client/member identifiers.
    for (const index of [0, 1]) await $(cards).nth(index).locator('input[name=name]').fill('同名成员');
    const draft = await rows();
    await start(true);
    await ready(6);
    assert.equal(await $('#name').inputValue(), name);
    assert.deepEqual((await rows()).map(r => [r.id, r.nickname, r.checked]), draft.map(r => [r.id, r.nickname, r.checked]));
    await openSettings();
    report.resumed = await shot('settings-reopened');
    await close('#extensions');
    assert.equal(requests('project.create'), 0);
    await demo();
    phase(8);
    await $('#probe').scrollIntoViewIfNeeded();
    await withFeedback('probe', $('#probe'), $('#probe'), 6);
    const refreshed = await ready(6);
    assert.ok(refreshed.every(p => p.available));
    truth = await compareClients(refreshed);
    await modelMenu(refreshed.find(p => p.models?.length) || refreshed[0]);
    phase(7);
  } else {
    reroute = await setupChanges(clients);
    await $('#name').fill(name);
  }

  const before = (await rows()).filter(item => item.enabled && item.checked);
  assert.ok(before.length >= 2);
  if (normal) assert.equal(before.length, 6);
  await $('#create').scrollIntoViewIfNeeded();
  const { result, body } = await withFeedback('create', $('#create'), $('#create'));
  assert.equal(body.name, name);
  assert.deepEqual(body.members.map(m => m.provider), before.map(item => item.id));
  assert.equal(new Set(ids(body.members)).size, body.members.length);
  if (normal) pass(7, { actions: report.busy });
  phase(normal ? 1 : 3);
  const welcome = $('#messages [data-view="chat.welcome"]');
  await welcome.waitFor();
  assert.ok((await welcome.innerText()).trim());
  const image = await shot('welcome');
  const { threadId } = result;
  assert.ok(threadId && result.projectId && result.teamId);
  await start(true);
  await welcome.waitFor();
  const current = await projection(threadId);
  assert.equal(current.projects.length, 1);
  assert.equal(current.teams.length, 1);
  assert.equal(current.projects[0].threads.length, 1);
  assert.equal(current.projects[0].threads[0].id, threadId);
  assert.equal(current.thread.id, threadId);
  assert.deepEqual(ids(current.thread.members), ids(body.members));
  assert.equal(requests('project.create'), 1);
  assert.equal(requests('member.add'), 0);
  assert.equal(requests('message.send'), 0);
  for (const [index, member] of current.thread.members.entries()) {
    const expected = before[index];
    assert.equal(member.provider, expected.id);
    assert.equal(member.name, body.members[index].name);
    if (expected.nickname) assert.equal(member.name, expected.nickname);
    else assert.ok(expected.title.startsWith(member.name));
    assert.deepEqual([member.carrier, member.accountId], expected.account);
  }
  const created = { receipt: result, image, restored: await shot('welcome-restored'),
    posted: body.members.map(m => ({ id: m.id, name: m.name, provider: m.provider })), persisted: ids(current.thread.members) };
  if (normal) {
    pass(1, { ...created, settings: report.settings, reopened: report.resumed });
    await checkMembers(current.thread, truth);
    await addMembers(threadId);
  } else pass(3, { ...reroute, ...created });
}

try {
  await exercise();
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.external, []);
  assert.ok(Object.values(report.checks).every(item => item.status === 'PASS'));
  report.status = 'PASS';
} catch (error) {
  report.status = 'FAIL';
  report.failure = { at: report.current, message: error.message.slice(0, 750) };
  if (report.checks[report.current]?.status === 'NOT_RUN') report.checks[report.current].status = 'FAIL';
  if (page && !page.isClosed()) await shot('failure').catch(() => {});
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  try {
    await browser?.close();
    if (dirname(realpathSync(sandbox)) === temp && sandbox.startsWith(join(temp, 'm32-j3-' + mode + '-'))) {
      rmSync(sandbox, { force: true, recursive: true, maxRetries: 3, retryDelay: 500 });
    }
    report.profileRemoved = !existsSync(sandbox);
    assert.ok(report.profileRemoved, 'Chrome profile retained');
  } catch (error) {
    report.status = 'FAIL';
    report.cleanupError = error.message.slice(0, 200);
    process.exitCode = 1;
  }
  report.ended = new Date().toISOString();
  save();
  console.log('J3', mode, report.status, join(output, 'report.json'));
}
