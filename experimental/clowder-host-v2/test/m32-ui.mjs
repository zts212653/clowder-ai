import { webPort as configuredPort } from '../src/port.mjs';
// Development evidence only. A pre-launched local Host owns the ledger.
// node test/m32-ui.mjs           four declarations, no client plugins
// node test/m32-ui.mjs --member  fresh client-enabled instance, real member readback
import assert from 'node:assert/strict';
import { evidenceRoot } from './evidence-root.mjs';
import { browserEnvironment } from './m32-browser-env.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

assert.ok(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === '--member'));
const memberRun = process.argv[2] === '--member';
const mode = memberRun ? 'member' : 'empty';
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
assert.equal(process.platform, 'win32');
assert.equal(root, process.cwd());
for (const [disk, gb] of [[process.env.SystemRoot, 15], [root, 30]]) {
  const { bavail, bsize } = statfsSync(disk);
  assert.ok(bavail * bsize >= gb * 1024 ** 3, 'Low disk. Stop.');
}
const temp = realpathSync(join(root, '.tmp'));
assert.equal(temp.toLowerCase(), resolve(root, '.tmp').toLowerCase());
const sandbox = mkdtempSync(join(temp, 'm32-ui-' + mode + '-'));
Object.assign(process.env, { TEMP: sandbox, TMP: sandbox, TMPDIR: sandbox, PLAYWRIGHT_BROWSERS_PATH: join(temp, 'playwright') });
const out = join(evidenceRoot, 'ui', mode);
mkdirSync(out, { recursive: true });
const origin = 'http://127.0.0.1:'+configuredPort();
const key = randomUUID().slice(0, 8);
const report = {
  mode, started: new Date().toISOString(), status: 'RUNNING', checks: {}, screenshots: [], actions: [], browserErrors: [], external: [],
};
const save = () => writeFileSync(join(out, 'verdict.json'), JSON.stringify(report, null, 2) + '\n');
function begin(step) {
  report.step = step;
  save();
  console.log(mode, step);
}
function pass(step, data) {
  report.checks[step] = { status: 'PASS', ...data };
  save();
}
let browser;
const button = (where, name) => where.getByRole('button', { name, exact: true });
const shot = async (page, name) => {
  const path = name + '.png';
  await page.screenshot({ path: join(out, path), animations: 'disabled' });
  report.screenshots.push(path);
  save();
  return path;
};
async function get(page, path) {
  const response = await page.request.get(origin + '/api/' + path);
  assert.ok(response.ok(), path + ' · HTTP ' + response.status());
  return response.json();
}

async function boot() {
  const executablePath = process.env.SPIKE_CHROME || process.env.CHROME_PATH ||
    join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe');
  assert.ok(existsSync(executablePath));
  const { chromium } = await import('playwright-core');
  browser = await chromium.launch({
    executablePath, headless: true, downloadsPath: sandbox,
    env: browserEnvironment(sandbox),
    args: ['--enable-automation', '--disable-background-networking', '--disable-component-update', '--disable-breakpad',
      '--disable-crash-reporter', '--disable-sync', '--no-first-run', '--no-default-browser-check',
      '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disk-cache-dir=' + join(sandbox, 'cache')],
  });
  const cdp = await browser.newBrowserCDPSession();
  const argv = (await cdp.send('Browser.getBrowserCommandLine')).arguments;
  const profile = argv.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
  report.browserPid = (await cdp.send('SystemInfo.getProcessInfo')).processInfo.find(p => p.type === 'browser').id;
  assert.ok(realpathSync(profile).startsWith(sandbox + sep), 'Unexpected browser profile path');
  report.profileIsolated = true;
  save();
}

async function user() {
  const context = await browser.newContext({
    viewport: { width: 1100, height: 740 }, locale: 'zh-CN', colorScheme: 'light', serviceWorkers: 'block',
  });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    report.external.push(url.protocol);
    await route.abort('internetdisconnected');
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => report.browserErrors.push(error.message.slice(0, 220)));
  await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
  await page.locator('#setup').waitFor();
  assert.deepEqual((await get(page, 'projection')).projects, [], 'Fresh user must have no projects');
  return page;
}

