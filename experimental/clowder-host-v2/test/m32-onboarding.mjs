import { webPort as configuredPort } from '../src/port.mjs';
// Browser-only onboarding check. The caller owns the isolated host and the
// injected startup conditions. Do not restart probes or send agent messages.
import assert from 'node:assert/strict';
import { verifyStall } from './m32-probe-marker.mjs';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statfsSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserEnvironment } from './m32-browser-env.mjs';
import { base, data, directory, instance, read, save, sha, until } from './m32-harness.mjs';

const phase = process.argv[3];
assert.ok(['timeout', 'slow', 'empty'].includes(phase) && process.argv.length === 4,
  'node test/m32-onboarding.mjs <instance> <timeout|slow|empty>');
const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
assert.equal(root, process.cwd());
assert.equal(process.platform, 'win32');
assert.equal(realpathSync(data), data);
assert.equal(base, 'http://127.0.0.1:'+configuredPort());
for (const [disk, gb] of [[process.env.SystemRoot, 15], [root, 30]]) {
  const { bavail, bsize } = statfsSync(disk);
  assert.ok(bavail * bsize >= gb * 1024 ** 3, 'Low disk. Stop.');
}
const temp = join(root, '.tmp');
assert.equal(realpathSync(temp), temp);
assert.equal(realpathSync(process.env.TEMP), temp);
const out = directory('onboarding/' + instance);
assert.equal(realpathSync(out), out);
const scratch = mkdtempSync(join(temp, 'm32-onboarding-'));
Object.assign(process.env, { TEMP: scratch, TMP: scratch, TMPDIR: scratch, PLAYWRIGHT_BROWSERS_PATH: join(temp, 'playwright') });

const report = {
  instance, phase, flavor: phase === 'empty' ? 'none' : phase, started: new Date().toISOString(),
  status: 'RUNNING', steps: {}, screens: [], browserErrors: [], external: [], mutations: [],
};
const persist = () => save(join(out, 'verdict.json'), report);
const step = (name, evidence) => {
  report.steps[name] = { status: 'PASS', ...evidence };
  persist();
};
const log = join(data, 'receipts.jsonl');
const rows = () => readFileSync(log, 'utf8').split('\n').slice(0, -1).map((line, i) => ({ ...JSON.parse(line), line: i + 1 }));
const ids = phase === 'empty' ? [] : ['agy', 'claude-code', 'codex', 'dsh', 'kimi', 'opencode'];
const byAccount = a => JSON.stringify([a.carrier, a.accountId]);
const profile = ({ id, accountId, carrier, status, probing, available, requiresSetup, reason }) =>
  ({ id, accountId, carrier, status, probing, available, requiresSetup, timeout: reason === 'detect timeout' });
let browser, page;
const $ = selector => page.locator(selector);
const card = id => $('#providers > .client[data-id="' + id + '"]');
async function shot(label) {
  const name = label + '.png';
  await page.screenshot({ path: join(out, name), animations: 'disabled' });
  report.screens.push(name);
  persist();
  return name;
}
async function get(path) {
  const response = await page.request.get(base + '/api/' + path, { timeout: 8000, maxRedirects: 0 });
  assert.equal(response.status(), 200, path + ' HTTP ' + response.status());
  return response.json();
}
async function launch() {
  const executablePath = process.env.SPIKE_CHROME || process.env.CHROME_PATH ||
    join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe');
  assert.ok(existsSync(executablePath));
  const { chromium } = await import('playwright-core');
  browser = await chromium.launch({
    executablePath, headless: true, downloadsPath: scratch, env: browserEnvironment(scratch),
    args: ['--enable-automation', '--disable-background-networking', '--disable-component-update', '--disable-breakpad',
      '--disable-crash-reporter', '--disable-sync', '--no-first-run', '--no-default-browser-check',
      '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disk-cache-dir=' + join(scratch, 'cache')],
  });
  const cdp = await browser.newBrowserCDPSession();
  report.browserPid = (await cdp.send('SystemInfo.getProcessInfo')).processInfo.find(p => p.type === 'browser').id;
  const args = (await cdp.send('Browser.getBrowserCommandLine')).arguments;
  const dir = args.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
  assert.ok(realpathSync(dir).startsWith(scratch + sep));
  report.profileIsolated = true;
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 }, locale: 'zh-CN', colorScheme: 'light', serviceWorkers: 'block',
  });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === base || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    report.external.push(url.protocol);
    return route.abort('internetdisconnected');
  });
  page = await context.newPage();
  page.setDefaultTimeout(11000);
  page.on('pageerror', error => report.browserErrors.push(error.message.slice(0, 200)));
  page.on('request', req => {
    if (req.method() === 'POST') report.mutations.push(req.url() === base + '/api/commands' ? req.postDataJSON().type : 'other');
  });
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await $('#setup').waitFor();
  const health = await get('health');
  const entry = rows().findLast(e => e.kind === 'listening' && e.port === configuredPort());
  assert.equal(health.pid, entry.pid, 'Host PID does not match requested instance');
  report.hostPid = health.pid;
  report.startLine = entry.line;
  const initial = await get('projection');
  assert.deepEqual(initial.teams, []);
  assert.deepEqual(initial.projects, []);
  const language = await $('html').getAttribute('lang');
  const first = await $('#probe-summary').innerText();
  step('fresh', { language, initialSummary: first, emptyTeams: true, emptyProjects: true,
    listening: entry, source: relative(root, log), screenshot: await shot('01-open') });
}

