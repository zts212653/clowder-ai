import { webPort as configuredPort } from '../src/port.mjs';
// Development check, not independent QA. Run against a fresh -Flavor none
// instance. The management API installs the fixture, all chat writes use the UI.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { c } from 'tar';
import { browserEnvironment } from './m32-browser-env.mjs';
import { pluginId, seats, version } from './m33-queue-plugin.mjs';

process.env.SPIKE_EVIDENCE ||= 'm33';
const { base, data, instance, directory, receipts, save, sha } = await import('./m32-harness.mjs');
assert.match(instance, /^m33-[\w-]+$/);
const output = directory('queue/' + instance);
const root = resolve(import.meta.dirname,'..');
const admin = 'http://127.0.0.1:'+(configuredPort()+1);
const nonce = randomUUID().slice(0, 8);
const report = {
  instance, started: new Date().toISOString(), status: 'RUNNING', purpose: 'development fixture', cases: {},
  screens: [], posts: [], browserErrors: [], external: [], projections: [],
};
const persist = () => save(join(output, 'result.json'), report);
let browser, page, sandbox, cookie, threadId;
const $ = selector => page.locator(selector);
const article = id => $('#messages article[data-message="' + id + '"]');
const queued = id => $('#live-actions [data-queue-id="' + id + '"]');
const response = (turn, status) => $('#messages article.assistant[data-turn="' + turn + '"][data-status="' + status + '"]');
function step(name) {
  console.log(instance, name);
  report.active = name;
  persist();
}
async function shot(name) {
  const file = name + '.png';
  await page.screenshot({ path: join(output, file), animations: 'disabled' });
  report.screens.push(file);
  persist();
  return file;
}
async function json(url, options) {
  const res = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(20000) });
  const value = await res.json();
  assert.equal(res.status, 200, url + ' HTTP ' + res.status + ' ' + (value.error || ''));
  return value;
}
const read = name => json(base + '/api/' + name, { headers: { Cookie: cookie } });

async function verifyEmptyHost() {
  assert.equal(process.cwd(), root);
  assert.equal(base, 'http://127.0.0.1:'+configuredPort());
  assert.equal(realpathSync(data), data);
  for (const origin of [base, admin]) {
    const port = Number(new URL(origin).port);
    const expected = receipts().findLast(item => item.kind === 'listening' && item.port === port);
    const health = await json(origin + '/api/health');
    assert.equal(health.pid, expected.pid, 'wrong instance on ' + port);
    assert.equal(health.plugins, 0, 'requires a fresh -Flavor none instance');
    assert.equal(health.integrity, 'ok');
    assert.equal(health.journalMode, 'wal');
    report.hostPid ??= health.pid;
    assert.equal(health.pid, report.hostPid);
  }
  assert.equal(receipts().filter(r => r.kind === 'agent.context').length, 0);
}

async function launch() {
  const temp = join(root, '.tmp');
  assert.equal(realpathSync(temp), temp);
  sandbox = mkdtempSync(join(temp, 'm33-queue-'));
  Object.assign(process.env, { TEMP: sandbox, TMP: sandbox, TMPDIR: sandbox, PLAYWRIGHT_BROWSERS_PATH: join(temp, 'playwright') });
  const executablePath = process.env.SPIKE_CHROME || process.env.CHROME_PATH ||
    join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe');
  assert.ok(existsSync(executablePath));
  const { chromium } = await import('playwright-core');
  browser = await chromium.launch({
    executablePath, headless: true, env: browserEnvironment(sandbox), downloadsPath: sandbox,
    args: ['--enable-automation', '--disable-background-networking', '--disable-component-update', '--disable-breakpad',
      '--disable-crash-reporter', '--disable-sync', '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disk-cache-dir=' + join(sandbox, 'cache')],
  });
  const cdp = await browser.newBrowserCDPSession();
  const args = (await cdp.send('Browser.getBrowserCommandLine')).arguments;
  const profile = args.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
  assert.ok(realpathSync(profile).startsWith(sandbox + sep));
  report.profileIsolated = true;
  report.browserPid = (await cdp.send('SystemInfo.getProcessInfo')).processInfo.find(p => p.type === 'browser').id;
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: 'zh-CN', serviceWorkers: 'block' });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === base || ['blob:', 'data:'].includes(url.protocol)) return route.continue();
    report.external.push(url.protocol);
    return route.abort('internetdisconnected');
  });
  page = await context.newPage();
  page.setDefaultTimeout(17000);
  page.on('pageerror', error => report.browserErrors.push(error.message.slice(0, 200)));
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await $('#setup').waitFor();
  await $('#connection.online').waitFor({ state: 'attached' });
  const session = (await context.cookies(base)).find(item => item.httpOnly && item.name === 'v2_'+configuredPort());
  assert.ok(session);
  cookie = session.name + '=' + session.value;
  assert.equal((await read('projection')).projects.length, 0);
  assert.equal((await read('providers')).length, 0);
  assert.equal(await $('#providers .client').count(), 0);
  await shot('00-empty-host');
}