async function create(page, name) {
  if (await page.locator('#chat').isVisible()) await page.locator('#new').click();
  await page.locator('#name').fill(name);
  const [reply] = await Promise.all([
    page.waitForResponse(r => r.url() === origin + '/api/commands' && r.request().postDataJSON()?.type === 'project.create'),
    page.locator('#create').click(),
  ]);
  assert.equal(reply.status(), 200);
  const { threadId, projectId } = await reply.json();
  await page.locator('[data-thread="' + threadId + '"][aria-current=page]').waitFor();
  await page.locator('#text').waitFor();
  const projection = await get(page, 'projection?threadId=' + encodeURIComponent(threadId));
  assert.equal(projection.thread.projectId, projectId);
  return projection.thread;
}

function mount(page, item) {
  return page.locator('[data-plugin="' + item.id + '"][data-mount="' + item.insertId + '"]');
}
async function cleanStart(page) {
  begin('empty-start');
  const until = Date.now() + 60000;
  let inventory, panels, providers;
  do {
    [inventory, panels, providers] = await Promise.all(['extensions', 'panels', 'providers'].map(path => get(page, path)));
    if (panels.some(p => p.placement === 'center') && (memberRun ? providers.filter(p => p.available).length === 6 :
      panels.some(p => p.placement === 'trigger') && panels.some(p => p.placement === 'beside') &&
      inventory.installed.some(p => p.declarationOnly && p.state === 'mounted'))) break;
    await wait(350);
  } while (Date.now() < until);
  const center = panels.find(p => p.placement === 'center');
  const side = panels.find(p => p.placement === 'beside' && p.anchor === 'panel.tools') || panels.find(p => p.placement === 'beside');
  const pop = panels.find(p => p.placement === 'trigger');
  assert.ok(center);
  if (memberRun) {
    assert.equal(providers.filter(p => p.available).length, 6, 'Feedback needs all six real clients');
    await page.waitForFunction(() => document.querySelectorAll('#providers .client input[type=checkbox]:enabled:checked').length === 6);
  } else {
    assert.equal(providers.length, 0);
    assert.ok(side && pop && inventory.installed.some(p => p.declarationOnly && p.state === 'mounted'));
    assert.ok(inventory.operator);
  }
  pass('empty-start', {
    memberCount: 0, providers: providers.map(p => [p.id, p.available]),
    mounted: inventory.installed.map(({ id, state, sha256 }) => ({ id, state, sha256 })),
    inserts: panels.map(({ id, insertId, placement }) => ({ id, insertId, placement })),
    screenshot: await shot(page, '01-start'),
  });
  return { side, center, pop };
}

async function projectPair(page, side) {
  begin('same-name-projects');
  const name = '同名 ' + key;
  const a = await create(page, name);
  const b = await create(page, name);
  assert.equal(a.members.length + b.members.length, 0);
  assert.notEqual(a.projectId, b.projectId);
  const labels = await page.locator('#projects [data-project]').evaluateAll(nodes =>
    nodes.map(node => node.querySelector(':scope > span:last-of-type').innerText));
  assert.equal(labels.length, 2);
  assert.equal(new Set(labels).size, 2);
  assert.ok(labels.every(text => text.includes(name)));
  for (const thread of [a, b]) {
    await page.locator('[data-thread="' + thread.id + '"]').click();
    await page.locator('[data-thread="' + thread.id + '"][aria-current=page]').waitFor();
    assert.ok((await page.locator('#project-title').innerText()).includes(thread.projectId.slice(0, 6)));
  }
  pass('same-name-projects', { labels, screenshot: await shot(page, '02-projects') });

  begin('notes-workbench');
  await mount(page, side).click();
  const frame = page.frameLocator('#workbench iframe');
  await frame.locator('html[lang="zh-CN"][data-can-send="false"]').waitFor();
  const empty = await frame.locator('#empty').innerText();
  assert.match(await page.locator('#route').innerText(), /本地记事/);
  assert.match(empty, /仅供记事/);
  assert.match(empty, /添加/);
  assert.equal(await frame.locator('#download').isDisabled(), true);
  pass('notes-workbench', { empty, screenshot: await shot(page, '03-notes') });
  begin('english-workbench');
  await page.locator('#language').click();
  await frame.locator('html[lang=en]').waitFor();
  const en = await frame.locator('#empty').innerText();
  assert.match(en, /Add an AI member/);
  assert.equal(await frame.locator('#download').innerText(), 'Download HTML');
  assert.equal(await frame.locator('#refresh').innerText(), 'Refresh');
  assert.equal(await frame.locator('#recipient').getAttribute('placeholder'), 'PaaS participant');
  await page.locator('#theme').click();
  await frame.locator('html[data-theme="dark"]').waitFor();
  pass('english-workbench', { en, screenshot: await shot(page, '04-english') });
  await page.locator('#workbench .reader-header button').click();
  await page.locator('#workbench').waitFor({ state: 'hidden' });
  return b;
}