// Compare every client package, detection receipt, availability response and
// first-run menu by ID. UI labels are evidence, never join keys.
async function observe() {
  const providers = await until(async () => {
    const clients = await get('providers');
    if (clients.length !== ids.length) return;
    const accounts = clients.flatMap(p => p.accounts);
    if (phase === 'slow') {
      const stalled = accounts.find(a => a.id === 'agy' && a.accountId === 'slow');
      assert.ok(stalled?.probing, 'The deliberately slow ACP account is not probing at observation time');
      if (!['agy', 'codex'].every(id => accounts.some(a => a.id === id && a.accountId === 'native' && a.available))) return;
      if (accounts.some(a => a !== stalled && a.probing)) return;
    } else if (accounts.some(a => a.probing)) return;
    const ui = await $('#providers > .client').evaluateAll(cards => cards.map(c => [c.dataset.id, c.dataset.status]));
    if (ui.length === clients.length && clients.every(p => ui.some(([id, status]) => id === p.id && status === p.status))) return clients;
  }, 'stable onboarding options while independent checks are live', 42);
  const observedAt = Date.now();
  assert.deepEqual(providers.map(p => p.id).sort(), ids);
  const inventory = await get('extensions');
  const clients = inventory.installed.flatMap(p => (p.clients ?? []).map(c => ({ ...c, plugin: p })));
  assert.deepEqual(clients.map(c => c.id).sort(), ids, 'Installed client count or ID conflict');
  const menu = await $('#providers > .client').evaluateAll(cards => cards.map(c => {
    const check = c.querySelector('input[type=checkbox]');
    const picker = c.querySelector('select[name=provider]');
    const active = c.querySelector('select[name=accountId]');
    const options = select => [...select.options].map(o => ({ id: o.value, disabled: o.disabled }));
    const bounds = check.getBoundingClientRect();
    const detail = c.querySelector('.probe-reason');
    return { id: c.dataset.id, plugin: c.dataset.plugin, provider: c.dataset.provider,
      label: picker.selectedOptions[0].textContent, picker: picker.value, disabled: picker.disabled,
      invited: check.checked, enabled: !check.disabled, checkId: check.value,
      rendered: bounds.width > 0 && bounds.height > 0, status: c.dataset.status, choices: options(picker),
      account: active?.value, accounts: active && options(active), effective: c.querySelector('.effective')?.innerText,
      timeoutMessage: detail && /timeout|timed out|超时/i.test(detail.innerText) ? detail.innerText : null,
      repair: c.querySelector('button[data-plugin-id]')?.innerText };
  }));
  assert.deepEqual(menu.map(c => c.id).sort(), ids);
  const ready = providers.filter(p => p.available).map(p => p.id);
  const summary = await $('#probe-summary').innerText();
  assert.ok(summary.includes(ready.length + ' / ' + providers.length), summary);
  const logRows = rows().filter(e => e.line > report.startLine);
  const folder = join(root, 'packages-local', 'm32-' + phase);
  const manifests = phase === 'empty' ? [] : readdirSync(folder).filter(name => /^agent-[\w-]+\.json$/.test(name))
    .map(name => read(join(folder, name)));
  assert.equal(manifests.length, ids.length);
  const checks = [];
  for (const p of providers) {
    const row = menu.find(c => c.id === p.id);
    const client = clients.find(c => c.id === p.id);
    const pack = manifests.find(m => m.id === p.pluginId);
    assert.ok(pack && /^[\w.-]+\.tgz$/.test(pack.file));
    assert.equal(sha(readFileSync(join(folder, pack.file))), pack.sha256);
    const started = logRows.find(e => e.kind === 'started' && e.id === pack.id);
    const catalog = inventory.catalog.filter(c => c.id === pack.id);
    assert.equal(catalog.length, 1);
    assert.equal(client.plugin.state, 'running');
    for (const record of [catalog[0], started, client.plugin, p]) {
      assert.equal(record.sha256, pack.sha256);
      assert.equal(record.version, pack.version);
    }
    assert.equal(client.plugin.id, p.pluginId);
    assert.deepEqual([row.provider, row.picker, row.checkId, row.plugin, row.status],
      [p.id, p.id, p.id, p.pluginId, p.status]);
    assert.ok(row.rendered && row.label);
    assert.deepEqual([row.invited, row.enabled, row.disabled], [p.available, p.available, !p.available]);
    assert.deepEqual(row.choices, providers.map(c => ({ id: c.id, disabled: !c.available })));
    if (p.available) {
      assert.ok(row.effective);
      assert.equal(row.account, byAccount(p));
      assert.deepEqual(row.accounts, p.accounts.map(a => ({ id: byAccount(a), disabled: !a.available })));
    }
    const facts = [];
    for (const a of p.accounts) {
      assert.equal(a.available, a.status === 'ready' && !a.requiresSetup);
      const match = e => e.accountId === a.accountId && e.carrier === a.carrier && e.sha256 === p.sha256;
      const attempt = logRows.find(e => match(e) && e.kind === 'native.spawn' && !e.turnId && e.provider === p.id);
      const outcome = logRows.findLast(e => match(e) && e.kind === 'probe' && e.id === p.id);
      if (!a.probing) {
        assert.ok(outcome);
        assert.deepEqual(profile(outcome), profile(a));
      }
      const proof = { ...profile(a), startedAt: attempt?.at, attempt: attempt?.line, pid: attempt?.pid, outcome: outcome?.line };
      if (a.probing || phase === 'timeout') {
        assert.ok(attempt && !a.available);
        const marker = read(join(temp, 'probe-stall-' + attempt.pid + '.json'));
        verifyStall(marker, attempt, report.steps.fresh.listening, a.carrier, outcome, observedAt);
        proof.observedAt = observedAt;
        proof.injected = marker;
      }
      if (phase === 'timeout') {
        assert.equal(a.reason, 'detect timeout');
        assert.match(row.timeoutMessage, /检测超时|Detection timed out/);
        assert.ok(row.repair);
      }
      facts.push(proof);
    }
    checks.push({ clientId: p.id, pluginId: pack.id, archive: pack.file, version: pack.version, sha256: pack.sha256,
      startedLine: started.line, selected: profile(p), accounts: facts, ui: row });
  }
  if (phase === 'empty') {
    assert.deepEqual(inventory.catalog, []);
    assert.deepEqual(inventory.installed, []);
    assert.equal(await $('#choices').isVisible(), false);
  }
  if (phase === 'timeout') assert.deepEqual(ready, []);
  step('options', { at: Date.now(), ids, ready, summary, checks, screenshot: await shot('02-options') });
}