async function install() {
  const token = readFileSync(join(data, 'admin.key'), 'utf8').trim();
  assert.ok(/^[a-f0-9]{64}$/.test(token));
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  const url = admin + '/api/plugins';
  assert.deepEqual((await json(url, { headers })).plugins, []);
  const dir = join(sandbox, 'package');
  mkdirSync(dir);
  const write = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value));
  const contractVersion = '0.4.0-candidate.3';
  write('package.json', { name: pluginId, version });
  write('plugin.yaml', { pluginId, name: 'J4 测试成员', version, contractVersion,
    runtime: { transport: 'builtin', entrypoint: 'index.mjs' } });
  write('agent-adapter-v2.json', {
    protocolVersion: 2, adapters: seats.map(({ id }) => ({ id, carriers: ['cli'], launchPlan: [
      { action: 'startTurn', carrier: 'cli', executable: { nativeInput: { command: id } } },
    ] })),
  });
  copyFileSync(new URL('./m33-queue-plugin.mjs', import.meta.url), join(dir, 'index.mjs'));
  const packages = join(root, 'packages-local');
  mkdirSync(packages, { recursive: true });
  assert.equal(realpathSync(packages), packages);
  const file = 'm33-fixture-' + instance + '-' + nonce + '.tgz';
  const path = join(packages, file);
  assert.ok(!existsSync(path));
  c({ cwd: sandbox, gzip: true, file: path, sync: true, portable: true, noMtime: true }, ['package']);
  const bytes = readFileSync(path);
  const expected = { id: pluginId, version, contractVersion, bytes: bytes.length, sha256: sha(bytes) };
  report.fixture = { file, ...expected };
  try {
    const item = await json(url, { method: 'POST', headers, body: JSON.stringify({ action: 'install', file, expected }) });
    assert.equal(item.state, 'running', item.reason);
    assert.equal(item.sha256, expected.sha256);
    const installed = await json(url, { headers });
    assert.deepEqual(installed.plugins.map(p => p.id), [pluginId]);
    assert.deepEqual(installed.providers.map(p => p.id).sort(), seats.map(m => m.id).sort());
    assert.ok(installed.providers.every(p => p.available && p.sha256 === expected.sha256));
  } finally {
    assert.equal(realpathSync(path), path);
    assert.equal(sha(readFileSync(path)), expected.sha256);
    unlinkSync(path);
  }
}

async function click(selector, type) {
  const started = Date.now();
  const [res] = await Promise.all([
    page.waitForResponse(r => r.url() === base + '/api/commands' && r.request().method() === 'POST' &&
      r.request().postDataJSON().type === type),
    $(selector).click(),
  ]);
  const input = res.request().postDataJSON();
  const result = await res.json();
  report.posts.push({ type, started, requestId: input.requestId, status: res.status(),
    threadId: result.threadId, turnId: result.turnId, messageId: result.messageId, targets: result.targets });
  assert.equal(res.status(), 200, type + ' ' + (result.error || ''));
  if (threadId) assert.equal(input.threadId, threadId);
  return { started, input, result };
}

async function project() {
  for (const { id, name } of seats) {
    const row = $('#providers [data-provider="' + id + '"]');
    await row.locator('input[type=checkbox]:enabled:checked').waitFor();
    await row.locator('input[name=name]').fill(name);
  }
  await $('#name').fill('投递与退避验收 ' + nonce);
  const { result } = await click('#create', 'project.create');
  report.threadId = threadId = result.threadId;
  await $('#text').waitFor();
  const model = await read('projection?threadId=' + threadId);
  assert.deepEqual(model.thread.members.map(m => m.id).sort(), seats.map(m => m.id).sort());
  await shot('01-test-seats');
}