async function feedback(page, center, thread) {
  begin('feedback-focus');
  if (await page.locator('html').getAttribute('lang') !== 'en') await page.locator('#language').click();
  await mount(page, center).click();
  const frame = page.frameLocator('dialog.v2-reader iframe');
  await frame.locator('html[lang=en]').waitFor();
  const body = frame.locator('#feedback-body');
  await frame.locator('#feedback-body:enabled').waitFor();
  const text = '反馈类型 · 保存草稿 · ' + key;
  await body.fill(text);
  const kind = frame.getByText('Feature request', { exact: true });
  await kind.click();
  await frame.locator('input[name=feedback-kind][value=feat]:checked:focus').waitFor({ state: 'attached' });
  await page.keyboard.press('Tab');
  await frame.locator('#feedback-body:focus').waitFor();
  assert.equal(await body.inputValue(), text);
  assert.match(await body.getAttribute('placeholder'), /feature/);
  const buttons = await frame.locator('button').allInnerTexts();
  assert.ok(buttons.includes('Save draft') && buttons.includes('Generate report'));
  const image = await shot(page, '05-feedback-tab');
  pass('feedback-focus', { focused: '#feedback-body', type: 'feat', screenshot: image });
  pass('english-feedback', { buttons, userTextUnchanged: true, screenshot: image });

  begin('feedback-member');
  await button(frame, 'Generate report').click();
  await frame.locator('#analysis-member').waitFor();
  const options = await frame.locator('#analysis-member option').evaluateAll(nodes =>
    nodes.map(node => ({ id: node.value, label: node.textContent })));
  if (memberRun) {
    assert.equal(thread.members.length, 6);
    assert.equal(options.length, thread.members.length);
    assert.deepEqual(options.map(o => o.id).sort(), thread.members.map(m => m.id).sort());
    const eligible = new Map(thread.members.map(m => [m.id, m.name]));
    for (const row of options) {
      assert.ok(eligible.has(row.id) && row.label.includes(eligible.get(row.id)));
      assert.doesNotMatch(row.label, /undefined|null|·\s*$/);
    }
    pass('feedback-member', { options, observed: 'real-client', screenshot: await shot(page, '06-feedback-member') });
  } else {
    assert.equal(options.length, 0);
    report.checks['feedback-member'] = { status: 'NOT_APPLICABLE', reason: 'Empty instance. Use --member for non-empty client verification.' };
    pass('feedback-no-client', { options, screenshot: await shot(page, '06-feedback-empty') });
  }
  await page.locator('dialog.v2-reader .reader-header button').click();
  await page.locator('dialog.v2-reader').waitFor({ state: 'detached' });
  await page.locator('#language').click();
}

async function extension(page, action, locator) {
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url() === origin + '/api/extensions' && r.request().method() === 'POST' &&
      r.request().postDataJSON().action === action),
    locator.click(),
  ]);
  const { id, sha256, version } = response.request().postDataJSON();
  const status = response.status();
  report.actions.push({ action, id, sha256, version, status });
  save();
  assert.ok(response.ok(), action + ' HTTP ' + status);
  const result = await response.json();
  if (action !== 'preview') await page.locator('#extensions [aria-busy=true]').waitFor({ state: 'detached' });
  return result;
}