async function liveSelection() {
  const before = Date.now();
  const row = card('agy');
  const check = row.locator('input[type=checkbox]');
  const details = row.locator('details');
  await details.locator('summary').click();
  const choice = details.locator('select[name=accountId]');
  await choice.waitFor();
  const accounts = await choice.evaluate(select => [...select.options].map(o => ({
    id: JSON.parse(o.value)[1], disabled: o.disabled, selected: o.selected, label: o.textContent,
  })));
  assert.deepEqual(accounts.map(a => [a.id, a.disabled, a.selected]),
    [['native', false, true], ['slow', true, false]]);
  await check.uncheck();
  assert.equal(await check.isChecked(), false);
  await check.check();
  assert.equal(await check.isChecked(), true);
  const screenshot = await shot('03-native-ready');
  const providers = await get('providers');
  const agy = providers.find(p => p.id === 'agy');
  assert.ok(agy.probing && agy.available && agy.accountId === 'native');
  assert.ok(agy.accounts.some(a => a.accountId === 'slow' && a.probing && !a.available));
  assert.ok(providers.some(p => p.id === 'codex' && p.available));
  assert.ok(await card('codex').locator('input[type=checkbox]').isChecked());
  assert.deepEqual(report.mutations, []);
  step('pending', { before, after: Date.now(), accounts, checkedAgain: true, stillProbing: true, screenshot });
}

async function closeSettings() {
  await $('#extensions .bar button').click();
  await $('#extensions').waitFor({ state: 'detached' });
}

