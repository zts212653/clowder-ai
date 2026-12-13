import { webPort as configuredPort } from '../src/port.mjs';
// Run with a fresh "workflow" instance and a real catalog. All product writes
// are browser actions. Independent GETs, CDP network observations and the
// instance receipt stream verify what the user saw. No responses are mocked.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync, statfsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { browserEnvironment } from './m32-browser-env.mjs';
import { base, instance, directory, receipts, save, sha, until } from './m32-harness.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
assert.equal(process.platform, 'win32');
assert.equal(root, process.cwd());
assert.equal(base, 'http://127.0.0.1:'+configuredPort());
for (const [disk, gb] of [[process.env.SystemRoot, 15], [root, 30]]) {
  const { bavail, bsize } = statfsSync(disk);
  assert.ok(bavail * bsize >= gb * 1024 ** 3, 'Low disk. Stop.');
}
const temp = realpathSync(join(root, '.tmp'));
assert.equal(temp.toLowerCase(), resolve(root, '.tmp').toLowerCase());
const sandbox = mkdtempSync(join(temp, 'm32-workflow-'));
Object.assign(process.env, { TEMP: sandbox, TMP: sandbox, TMPDIR: sandbox, PLAYWRIGHT_BROWSERS_PATH: join(temp, 'playwright') });
const output = directory('workflow/' + instance);
const report = {
  instance, started: new Date().toISOString(), status: 'RUNNING', steps: {}, screens: [], posts: [],
  streams: [], browserErrors: [], external: [], networkDrops: [],
};
const key = randomUUID().slice(0, 7);
const alias = 'ink' + key;
const nickname = '墨笔' + key;
const original = '起点' + key;
const second = '观察' + key;
let browser, context, page, sessionCookie, primary, sibling, member, otherMember, tool;
const $ = selector => page.locator(selector);
const named = (where, name) => where.getByRole('button', { name, exact: true });
const idSelector = (kind, id) => '[data-' + kind + '="' + id + '"]';
const conversation = id => $('#projects ' + idSelector('thread', id));
const article = id => $('#messages article' + idSelector('message', id));
const persist = () => save(join(output, 'verdict.json'), report);
function step(title) {
  console.log(instance, title);
  report.active = title;
  persist();
}
function pass(id, evidence) {
  report.steps[id] = { result: 'PASS', ...evidence };
  persist();
}
async function shot(title) {
  const name = title + '.png';
  await page.screenshot({ path: join(output, name), animations: 'disabled' });
  report.screens.push(name);
  persist();
  return name;
}

async function read(path) {
  const response = await fetch(base + '/api/' + path, {
    headers: { Cookie: sessionCookie }, signal: AbortSignal.timeout(15000),
  });
  assert.equal(response.status, 200, path + ' HTTP ' + response.status);
  return response.json();
}
const inspect = async id => (await read('projection?threadId=' + encodeURIComponent(id))).thread;
const memberOf = async id => (await inspect(id)).members.find(m => m.id === member);
async function write(action, click, path = 'commands') {
  const [reply] = await Promise.all([
    page.waitForResponse(r => {
      if (r.url() !== base + '/api/' + path || r.request().method() !== 'POST') return false;
      const input = r.request().postDataJSON();
      return (input.type || input.action) === action;
    }, { timeout: 35000 }),
    click(),
  ]);
  const input = reply.request().postDataJSON();
  const result = await reply.json();
  report.posts.push({ action, status: reply.status(), id: input.id, sha256: input.sha256,
    responseId: result.messageId || result.proposalId || result.threadId || result.memberId,
    threadId: input.threadId, requestId: input.requestId });
  persist();
  assert.equal(reply.status(), 200, action + ' · ' + (result.error || 'HTTP ' + reply.status()));
  return { result, input };
}
const action = (name, locator) => write(name, () => locator.click());
const closed = id => $(id).waitFor({ state: 'detached' });
async function clearDialog(id) {
  await $(id + ' .bar button').click();
  await closed(id);
}