async function phrases(page, pop) {
  const panel = page.locator('.plugin-pop');
  const input = page.locator('#text');
  const initial = '欢迎 ' + key;
  const updated = '已编辑 ' + key;
  const list = panel.locator('.plugin-results');
  const row = list.locator('.plugin-row').filter({ hasText: key });
  const search = panel.locator('input[type=search]');
  const editor = panel.locator('.inline-editor');
  const open = async p => {
    const [reply] = await Promise.all([
      p.waitForResponse(r => new URL(r.url()).pathname.endsWith('/' + pop.path) && r.request().method() === 'GET'),
      mount(p, pop).click(),
    ]);
    assert.equal(reply.status(), 200);
    await p.locator('.plugin-pop .tools button').first().waitFor();
    return reply.json();
  };
  async function submit(value) {
    await editor.locator('textarea').fill(value);
    const [reply] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/' + pop.path) && r.request().method() === 'POST'),
      button(editor, '保存').click(),
    ]);
    assert.ok(reply.ok());
    const payload = reply.request().postDataJSON();
    assert.equal(payload.text, value);
    await button(row, value).waitFor();
    return payload;
  }

  begin('B10');
  await input.fill('前缀 ');
  assert.equal((await open(page)).items.length, 0);
  await button(panel, '新增一条用语').click();
  const added = await submit(initial);
  assert.equal(added.id, undefined);
  await button(row, '编辑').click();
  assert.equal(await editor.locator('textarea').inputValue(), initial);
  const edited = await submit(updated);
  assert.ok(edited.id);
  await search.fill('绝不匹配 ' + key);
  await panel.getByText('还没有快捷用语', { exact: true }).waitFor();
  assert.equal(await row.count(), 0);
  await search.fill(key);
  await button(row, updated).waitFor();
  await shot(page, '07-phrases');
  await button(row, updated).click();
  await panel.waitFor({ state: 'detached' });
  assert.equal(await input.inputValue(), '前缀 ' + updated);
  assert.equal(await page.locator('#messages article').count(), 0);
  pass('B10-compose', { created: true, edited: true, searchMiss: true, searchHit: true, inserted: true,
    silentSend: false, screenshot: await shot(page, '08-phrases-insert') });

  begin('B10-user-isolation');
  const other = await user();
  try {
    await create(other, '第二位用户');
    const data = await open(other);
    assert.deepEqual(data.items, []);
    assert.ok(!(await other.locator('.plugin-pop').innerText()).includes(key));
    const otherInventory = await get(other, 'extensions');
    assert.equal(otherInventory.operator, false);
    pass('B10-user-isolation', { secondUserCount: 0, screenshot: await shot(other, '09-other-user') });
  } finally {
    await other.context().close();
  }

  begin('C17-management');
  const catalogRoot = join(root, 'packages-local/m32');
  const original = JSON.parse(readFileSync(join(catalogRoot, 'quick-phrases-original.json'), 'utf8').replace(/^\uFEFF/, ''));
  assert.equal(original.id, pop.id);
  assert.equal(original.uploadOnly, true);
  assert.notEqual(original.version, pop.version);
  assert.equal(original.file, basename(original.file));
  const packagePath = join(catalogRoot, original.file);
  assert.equal(createHash('sha256').update(readFileSync(packagePath)).digest('hex'), original.sha256);
  const dialog = page.locator('#extensions');
  const installed = dialog.locator('[data-installed="' + pop.id + '"]');
  const preview = dialog.locator('[data-preview="' + pop.id + '"]');
  const show = async () => {
    await page.locator('#settings').click();
    await dialog.locator('[data-catalog]').first().waitFor();
  };
  const dismiss = async () => {
    await dialog.locator('.bar button').click();
    await dialog.waitFor({ state: 'detached' });
  };
  const state = async (expect, digest) => {
    const inventory = await get(page, 'extensions');
    const pkg = inventory.installed.find(item => item.id === pop.id);
    assert.equal(pkg?.state, expect);
    if (digest) assert.equal(pkg?.sha256, digest);
    const mounts = (await get(page, 'panels')).filter(item => item.id === pop.id);
    assert.equal(mounts.length, expect === 'running' ? 1 : 0);
    if (mounts.length) assert.equal(mounts[0].sha256, digest);
    await mount(page, pop).waitFor({ state: expect === 'running' ? 'attached' : 'detached' });
    return pkg;
  };
  const mutate = (action, name) => extension(page, action, button(installed, name));
  const install = async (pkg, screenshot) => {
    const pack = dialog.locator('[data-catalog="' + pkg.id + '"][data-version="' + pkg.version + '"]');
    const checked = await extension(page, 'preview', button(pack, '查看权限与安装'));
    assert.deepEqual([checked.id, checked.sha256, checked.version], [pkg.id, pkg.sha256, pkg.version]);
    await preview.waitFor();
    const text = await preview.innerText();
    assert.ok(text.includes(pkg.sha256) && text.includes('权限') && text.includes('依赖'));
    await shot(page, screenshot);
    await extension(page, 'install', button(preview, '确认安装'));
    await state('running', pkg.sha256);
  };
  await show();
  await state('running', pop.sha256);
  assert.ok(!(await get(page, 'extensions')).catalog.some(item => item.sha256 === original.sha256));
  await mutate('disable', '停用');
  await state('disabled', pop.sha256);
  await installed.scrollIntoViewIfNeeded();
  await shot(page, '10-disabled');
  await mutate('enable', '启用');
  await state('running', pop.sha256);
  await dismiss();
  assert.ok((await open(page)).items.some(item => item.text === updated));
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'detached' });
  pass('B10-reenable', { privateDataRetained: true, digest: pop.sha256 });

  await show();
  await mutate('disable', '停用');
  await state('disabled', pop.sha256);
  await mutate('retry', '重试');
  await state('running', pop.sha256);
  await button(dialog, '添加本地包').click();
  await dialog.locator('input[name=file]').setInputFiles(packagePath);
  for (const name of ['id', 'version', 'sha256']) await dialog.locator('input[name=' + name + ']').fill(original[name]);
  await shot(page, '11-local-package');
  await extension(page, 'upload', button(dialog, '核对并添加'));
  await state('running', pop.sha256);
  await install(original, '12-preview-original');
  await mutate('rollback', '回退');
  await state('running', pop.sha256);
  await button(installed, '卸载').click();
  await mutate('uninstall', '确认卸载');
  await state(undefined);
  await install(pop, '13-preview-local');
  await dismiss();
  const recovered = await open(page);
  assert.ok(recovered.items.some(item => item.id === edited.id && item.text === updated));
  pass('C17-management', { restored: pop.sha256, uploaded: original.sha256, retryFrom: 'disabled',
    restoredPrivateData: true, screenshot: await shot(page, '14-recovered') });

  begin('B10-delete');
  await button(row, '删除这条用语').click();
  await panel.getByText('还没有快捷用语', { exact: true }).waitFor();
  assert.equal(await row.count(), 0);
  await page.keyboard.press('Escape');
  assert.deepEqual((await open(page)).items, []);
  pass('B10-delete', { screenshot: await shot(page, '15-removed') });
}