async function send(memberId, text) {
  await page.waitForFunction(() => !document.getElementById('text').value);
  for (const { id } of seats) await $('#targets [data-member="' + id + '"] input').setChecked(id === memberId);
  await $('#text').fill(text);
  const { started, input, result } = await click('#send', 'message.send');
  assert.equal(input.text, text);
  assert.deepEqual(result.targets, [memberId]);
  assert.ok(result.messageId && result.turnId);
  return { ...result, started, memberId };
}

async function inspect(name, turn, state) {
  const { cursor, thread } = await read('projection?threadId=' + threadId);
  const matches = thread.progress.filter(p => p.turnId === turn.turnId && p.memberId === turn.memberId);
  assert.equal(matches.length, 1);
  const lane = matches[0];
  const waiting = thread.queue.items.map(row => row.id);
  const running = thread.progress.filter(row => row.status === 'running').map(row => row.id);
  const openAttempts = thread.progress.flatMap(row => row.attempts.filter(a => a.ended == null));
  const snapshot = { name, at: Date.now(), cursor, threadId, turnId: turn.turnId, messageId: turn.messageId,
    responseId: lane.id, memberId: lane.memberId, sourceId: lane.sourceId, status: lane.status, reason: lane.reason,
    attempts: lane.attempts, retryAt: lane.retryAt, canStop: thread.canStop, queueRevision: thread.queue.revision,
    waiting, running, openAttempts, userMessages: thread.messages.filter(item => item.role === 'user').map(m => m.id) };
  report.projections.push(snapshot);
  persist();
  assert.equal(lane.status, state);
  assert.equal(lane.sourceId, turn.messageId);
  assert.equal(thread.turns.find(row => row.id === turn.turnId)?.status, state);
  assert.equal(thread.messages.filter(row => row.id === turn.messageId && row.status === 'delivered').length, 1);
  assert.equal(thread.messages.filter(row => row.id === lane.id && row.status === state).length, 1);
  assert.equal(await article(turn.messageId).count(), 1);
  assert.equal(await article(lane.id).count(), 1);
  assert.equal(await queued(turn.messageId).count(), 0);
  assert.ok(!waiting.includes(turn.messageId));
  return snapshot;
}

async function held(turn, name) {
  await response(turn.turnId, 'backoff').waitFor();
  const state = await inspect(name, turn, 'backoff');
  assert.equal(state.canStop, true);
  assert.deepEqual(state.running, []);
  assert.deepEqual(state.openAttempts, []);
  assert.deepEqual(state.attempts.map(a => a.status), ['not_sent']);
  assert.match(state.reason, /J4 暂时不可用/);
  const row = $('#live-actions [data-progress-id="' + state.responseId + '"][data-status=backoff]');
  await row.waitFor();
  assert.match(await row.innerText(), /等待重试/);
  assert.match(await row.innerText(), /J4 暂时不可用/);
  assert.ok(state.retryAt > Date.now());
  return state;
}

async function reload() {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await $('#connection.online').waitFor();
  await $('#text').waitFor();
  assert.equal(await $('#projects [aria-current]').getAttribute('data-thread'), threadId);
}

async function permanent() {
  step('J4-01 permanent failure');
  const turn = await send('queue-denied', '永久失败 ' + nonce);
  await response(turn.turnId, 'failed').waitFor({ timeout: 5000 });
  const visibleMs = Date.now() - turn.started;
  const failed = await inspect('permanent', turn, 'failed');
  assert.ok(visibleMs < 5000, 'permanent failure visible after ' + visibleMs + ' ms');
  assert.deepEqual(failed.attempts.map(a => a.status), ['failed']);
  assert.ok(failed.attempts[0].ended - failed.attempts[0].started < 5000);
  assert.deepEqual(failed.waiting, []);
  assert.equal(failed.canStop, false);
  assert.match(await article(failed.responseId).locator('.issue').innerText(), /J4 永久拒绝/);
  report.cases['J4-01'] = { permanent: { turn, visibleMs, responseId: failed.responseId, screenshot: await shot('02-permanent') } };
  return turn;
}