async function launch() {
  const executablePath = process.env.SPIKE_CHROME || process.env.CHROME_PATH ||
    join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe');
  assert.ok(existsSync(executablePath));
  const { chromium } = await import('playwright-core');
  browser = await chromium.launch({
    executablePath, headless: true, downloadsPath: sandbox, env: browserEnvironment(sandbox),
    args: ['--enable-automation', '--disable-background-networking', '--disable-component-update', '--disable-breakpad',
      '--disable-crash-reporter', '--disable-sync', '--no-first-run', '--no-default-browser-check',
      '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disk-cache-dir=' + join(sandbox, 'cache')],
  });
  const cdp = await browser.newBrowserCDPSession();
  const argv = (await cdp.send('Browser.getBrowserCommandLine')).arguments;
  const profile = argv.find(s => s.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
  assert.ok(realpathSync(profile).startsWith(sandbox + sep));
  report.profileIsolated = true;
  report.browserPid = (await cdp.send('SystemInfo.getProcessInfo')).processInfo.find(p => p.type === 'browser').id;
  context = await browser.newContext({
    viewport: { width: 1280, height: 800 }, locale: 'zh-CN', colorScheme: 'light', serviceWorkers: 'block',
  });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === base || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    report.external.push(url.protocol);
    await route.abort('internetdisconnected');
  });
  page = await context.newPage();
  page.setDefaultTimeout(18000);
  page.on('pageerror', error => report.browserErrors.push(error.message.slice(0, 220)));
  const net = await context.newCDPSession(page);
  await net.send('Network.enable');
  net.on('Network.requestWillBeSent', e => {
    if (!e.request.url.startsWith(base + '/api/events?')) return;
    report.streams.push({ req: e.requestId, after: Number(new URL(e.request.url).searchParams.get('after')), events: [] });
  });
  net.on('Network.eventSourceMessageReceived', e => {
    const stream = report.streams.findLast(s => s.req === e.requestId);
    if (!stream) return;
    const data = JSON.parse(e.data);
    if (data.type !== 'plugins.changed') stream.events.push([Number(e.eventId), data.type]);
  });
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await $('#setup').waitFor();
  persist();
  const cookie = (await context.cookies(base)).find(c => c.name === 'v2_'+configuredPort() && c.httpOnly);
  assert.ok(cookie);
  sessionCookie = cookie.name + '=' + cookie.value;
  const health = await read('health');
  assert.equal(health.pid, receipts().findLast(r => r.kind === 'listening').pid);
  report.hostPid = health.pid;
  const empty = await read('projection');
  assert.equal(empty.projects.length, 0);
  const providers = await until(async () => {
    const rows = await read('providers');
    return rows.length === 6 && rows.every(p => p.available && !p.probing) && rows;
  }, 'six available providers', 110);
  assert.equal(new Set(providers.map(p => p.id)).size, 6);
  const option = providers.find(p => p.id === 'codex');
  assert.ok(option);
  await page.waitForFunction(() => document.querySelectorAll('#providers input[type=checkbox]:enabled:checked').length === 6);
  pass('start', { emptyProjects: 0, ids: providers.map(p => p.id), screenshot: await shot('01-ready') });
}

// Independent of the upload / rollback journey in m32-ui. The optional
// packages here exercise a real unmet dependency and a failed activation.
async function dependencies() {
  step('C17 dependency and retry');
  const addon = 'fixture.m32-addon', baseId = 'fixture.m32-base';
  await $('#settings').click();
  const inventory = $('#extensions');
  const installed = id => inventory.locator(idSelector('installed', id));
  const sequence = [];
  const check = async (id, state) => {
    const row = installed(id);
    if (state) await inventory.locator(idSelector('installed', id) + '[data-state="' + state + '"]').waitFor();
    else await row.waitFor({ state: 'detached' });
    const item = (await read('extensions')).installed.find(item => item.id === id);
    assert.equal(item?.state, state);
    if (state) assert.equal(await row.getAttribute('data-sha256'), item.sha256);
    sequence.push({ id, state: state || 'removed', sha256: item?.sha256, reason: item?.reason });
    return item;
  };
  const change = async (verb, control) => {
    const { result } = await write(verb, () => control.click(), 'extensions');
    await inventory.locator('[aria-busy=true]').waitFor({ state: 'detached' });
    return result;
  };
  const add = async id => {
    const pack = inventory.locator(idSelector('catalog', id));
    const preview = await change('preview', named(pack, '查看权限与安装'));
    const confirm = inventory.locator(idSelector('preview', id));
    await confirm.waitFor();
    const text = await confirm.innerText();
    assert.ok(text.includes('权限') && text.includes('依赖') && text.includes(preview.sha256));
    if (id === addon) {
      assert.ok(JSON.stringify(preview.dependencies).includes(baseId));
      assert.ok(text.includes(baseId));
      await shot('02-dependency-preview');
    }
    await change('install', named(confirm, '确认安装'));
  };
  await add(addon);
  await check(addon, 'waiting');
  assert.ok((await installed(addon).locator('.dependency-state').innerText()).includes(baseId));
  await add(baseId);
  await check(baseId, 'running');
  const error = await check(addon, 'failed');
  assert.ok(error.reason && (await installed(addon).innerText()).includes(error.reason));
  await installed(addon).scrollIntoViewIfNeeded();
  await shot('03-real-failure');
  await change('retry', named(installed(addon), '重试'));
  const ready = await check(addon, 'running');
  assert.equal(ready.sha256, error.sha256);
  await installed(addon).scrollIntoViewIfNeeded();
  await shot('04-retry-ready');
  await change('disable', named(installed(baseId), '停用'));
  await check(baseId, 'disabled');
  await check(addon, 'waiting');
  await change('enable', named(installed(baseId), '启用'));
  await check(baseId, 'running');
  await check(addon, 'running');
  for (const id of [addon, baseId]) {
    await named(installed(id), '卸载').click();
    await change('uninstall', named(installed(id), '确认卸载'));
    await check(id);
  }
  await clearDialog('#extensions');
  pass('C17-dependencies', { sequence });
}