// Separate component-level regression. No network, browser or live bootstrap data are modified.
async function omittedModel() {
  const options = [];
  globalThis.window = { name: '', addEventListener() {} };
  globalThis.document = {
    documentElement: { lang: 'en' },
    createElement(tag) {
      const element = { addEventListener() {}, setAttribute() {}, append() {} };
      if (tag === 'option') options.push(element);
      return element;
    },
  };
  try {
    const { analysisSettings } = await import('../.vendor-plugins-src/m32/packages/feedback/ui/form.js');
    analysisSettings({ clientId: 'x' }, { note: text => text, clients: [
      { id: 'x', label: 'No model' }, { id: 'y', label: 'With model', model: 'Declared' },
    ] });
    assert.deepEqual(options.map(node => node.textContent), ['No model', 'With model · Declared']);
    pass('feedback-omitted-model-component', { scope: 'component only, synthetic inputs', labels: options.map(node => node.textContent) });
  } finally {
    delete globalThis.window;
    delete globalThis.document;
  }
}

try {
  begin('component');
  await omittedModel();
  await boot();
  const page = await user();
  const { center, side, pop } = await cleanStart(page);
  const thread = memberRun ? await create(page, '成员验证 ' + key) : await projectPair(page, side);
  await feedback(page, center, thread);
  if (!memberRun) await phrases(page, pop);
  assert.deepEqual(report.external, []);
  assert.deepEqual(report.browserErrors, []);
  report.status = 'PASS';
} catch (error) {
  report.status = 'FAIL';
  report.error = String(error.stack).slice(-1600);
  if (browser?.isConnected()) {
    const page = browser.contexts()[0]?.pages()[0];
    if (page) await shot(page, 'failure').catch(() => {});
  }
  process.exitCode = 1;
} finally {
  save();
  await browser?.close();
  const actual = realpathSync(sandbox);
  assert.equal(actual, sandbox);
  assert.ok(actual.startsWith(temp + sep + 'm32-ui-' + mode + '-'));
  rmSync(actual, { recursive: true, force: true, maxRetries: 9 });
  report.scratchCleaned = !existsSync(sandbox);
  report.finished = new Date().toISOString();
  save();
  console.log(report.status, report.step, report.error?.slice(0, 280) || '');
}