async function recoveryAndDuplicate() {
  step('J4-01 recoverable failure and J4-02 same text, different IDs');
  const same = '同文不同消息 ' + nonce;
  const first = await send('queue-recover', same);
  const waiting = await held(first, 'recoverable');
  assert.deepEqual(waiting.waiting, []);
  const sibling = await send('queue-recover', same);
  assert.notEqual(first.messageId, sibling.messageId);
  assert.notEqual(first.turnId, sibling.turnId);
  const compare = async name => {
    const pending = queued(sibling.messageId);
    await pending.waitFor();
    const backoff = await held(first, name);
    assert.deepEqual(backoff.waiting, [sibling.messageId]);
    assert.equal(backoff.responseId, waiting.responseId);
    assert.equal(backoff.retryAt, waiting.retryAt);
    assert.equal(await article(sibling.messageId).count(), 0);
    assert.equal(await pending.count(), 1);
    assert.equal(await pending.locator('.job-description span').innerText(), same);
    assert.equal(await article(first.messageId).locator('p').first().innerText(), same);
    assert.equal(await $('#messages article.user').getByText(same, { exact: true }).count(), 1);
    for (const type of ['queue.edit', 'queue.withdraw', 'queue.steer']) {
      assert.ok(await pending.locator('[data-action="' + type + '"]').isVisible());
    }
    return { visibleHistoryId: first.messageId, visibleQueueId: sibling.messageId, screenshot: await shot(name) };
  };
  const before = await compare('03-same-text');
  await reload();
  const after = await compare('04-same-text-reloaded');
  await response(first.turnId, 'completed').waitFor();
  await response(sibling.turnId, 'completed').waitFor();
  const accepted = await inspect('recovered', first, 'completed');
  const other = await inspect('sibling', sibling, 'completed');
  assert.deepEqual(accepted.attempts.map(row => row.status), ['not_sent', 'completed']);
  assert.deepEqual(other.attempts.map(row => row.status), ['completed']);
  assert.equal(accepted.responseId, waiting.responseId);
  assert.notEqual(accepted.responseId, other.responseId);
  assert.ok(accepted.attempts[1].started >= waiting.retryAt);
  assert.ok(other.attempts[0].started >= accepted.attempts[1].ended);
  assert.equal(await $('#messages article.user').getByText(same, { exact: true }).count(), 2);
  for (const item of [accepted, other]) {
    assert.equal(await article(item.responseId).locator('p').first().innerText(), 'J4 已接收 · ' + item.responseId);
    assert.deepEqual(item.waiting, []);
  }
  report.cases['J4-01'].recoverable = { turn: first, responseId: accepted.responseId, retryAt: waiting.retryAt,
    secondStarted: accepted.attempts[1].started, screenshot: await shot('05-recovered') };
  report.cases['J4-02'] = { status: 'PASS', before, after, deliveredIds: [first.messageId, sibling.messageId] };
  return [first, sibling];
}

async function stopDuringBackoff() {
  step('J4-03 stop without a live invocation');
  const turn = await send('queue-cancel', '退避期间停止 ' + nonce);
  const before = await held(turn, 'before-stop');
  assert.deepEqual(before.waiting, []);
  const stop = $('#compose #stop');
  await stop.waitFor();
  assert.equal(await stop.isEnabled(), true);
  const ready = await shot('06-backoff-stop-available');
  const { input, started } = await click('#compose #stop', 'turn.stop');
  assert.ok(started < before.retryAt, 'stop clicked after retry was due');
  assert.equal(input.turnId, undefined);
  assert.equal(input.memberId, undefined);
  await response(turn.turnId, 'canceled').waitFor();
  assert.equal(await stop.isVisible(), false);
  const canceled = async name => {
    const after = await inspect(name, turn, 'canceled');
    assert.equal(after.responseId, before.responseId);
    assert.deepEqual(after.waiting, []);
    assert.deepEqual(after.running, []);
    assert.deepEqual(after.openAttempts, []);
    assert.deepEqual(after.attempts, before.attempts);
    assert.equal(after.canStop, false);
    assert.ok(!after.retryAt);
    assert.ok(after.queueRevision > before.queueRevision);
    assert.equal(await $('#live-actions [data-progress-id="' + before.responseId + '"]').count(), 0);
    return after;
  };
  const stopped = await canceled('canceled');
  const stoppedShot = await shot('07-canceled');
  await reload();
  await response(turn.turnId, 'canceled').waitFor();
  await canceled('reloaded');
  await wait(Math.max(0, before.retryAt + 1500 - Date.now()));
  const late = await canceled('after-original-deadline');
  assert.ok(late.at > before.retryAt);
  assert.equal(await response(turn.turnId, 'canceled').count(), 1);
  report.cases['J4-03'] = {
    turn, retryAt: before.retryAt, stopAt: started, canceledAt: stopped.at, observedThrough: late.at,
    responseId: before.responseId, activeBeforeStop: before.running, openAttemptsBeforeStop: before.openAttempts,
    screens: [ready, stoppedShot, await shot('08-still-canceled')],
  };
  return turn;
}