async function active(id) {
  await $('#projects [aria-current=page]' + idSelector('thread', id)).waitFor();
  await $('#text').waitFor();
}
async function jump(id) {
  await conversation(id).click();
  await active(id);
}
async function reload(id) {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await active(id);
  await $('#connection.online').waitFor();
}
const memberRow = () => $('#members-dialog ' + idSelector('member', member));
const settings = () => $('#thread-options').click();
const list = () => $('#members-open').click();
async function configure() {
  step('C10 Team and identity');
  await $('#name').fill('工作流 ' + key);
  const { result, input } = await action('project.create', $('#create'));
  primary = result.threadId;
  await active(primary);
  await $('#connection.online').waitFor();
  const roster = (await inspect(primary)).members;
  assert.equal(roster.length, 6);
  member = roster.find(m => m.provider === 'codex').id;
  otherMember = roster.find(m => m.id !== member).id;
  assert.deepEqual(roster.map(m => m.id), input.members.map(m => m.id));
  await list();
  await $('#members-dialog input[name=team]').fill('协作组 ' + key);
  await action('team.update', named($('#members-dialog'), '保存团队'));
  await closed('#members-dialog [aria-busy=true]');
  await named(memberRow(), '编辑成员').click();
  const editor = $('#member-form');
  await editor.locator('[name=name]').fill(nickname);
  await editor.locator('[name=avatar]').fill('墨');
  await editor.locator('[name=kind]').fill('项目猫');
  await editor.locator('[name=group]').fill('蓝组');
  await editor.locator('[name=description]').fill('按用户指令给出简短回复');
  await $('#alias').fill(alias);
  await $('#alias').press('Enter');
  await action('member.update', $('#member-save'));
  await memberRow().waitFor();
  await clearDialog('#members-dialog');
  await reload(primary);
  const updated = await inspect(primary);
  const record = updated.roster.find(m => m.id === member);
  assert.equal(updated.teamName, '协作组 ' + key);
  assert.equal(record.name, nickname);
  assert.equal(record.avatar, '墨');
  assert.deepEqual(record.aliases, [alias]);
  assert.equal(record.group, '蓝组');
  assert.equal(record.accountId, 'native');
  assert.equal(record.carrier, 'cli');
  await list();
  const card = memberRow();
  assert.ok((await card.innerText()).includes(nickname));
  const [quotaReply] = await Promise.all([
    page.waitForResponse(r => r.url().startsWith(base + '/api/models?')),
    card.locator('.quota-refresh').click(),
  ]);
  assert.equal(quotaReply.status(), 200);
  await card.locator('.quota-refresh:not([aria-busy])').waitFor();
  const quota = (await quotaReply.json()).quota;
  const line = await card.locator('.member-quota').innerText();
  assert.ok(line && (quota != null || line.includes('未上报')));
  await card.scrollIntoViewIfNeeded();
  pass('C10-profile', { ids: roster.map(m => m.id), member, name: nickname, group: record.group, avatar: record.avatar,
    quotaReported: quota != null, quotaLabel: line, screenshot: await shot('05-member') });
  await clearDialog('#members-dialog');
}

async function setEffort(thread, effort) {
  await list();
  await named(memberRow(), '本对话模型与强度').click();
  const choice = $('#members-dialog select[name=effort]');
  if (await choice.locator('option[value="' + effort + '"]').count()) await choice.selectOption(effort);
  else {
    await choice.selectOption('__manual__');
    await $('#members-dialog [name=customEffort]').fill(effort);
  }
  await action('thread.member', named($('#members-dialog'), '仅本对话保存'));
  await memberRow().waitFor();
  assert.ok((await memberRow().innerText()).includes(effort));
  assert.equal((await memberOf(thread)).override.effort, effort);
  await clearDialog('#members-dialog');
}

async function setupTool() {
  step('Grant controlled MCP');
  await $('#grants-open').click();
  await $('#grant-member').selectOption(member);
  const dialog = $('#permissions');
  const external = dialog.locator('[data-grant="text_fingerprint"]:not([data-allowed])').first();
  const { result: published } = await write('publish', () => named(external, '发布到当前项目').click(), 'grants');
  const target = dialog.locator('[data-grant="text_fingerprint"][data-allowed=false]');
  await write('grant', () => named(target, '授予').click(), 'grants');
  await dialog.locator('[data-grant="text_fingerprint"][data-allowed=true]').waitFor();
  const grants = await read('grants?threadId=' + primary);
  tool = grants.grants.find(g => g.kind === 'tool' && g.name === 'text_fingerprint' && g.memberId === member);
  assert.ok(tool && tool.sha256 === published.sha256);
  pass('C15-ui-grant', { name: tool.name, memberId: tool.memberId, sha256: tool.sha256, screenshot: await shot('06-tool') });
  await clearDialog('#permissions');
}