async function repair() {
  const fixes = [];
  for (const id of ids) {
    const row = card(id);
    const opener = row.locator('button[data-plugin-id]');
    const plugin = await opener.getAttribute('data-plugin-id');
    assert.equal(plugin, await row.getAttribute('data-plugin'));
    await opener.click();
    const form = $('#extensions [data-configure="' + plugin + '"]');
    await form.waitFor();
    assert.equal(await form.locator('input[name=accountId]').inputValue(), 'native');
    const check = form.locator('.tools button').last();
    assert.ok(await check.isVisible() && await check.isEnabled());
    fixes.push({ id, plugin, opened: true, control: await check.innerText() });
    if (fixes.length === 1) await shot('03-configure');
    await closeSettings();
  }
  await $('#repair').click();
  await $('#diagnostics').waitFor();
  const hint = await $('#repair-hint').innerText();
  assert.match(hint, /记笔记|save notes/i);
  const issues = await $('#issues li').allInnerTexts();
  assert.equal(issues.length, ids.length);
  for (const issue of issues) assert.match(issue, /timeout|timed out|超时/i);
  const diagnostics = await shot('04-repair');
  await $('#diagnose-settings').click();
  await $('#extensions .sheet-body button').first().waitFor();
  if (phase === 'empty') assert.equal(await $('#extensions [data-installed], #extensions [data-catalog]').count(), 0);
  const settings = await shot('05-plugins');
  await closeSettings();
  await $('#dismiss').click();
  await $('#diagnostics').waitFor({ state: 'hidden' });
  assert.deepEqual(report.mutations, [], 'No automatic retry or mutation before explicit confirmation');
  step('repair', { fixes, diagnostics, settings, issues, hint });
}

async function clickCommand(id, type) {
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url() === base + '/api/commands' && r.request().method() === 'POST' &&
      r.request().postDataJSON().type === type),
    $(id).click(),
  ]);
  assert.equal(response.status(), 200);
  return response.json();
}
async function note() {
  const key = randomUUID().slice(0, 8);
  await $('#name').fill('Onboarding ' + key);
  const { threadId } = await clickCommand('#create', 'project.create');
  await $('#text').waitFor();
  const route = await $('#route').innerText();
  assert.match(route, /本地记事|local notes/i);
  const action = await $('#send').innerText();
  assert.match(action, /保存笔记|save note/i);
  assert.equal(await $('#targets input').count(), 0);
  const text = 'Note ' + key;
  await $('#text').fill(text);
  const { messageId, targets, mode } = await clickCommand('#send', 'message.send');
  assert.deepEqual(targets, []);
  assert.equal(mode, 'note');
  const bubble = $('#messages article[data-message="' + messageId + '"]');
  await bubble.waitFor();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await bubble.waitFor();
  assert.equal(await bubble.locator('p').first().innerText(), text);
  const { thread } = await get('projection?threadId=' + encodeURIComponent(threadId));
  assert.equal(thread.members.length, 0);
  assert.deepEqual(thread.messages.map(m => [m.id, m.role, m.text, m.status]), [[messageId, 'user', text, 'delivered']]);
  assert.ok(report.mutations.every(op => ['project.create', 'draft.save', 'thread.read', 'message.send'].includes(op)));
  step('continue', { route, action, threadId, messageId, mode, targets, restored: true,
    screenshot: await shot('06-local-note') });
}

try {
  persist();
  await launch();
  await observe();
  if (phase === 'slow') await liveSelection();
  else {
    await repair();
    await note();
  }
  assert.equal((await get('health')).pid, report.hostPid);
  assert.deepEqual(report.browserErrors, []);
  assert.deepEqual(report.external, []);
  report.status = 'PASS';
} catch (error) {
  report.status = 'FAIL';
  report.error = String(error.stack).slice(0, 1300);
  if (browser?.isConnected() && page) await shot('failure').catch(() => {});
} finally {
  try {
    await browser?.close();
    assert.equal(realpathSync(scratch), scratch);
    assert.ok(scratch.startsWith(temp + sep + 'm32-onboarding-'));
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    report.scratchCleaned = !existsSync(scratch);
    assert.ok(report.scratchCleaned);
  } catch (error) {
    report.status = 'FAIL';
    report.cleanupError = error.message.slice(0, 300);
  }
  report.finished = new Date().toISOString();
  persist();
  console.log(phase, report.status, relative(root, out), report.error?.slice(0, 300) || '');
  if (report.status !== 'PASS') process.exitCode = 1;
}