async function audit(denied, first, sibling, canceled) {
  step('cross-check attempts, worker calls and reload');
  await reload();
  await response(canceled.turnId, 'canceled').waitFor();
  const events = receipts();
  const worker = events.filter(e => e.kind === 'plugin-log' && e.pluginId === pluginId);
  assert.ok(worker.every(e => e.sha256 === report.fixture.sha256));
  report.worker = worker.map(({ at, message }) => ({ at, message }));
  const expectedStarts = [];
  for (const [turn, status, tries] of [[denied, 'failed', 1], [first, 'completed', 2], [sibling, 'completed', 1], [canceled, 'canceled', 1]]) {
    const final = await inspect('final-' + turn.memberId, turn, status);
    const trace = events.filter(e => e.turnId === turn.turnId);
    const prepared = trace.filter(e => e.kind === 'agent.context');
    assert.equal(prepared.length, tries, 'unexpected host invocation count for ' + turn.turnId);
    assert.equal(final.attempts.length, tries);
    assert.ok(prepared.every(e => e.provider === turn.memberId && e.deliveryId === final.responseId));
    assert.equal(trace.filter(e => e.kind === 'session.bound').length, status === 'completed' ? 1 : 0);
    if (status === 'completed') expectedStarts.push(turn.memberId + ':start:' + final.responseId);
  }
  const log = worker.map(e => e.message);
  assert.deepEqual(log.filter(line => line.includes(':start:')), expectedStarts);
  assert.deepEqual(log.filter(line => line.includes(':open:')), [
    'queue-denied:open:1', 'queue-recover:open:1', 'queue-recover:open:2', 'queue-recover:open:3', 'queue-cancel:open:1',
  ]);
  assert.equal((await read('health')).pid, report.hostPid);
  assert.deepEqual(report.browserErrors, []);
  assert.deepEqual(report.external, []);
  report.cases['J4-01'].status = report.cases['J4-03'].status = 'PASS';
}

try {
  step('verify isolated owner of both ports');
  await verifyEmptyHost();
  await launch();
  step('install independent fixture and create project in browser');
  await install();
  await project();
  const denied = await permanent();
  const [first, sibling] = await recoveryAndDuplicate();
  const canceled = await stopDuringBackoff();
  await audit(denied, first, sibling, canceled);
  report.status = 'PASS';
} catch (error) {
  report.status = 'FAIL';
  report.error = String(error.stack).slice(0, 1700);
  process.exitCode = 1;
  if (browser?.isConnected() && page) await shot('failure').catch(() => {});
} finally {
  try {
    await browser?.close();
    if (sandbox) {
      assert.equal(realpathSync(sandbox), sandbox);
      assert.ok(sandbox.startsWith(join(root, '.tmp', 'm33-queue-')));
      rmSync(sandbox, { recursive: true, force: true, maxRetries: 3 });
      report.scratchCleaned = !existsSync(sandbox);
    }
  } catch (error) {
    report.status = 'FAIL';
    report.cleanupError = error.message;
    process.exitCode = 1;
  }
  report.finished = new Date().toISOString();
  persist();
  console.log(report.status, report.active, report.error?.slice(0, 400) || report.cleanupError || '');
}