const updateChat = async () => {
  await action('thread.update', named($('#thread-settings'), '保存对话'));
  await closed('#thread-settings');
};
const sentMessage = async text => {
  if (text != null) await $('#text').fill(text);
  const { result } = await action('message.send', $('#send'));
  assert.ok(result.turnId && result.messageId);
  await article(result.messageId).waitFor();
  await page.waitForFunction(() => document.getElementById('text').value === '');
  return result;
};
async function finished(id, result, count = 1) {
  const rows = await until(async () => {
    const messages = (await inspect(id)).messages.filter(row => row.turnId === result.turnId);
    const replies = messages.filter(row => row.role === 'assistant');
    if (replies.length !== count || replies.some(m => ['queued', 'running'].includes(m.status))) return;
    assert.equal(messages.filter(m => m.role === 'user' && m.id === result.messageId).length, 1);
    return replies;
  }, 'completed real responses', 205);
  assert.equal(new Set(rows.map(row => row.memberId)).size, count);
  for (const row of rows) {
    assert.equal(row.status, 'completed', row.error);
    assert.ok(row.text.trim() && row.model);
    assert.deepEqual(row.events.map(e => e.seq), row.events.map((_, i) => i + 1));
  }
  return rows;
}
async function metrics(message) {
  const bubble = article(message.id);
  await bubble.locator('details.trace').waitFor();
  const trace = bubble.locator('.trace');
  if (!(await trace.evaluate(node => node.open))) await trace.locator('summary').click();
  await trace.locator('.actual-model').waitFor();
  assert.ok((await trace.locator('.actual-model').innerText()).includes(message.model));
  assert.equal(message.modelSource, 'served');
  assert.match(await trace.locator('.actual-model').innerText(), /服务端报告|Provider reported/);
  const measured = await trace.locator('[data-measure]').evaluateAll(nodes =>
    Object.fromEntries(nodes.map(node => [node.dataset.measure, node.innerText])));
  for (const k of ['inputTokens', 'outputTokens', 'totalTokens', 'contextTokens', 'contextLimit']) {
    const expected = message.usage?.[k];
    assert.equal(measured[k], expected == null ? '未上报' : String(expected), k);
  }
  const exactCost = await trace.locator('[data-measure="cost"]').getAttribute('title');
  const cost = message.usage?.cost;
  assert.equal(exactCost, cost == null ? null : cost + ' USD');
  assert.equal(measured.cost, cost == null ? '未上报' : Number(cost.toPrecision(12)) + ' USD');
  assert.equal(Number(await bubble.getAttribute('data-seq')), message.events.at(-1)?.seq || 0);
  const events = await trace.locator('.trace-row').evaluateAll(nodes =>
    nodes.map(node => [Number(node.dataset.seq), node.dataset.type]));
  assert.deepEqual(events, message.events.filter(e => e.type !== 'delta').map(e => [e.seq, e.type]));
  const visible = await trace.innerText();
  assert.doesNotMatch(visible, /(?:Bearer\s+\S{8,}|(?:sk-|gh[pousr]_)[\w-]{16,}|["']?sessionId["']?\s*[:=])/i);
  return { id: message.id, member: message.memberId, model: message.model, measured, exactCost, events };
}

async function organize() {
  step('C12 navigation, read state and C11 thread defaults');
  const defaultBefore = (await inspect(primary)).roster.find(m => m.id === member);
  await setEffort(primary, 'low');
  await settings();
  await $('#thread-settings [name=name]').fill(original);
  await $('#thread-settings [name=group]').fill('第一组');
  await $('#thread-settings [name=tags]').fill('蓝签,阅读,蓝签');
  await $('#thread-settings').getByLabel('置顶', { exact: true }).check();
  await $('#thread-settings').getByLabel('关注', { exact: true }).check();
  await updateChat();
  await $('#new-thread').click();
  await $('#thread-name').fill(second);
  const { result } = await action('thread.create', $('#thread-form [data-primary]'));
  sibling = result.threadId;
  await active(sibling);
  await setEffort(sibling, 'medium');
  const after = (await inspect(sibling)).roster.find(m => m.id === member);
  assert.deepEqual([after.model, after.effort], [defaultBefore.model, defaultBefore.effort]);
  await reload(sibling);
  const a = await inspect(primary);
  const b = await inspect(sibling);
  assert.equal(a.name, original);
  assert.equal(a.group, '第一组');
  assert.deepEqual(a.tags, ['蓝签', '阅读']);
  assert.ok(a.pinned && a.following && !a.archived);
  assert.equal(a.overrides[member].effort, 'low');
  assert.equal(b.overrides[member].effort, 'medium');
  assert.equal(await $('#projects [data-thread]').first().getAttribute('data-thread'), primary);
  assert.match(await conversation(primary).innerText(), /★.*起点/);
  assert.match(await conversation(primary).innerText(), /#蓝签/);
  await $('#nav-search').fill('蓝签');
  assert.equal(await conversation(sibling).count(), 0);
  await $('#nav-search').fill('');
  await $('#nav-view').selectOption('following');
  assert.equal(await conversation(primary).count(), 1);
  assert.equal(await conversation(sibling).count(), 0);
  await $('#nav-view').selectOption('all');
  pass('C12-pinned', { primary, sibling, tags: a.tags, group: a.group, shot: await shot('07-pin') });

  const billing = a.members.find(m => m.provider === 'claude-code');
  assert.ok(billing);
  const request = await sentMessage('@' + alias + ' @' + billing.id + ' 只回答 ' + key + '，不使用工具。');
  assert.deepEqual(request.targets.slice().sort(), [member, billing.id].sort());
  await jump(primary);
  const rows = await finished(sibling, request, 2);
  const reply = rows.find(row => row.memberId === member);
  assert.equal(reply.request.effort, 'medium');
  const event = receipts().find(e => e.turnId === request.turnId && e.kind === 'agent.context' && e.memberId === member);
  assert.equal(event?.effort, 'medium');
  await until(async () => (await inspect(sibling)).unread === 2, 'both completed in inactive chat');
  await reload(primary);
  await $('#nav-view').selectOption('unread');
  await conversation(sibling).locator('.unread').waitFor();
  assert.equal(await conversation(sibling).locator('.unread').innerText(), '2');
  assert.equal(await conversation(primary).count(), 0);
  const unread = await shot('08-unread');
  await $('#nav-view').selectOption('recent');
  await conversation(sibling).waitFor();
  await $('#nav-view').selectOption('all');
  await jump(sibling);
  await $('#messages').focus();
  await page.keyboard.press('End');
  await until(async () => (await inspect(sibling)).unread === 0, 'read through the last reply');
  const billingInfo = await metrics(rows.find(m => m.memberId === billing.id));
  await article(billingInfo.id).locator('.metrics').scrollIntoViewIfNeeded();
  const usage = await shot('09-usage');
  await settings();
  await $('#thread-settings').getByLabel('归档', { exact: true }).check();
  await updateChat();
  await jump(primary);
  await reload(primary);
  assert.equal(await conversation(sibling).count(), 0);
  await $('#nav-view').selectOption('archive');
  assert.equal(await conversation(sibling).count(), 1);
  await conversation(sibling).click();
  await active(sibling);
  await $('#nav-view').selectOption('all');
  await settings();
  await $('#thread-settings').getByLabel('归档', { exact: true }).uncheck();
  await updateChat();
  await jump(primary);
  assert.equal((await inspect(sibling)).archived, false);
  pass('C12-unread-archive', { unreadBeforeOpen: 2, readAfterOpen: true, archiveRestored: true, unread });
  pass('C11-second-thread', { request, member, defaultEffort: after.effort, effort: event.effort,
    reportedModel: reply.model, billingInfo, screenshot: usage });
}

async function proposals() {
  step('C12 linked conversations');
  const records = [];
  for (const [verb, label, status] of [
    ['reject', '拒绝', 'rejected'], ['withdraw', '撤回', 'withdrawn'], ['accept', '接受', 'accepted'],
  ]) {
    await settings();
    await $('#thread-settings [name=proposed]').fill('关联 ' + key + ' ' + verb);
    const { result: { proposalId } } = await action('thread.propose', named($('#thread-settings'), '提议新对话'));
    await closed('#thread-settings');
    await settings();
    const item = $('#thread-settings ' + idSelector('proposal', proposalId));
    assert.equal(await item.getAttribute('data-status'), 'pending');
    const { result } = await action('thread.' + verb, named(item, label));
    await closed('#thread-settings');
    const state = await inspect(primary);
    const fact = state.proposals.find(p => p.id === proposalId);
    assert.equal(fact.status, status);
    records.push(fact);
    if (status === 'accepted') {
      const linked = result.linkedThreadId;
      assert.equal(state.related.filter(row => row.id === linked).length, 1);
      await active(linked);
      await settings();
      await $('#thread-settings ' + idSelector('related', primary)).click();
      await active(primary);
    } else assert.equal(fact.linkedThreadId, null);
  }
  await reload(primary);
  await settings();
  const dialog = $('#thread-settings');
  for (const fact of records) {
    const row = dialog.locator(idSelector('proposal', fact.id));
    assert.equal(await row.getAttribute('data-status'), fact.status);
    assert.equal(await row.locator('button').count(), 0);
  }
  assert.equal((await read('projection')).projects[0].threads.length, 3);
  await dialog.locator('[data-related]').scrollIntoViewIfNeeded();
  pass('C12-proposals', { records, screenshot: await shot('10-linked') });
  await clearDialog('#thread-settings');
}

async function inputSources() {
  step('C13 paste, reply, quote and per-thread draft');
  await $('#mode').selectOption('note');
  const note = '用户笔记 ' + key;
  const first = await sentMessage(note);
  const later = await sentMessage('独立引用 ' + key);
  assert.deepEqual(first.targets, []);
  assert.deepEqual(later.targets, []);
  await article(first.messageId).locator('.message-tools .copy').click();
  await until(async () => (await article(first.messageId).locator('.copy').textContent()) === '已复制', 'copy command', 2);
  await $('#text').focus();
  await page.keyboard.press('Control+v');
  await page.waitForFunction(value => document.getElementById('text').value === value, note);
  await named(article(first.messageId), '回复').click();
  await named(article(later.messageId), '引用').click();
  await $('#mode').selectOption('relay');
  const selected = [member, otherMember];
  for (const row of (await inspect(primary)).members) {
    const box = $('#targets ' + idSelector('member', row.id) + ' input');
    if (selected.includes(row.id)) await box.check();
    else await box.uncheck();
  }

  // Real Clipboard API and keyboard paste, not a synthetic paste event.
  await $('#text').focus();
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 96;
    const g = canvas.getContext('2d');
    g.fillStyle = '#f1f4fc';
    g.fillRect(0, 0, 128, 96);
    g.fillStyle = '#152138';
    g.fillRect(25, 25, 75, 45);
    const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
  });
  await page.keyboard.press('Control+v');
  await $('#sources [data-attachment]').waitFor();
  const fileName = 'excerpt-' + key + '.txt';
  const fileText = '样本文本 ' + key + '\n' + 'abcdefgh '.repeat(820);
  await $('#files').setInputFiles({ name: fileName, mimeType: 'text/plain', buffer: Buffer.from(fileText) });
  await $('#sources ' + idSelector('attachment', fileName)).waitFor();
  const draft = await until(async () => {
    const { draft } = await inspect(primary);
    return draft?.attachments.length === 2 && draft.mode === 'relay' && draft;
  }, 'accepted draft');
  assert.deepEqual(draft.targets.slice().sort(), selected.sort());
  assert.equal(draft.text, note);
  assert.equal(draft.replyTo, first.messageId);
  assert.deepEqual(draft.references, [later.messageId]);
  assert.equal(draft.attachments[0].type, 'image/png');
  assert.equal(Buffer.from(draft.attachments[1].data.split(',')[1], 'base64').toString(), fileText);
  await jump(sibling);
  assert.equal(await $('#text').inputValue(), '');
  assert.equal(await $('#sources button').count(), 0);
  await $('#text').fill('第二条草稿 ' + key);
  await jump(primary);
  await reload(primary);
  assert.equal(await $('#text').inputValue(), note);
  assert.equal(await $('#mode').inputValue(), 'relay');
  const recipients = await $('#targets input:checked').evaluateAll(nodes => nodes.map(n => n.value));
  assert.deepEqual(recipients.sort(), selected.sort());
  assert.equal((await inspect(sibling)).draft.text, '第二条草稿 ' + key);
  assert.equal(await $('#sources [data-attachment]').count(), 2);
  assert.equal(await $('#sources ' + idSelector('reply', first.messageId)).count(), 1);
  assert.equal(await $('#sources ' + idSelector('reference', later.messageId)).count(), 1);
  pass('C13-draft', { selected, reply: draft.replyTo, references: draft.references, mode: draft.mode, files:
    draft.attachments.map(file => ({ name: file.name, type: file.type, sha256: sha(file.data) })),
    screenshot: await shot('11-draft') });
  return draft;
}

async function realReply(draft) {
  step('C11 C13 C14 live input and stream replay');
  await $('#mode').selectOption('group');
  const marker = 'clowder-' + key;
  await $('#text').fill('@' + alias + ' 只使用获准的 text_fingerprint 工具，必须实际调用一次，传入 text 为 ' + marker +
    '。不要运行命令、联网或操作文件。按以下 Markdown 格式直接回答。第一行写二级标题“指纹 ' + key +
    '”，然后用两条无序列表分别列出完整指纹和附件首行。最后输出带 javascript 语言标签的三反引号代码块，写一个至少 18 行的纯函数示例，包含两条长注释。');
  const [preview] = await Promise.all([
    until(async () => {
      const text = await $('#route').innerText();
      return text.includes(nickname) && text.includes('单聊') && text;
    }, 'resolved single alias'),
  ]);
  assert.ok(preview);
  const request = await sentMessage();
  assert.deepEqual(request.targets, [member]);
  const running = $('#messages article.assistant[data-turn="' + request.turnId + '"]');
  await running.waitFor();
  const handle = await running.elementHandle();
  assert.equal(await handle.getAttribute('data-status'), 'running');
  assert.equal(await $('#stop').isVisible(), true);
  const before = await running.getAttribute('data-message');
  await shot('12-running');
  const previous = report.streams.length;
  const disconnectedAt = Date.now();
  await context.setOffline(true);
  await $('#connection:not(.online)').waitFor();
  await shot('13-offline');
  let reply;
  try {
    [reply] = await finished(primary, request);
    assert.equal(reply.id, before);
    assert.equal(reply.memberId, member);
    assert.equal(reply.request.effort, 'low');
  } finally {
    await context.setOffline(false);
  }
  await $('#connection.online').waitFor();
  await $('#messages article[data-message="' + reply.id + '"][data-status=completed]').waitFor();
  assert.ok(await handle.evaluate(node => node.isConnected && node.dataset.status === 'completed'));
  assert.equal(await article(reply.id).count(), 1);
  const stream = await until(() => report.streams.slice(previous).find(x =>
    x.events.some(([, type]) => type === 'response.delta')), 'SSE replay after reconnection', 15);
  const ids = stream.events.map(([id]) => id);
  assert.ok(ids.length && ids[0] > stream.after);
  assert.ok(ids.every((id, index) => index === 0 || id > ids[index - 1]));
  report.networkDrops.push({ disconnectedAt, resumedAt: Date.now(), after: stream.after,
    firstReplayed: ids[0], lastReplayed: ids.at(-1), unique: new Set(ids).size });
  const state = await inspect(primary);
  const user = state.messages.find(m => m.id === request.messageId);
  assert.equal(user.replyTo, draft.replyTo);
  assert.deepEqual(user.references, draft.references);
  assert.deepEqual(user.attachments.map(f => sha(f.data)), draft.attachments.map(f => sha(f.data)));
  const origins = article(user.id);
  for (const id of [draft.replyTo, ...draft.references]) {
    const node = origins.locator(idSelector('source', id));
    await node.locator('summary').click();
    assert.equal(await node.locator('blockquote').innerText(), state.messages.find(m => m.id === id).text);
  }
  const image = origins.locator('details[data-attachment]').first();
  await image.locator('summary').click();
  await image.locator('img').scrollIntoViewIfNeeded();
  const dimensions = await image.locator('img').evaluate(async node => {
    await node.decode();
    return [node.naturalWidth, node.naturalHeight];
  });
  assert.deepEqual(dimensions, [128, 96]);
  assert.equal(await origins.locator('details[data-attachment]').count(), 2);
  const sourceShot = await shot('14-materials');
  const signals = receipts().filter(e => e.turnId === request.turnId);
  const observed = signals.find(e => e.kind === 'agent.context' && e.memberId === member);
  assert.ok(observed && observed.clipped > 0);
  assert.deepEqual([observed.effort, observed.attachments, observed.images, observed.references], ['low', 2, 1, 1]);
  const call = signals.find(e => e.kind === 'mcp.call' && e.ok && e.name === tool.name);
  assert.ok(call && call.resultSha256 && call.pid !== report.hostPid);
  pass('C13-real', { request, dimensions, originId: user.id, reply: user.replyTo, references: user.references,
    images: observed.images, total: observed.attachments, screenshot: sourceShot });
  const info = await metrics(reply);
  const visible = article(reply.id);
  const code = visible.locator('pre[data-language] code').first();
  await code.scrollIntoViewIfNeeded();
  const lines = (await code.textContent()).trim().split('\n').length;
  assert.ok(lines >= 12, 'Long code is missing');
  assert.ok(await visible.locator('h3,h4,h5,h6').count());
  assert.ok(await visible.locator('li').count() >= 2);
  assert.ok(await visible.evaluate(node => node.scrollWidth - node.clientWidth <= 2));
  await shot('15-markdown-code');
  const events = reply.events;
  const deltaCount = events.filter(e => e.type === 'delta').length;
  assert.ok(deltaCount > 0);
  assert.ok(events.some(e => e.type === 'context' && e.truncated));
  const toolResult = events.find(e => e.type === 'tool.result' && Number.isFinite(e.elapsedMs) && e.result);
  assert.ok(toolResult, 'No tool result with public text and elapsed time');
  assert.ok(events.some(e => e.type === 'tool.start' && e.toolId === toolResult.toolId));
  const resultRow = visible.locator('.trace-row' + idSelector('seq', toolResult.seq));
  const publicResult = await resultRow.innerText();
  assert.ok(publicResult.includes(toolResult.result) && publicResult.includes(toolResult.elapsedMs + ' ms'));
  const clipped = visible.locator('.trace-row[data-type=context][data-truncated=true]').first();
  assert.match(await clipped.innerText(), /已截断/);
  assert.ok(Object.keys(reply.usage).length > 0);
  await resultRow.scrollIntoViewIfNeeded();
  await shot('16-tool');
  await visible.locator('.metrics').scrollIntoViewIfNeeded();
  const imageUsage = await shot('17-cost');
  pass('C11-primary-thread', { request: reply.request, effectiveEffort: observed.effort,
    model: reply.model, reference: 'C11-second-thread' });
  pass('C14-stream', { info, deltaCount, sameElement: true, totalEvents: events.length,
    lines, codeHash: sha(await code.textContent()), clipped: observed.clipped, digest: sha(reply.text),
    tool: { name: call.name, hash: call.resultSha256, childPid: call.pid, durationMs: toolResult.elapsedMs },
    screenshot: imageUsage });
  await reload(primary);
  assert.equal(await article(reply.id).count(), 1);
  assert.deepEqual(await metrics(reply), info);
  await article(reply.id).locator('details.trace summary').click();
  return reply;
}

async function readingPosition() {
  step('C12 position across navigation and reload');
  await $('#mode').selectOption('note');
  const body = Array.from({ length: 85 }, (_, n) => '本地笔记 ' + n + ' · ' + key).join('\n');
  const { messageId } = await sentMessage(body);
  const feed = $('#messages');
  const position = () => feed.evaluate(node => ({
    y: Math.round(node.scrollTop), limit: node.scrollHeight - node.clientHeight,
  }));
  await article(messageId).waitFor();
  const bottom = await position();
  assert.ok(bottom.limit > 1200);
  await feed.hover();
  await page.mouse.wheel(0, -660);
  await until(async () => {
    const value = await position();
    return value.y > 60 && value.y < value.limit - 350;
  }, 'intermediate scroll');
  const unreadBefore = (await inspect(primary)).unread;
  const saved = await until(async () => {
    const y = (await position()).y;
    const ledger = await inspect(primary);
    report.scroll = { y, stored: ledger.position, unreadBefore, unreadAfter: ledger.unread };
    return y > 60 && ledger.position === y && y;
  }, 'ledger read position', 12);
  assert.equal(report.scroll.unreadAfter, unreadBefore);
  await wait(550);
  const afterEvent = await position();
  assert.ok(Math.abs(afterEvent.y - saved) <= 3, 'SSE redraw changed the reading offset');
  await shot('18-before-reload');
  await jump(sibling);
  await jump(primary);
  const onReturn = await position();
  assert.ok(Math.abs(onReturn.y - saved) <= 3);
  await reload(primary);
  await page.evaluate(() => document.fonts.ready);
  await wait(450);
  const after = await position();
  assert.ok(Math.abs(after.y - saved) <= 3, 'lost saved position ' + saved + ' → ' + after.y);
  const unreadAfter = (await inspect(primary)).unread;
  assert.equal(unreadAfter, unreadBefore);
  pass('C12-position', { saved, afterEvent, onReturn, after, unreadBefore, unreadAfter,
    screenshot: await shot('19-after-reload') });
}

async function history(reply) {
  step('C10 attribution and team lifecycle');
  await $('#mode').selectOption('group');
  await list();
  await action('member.disable', named(memberRow(), '停用成员'));
  await named(memberRow(), '恢复成员').waitFor();
  await clearDialog('#members-dialog');
  await reload(primary);
  const prior = (await inspect(primary)).messages.find(row => row.id === reply.id);
  assert.ok(prior && prior.memberName === nickname && prior.memberId === member);
  assert.equal(await memberOf(primary), undefined);
  assert.equal(await $('#targets ' + idSelector('member', member)).count(), 0);
  const title = article(reply.id).locator('strong').first();
  assert.ok((await title.innerText()).includes(nickname));
  await title.scrollIntoViewIfNeeded();
  await shot('20-disabled-author');
  await $('#text').fill('@' + alias + ' 不发送');
  await page.waitForFunction(() => document.getElementById('send').disabled && document.getElementById('route').innerText.includes('找不到'));
  await $('#text').fill('');
  await list();
  await action('member.restore', named(memberRow(), '恢复成员'));
  await named(memberRow(), '停用成员').waitFor();
  assert.equal((await memberOf(primary)).id, member);
  await action('team.disable', named($('#members-dialog'), '停用团队'));
  await closed('#members-dialog');
  await $('#read-only').waitFor();
  assert.equal(await $('#compose').isVisible(), false);
  await shot('21-team-disabled');
  await list();
  await action('team.restore', named($('#members-dialog'), '恢复团队'));
  await closed('#members-dialog');
  await active(primary);
  await reload(primary);
  const after = await inspect(primary);
  assert.equal(after.teamActive, true);
  assert.equal(after.members.length, 6);
  assert.equal(after.members.find(m => m.id === member).name, nickname);
  assert.equal(after.messages.filter(m => m.id === reply.id).length, 1);
  assert.equal(after.overrides[member].effort, 'low');
  assert.equal((await inspect(sibling)).overrides[member].effort, 'medium');
  pass('C10-lifecycle', { id: member, reply: reply.id, historicalName: nickname, restored: true,
    memberCount: after.members.length, screenshot: await shot('22-restored') });
}

try {
  step('fresh workflow');
  await launch();
  await dependencies();
  await configure();
  await setupTool();
  await organize();
  await proposals();
  const draft = await inputSources();
  const reply = await realReply(draft);
  await readingPosition();
  await history(reply);
  assert.deepEqual(report.external, []);
  assert.deepEqual(report.browserErrors, []);
  report.status = 'PASS';
} catch (error) {
  report.status = 'FAIL';
  report.error = String(error.stack).slice(0, 1700);
  process.exitCode = 1;
  if (browser?.isConnected() && page) await shot('failure').catch(() => {});
} finally {
  await browser?.close();
  const path = realpathSync(sandbox);
  assert.equal(path, sandbox);
  assert.ok(path.startsWith(temp + sep + 'm32-workflow-'));
  rmSync(path, { recursive: true, force: true, maxRetries: 3 });
  report.scratchCleaned = !existsSync(path);
  report.finished = new Date().toISOString();
  persist();
  console.log(report.status, report.active, report.error?.slice(0, 400) || '');
}
