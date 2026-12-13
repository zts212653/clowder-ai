import { webPort as configuredPort } from '../src/port.mjs';
// Development evidence. The caller owns a freshly started carriers instance.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserEnvironment } from './m32-browser-env.mjs';

assert.match(process.argv[2], /^m33-[\w-]+$/);
assert.equal(resolve('.'), resolve(fileURLToPath(new URL('../', import.meta.url))));
assert.equal(realpathSync('.'), resolve(import.meta.dirname,'..'));
process.env.SPIKE_EVIDENCE ||= 'm33';
assert.match(process.env.SPIKE_EVIDENCE, /^m33(?:\/[\w-]+)*$/);
const { base, directory, instance, receipts, save, sha, until } = await import('./m32-harness.mjs');
const output = directory('history/' + instance);
assert.equal(realpathSync(output), output);
const result = join(output, 'result.json');
const report = {
  instance, started: new Date().toISOString(), status: 'RUNNING', phase: 'boot',
  scope: 'Development browser exercise on an isolated carriers instance',
  screens: [], requests: [], negative: [], native: [], errors: [], external: [],
};
const persist = () => save(result, report);
const phase = name => { report.phase = name; persist(); console.log(instance, name); };
const diagnostic = error => String(error.message).split('\n')[0]
  .replace(/Bearer\s+\S+|(cookie|api[_-]?key|token|sessionId)\s*[:=]\s*\S+/gi, '[redacted]').slice(0, 260);

async function actor(browser, label) {
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 1000 },
    colorScheme: 'light', serviceWorkers: 'block', acceptDownloads: true });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === base || url.protocol === 'data:' || url.protocol === 'blob:') return route.continue();
    report.external.push(url.protocol);
    return route.abort('internetdisconnected');
  });
  await context.routeWebSocket('**/*', socket => { report.external.push('websocket'); return socket.close(); });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.setDefaultNavigationTimeout(60000);
  page.on('pageerror', error => report.errors.push({ label, error: diagnostic(error) }));
  page.on('request', request => {
    if (request.method() !== 'POST') return;
    const path = new URL(request.url()).pathname;
    if (path === '/api/commands' || path === '/api/archive') {
      report.requests.push({ label, path, type: request.postDataJSON().type, at: Date.now() });
    }
  });
  const $ = selector => page.locator(selector);
  const shot = async name => {
    const file = label + '-' + name + '.png';
    await page.screenshot({ path: join(output, file), animations: 'disabled', timeout: 15000 });
    report.screens.push(file);
    persist();
  };
  const open = async reload => {
    if (reload) await page.reload({ waitUntil: 'domcontentloaded' });
    else await page.goto(base, { waitUntil: 'domcontentloaded' });
    await $('#app:not([hidden])').waitFor({ timeout: 55000 });
    await $('#connection.online').waitFor({state:'attached'});
    await page.evaluate(() => document.fonts.ready);
  };
  async function api(path, data, expected = 200) {
    const response = await context.request.fetch(base + '/api/' + path, {
      method: data ? 'POST' : 'GET', ...(data && { data }), timeout: 15000, maxRedirects: 0,
    });
    const status = response.status();
    const body = await response.json();
    await response.dispose();
    const operation = data?.type || path.split('?')[0];
    if (expected !== 200) report.negative.push({ actor: label, operation, expected, status });
    assert.equal(status, expected, label + ' ' + operation + ' returned ' + status);
    return body;
  }
  const command = (type, threadId, fields = {}, expected) =>
    api('commands', { requestId: randomUUID(), type, threadId, ...fields }, expected);
  const archive = (type, threadId, fields = {}, expected) => api('archive', { type, threadId, ...fields }, expected);
  const view = (threadId, expected) => api('projection' + (threadId ? '?threadId=' + threadId : ''), null, expected);
  async function post(control, type, path = 'commands') {
    const [response] = await Promise.all([
      page.waitForResponse(response => {
        const request = response.request();
        return request.method() === 'POST' && response.url() === base + '/api/' + path && request.postDataJSON().type === type;
      }),
      control.click(),
    ]);
    assert.ok(response.ok(), type + ' returned ' + response.status());
    return { body: response.request().postDataJSON(), result: await response.json() };
  }
  async function close(id) {
    const sheet = $('#' + id);
    await sheet.locator('.bar button').click();
    await sheet.waitFor({ state: 'detached' });
  }
  const record = id => $('#history-dialog [data-record="' + id + '"]');
  const message = id => $('#messages [data-message="' + id + '"]');
  const action = (selector, type) => $(selector + ' [data-action="' + type + '"]');
  async function download(format, packet) {
    const [file, exported] = await Promise.all([
      page.waitForEvent('download'),
      post($('#export-dialog [data-format="' + format + '"]'), 'export', 'archive'),
    ]);
    assert.deepEqual(exported.result, packet);
    assert.equal(await file.failure(), null);
    const name = 'selection.' + format;
    const path = join(output, name);
    await file.saveAs(path);
    const bytes = readFileSync(path);
    const entry = { name, size: bytes.length, sha256: sha(bytes) };
    if (format === 'png') {
      assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
      assert.ok(width === 1080 && height > width && bytes.length > 10000, 'Expected a nonempty tall PNG');
      // Decode the actual downloaded bytes without making an extra request.
      const pixels = await page.evaluate(async encoded => {
        const png = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
        const { width, height } = bitmap;
        const ctx = new OffscreenCanvas(width, height).getContext('2d');
        ctx.drawImage(bitmap, 0, 0);
        const data = new Uint32Array(ctx.getImageData(0, 0, width, height).data.buffer);
        const ink = [0, 0, 0];
        for (let i = 0; i < data.length; i++) if (data[i] !== data[0]) ink[Math.floor(i * 3 / data.length)]++;
        return { width, height, ink };
      }, bytes.toString('base64'));
      assert.equal(width, pixels.width);
      assert.equal(height, pixels.height);
      assert.ok(pixels.ink.every(n => n > 100));
      Object.assign(entry, pixels);
    } else if (format === 'json') assert.deepEqual(JSON.parse(bytes.toString('utf8')), packet);
    else assert.equal(bytes.toString('utf8'), packet.text);
    return entry;
  }
  return { page, $, shot, open, close, post, view, api, command, archive, record, message, action, download };
}

export async function exercise(run) {
  const temp = realpathSync('.tmp');
  assert.equal(temp, resolve('.tmp'));
  for (const key of ['TEMP','TMP']) assert.equal(realpathSync(process.env[key]), temp);
  const sandbox = mkdtempSync(join(temp, 'm33-history-'));
  Object.assign(process.env, { TEMP: sandbox, TMP: sandbox, TMPDIR: sandbox, PLAYWRIGHT_BROWSERS_PATH: join(temp, 'playwright') });
  let browser, owner;
  try {
    persist();
    const { chromium } = await import('playwright-core');
    const executablePath = process.env.SPIKE_CHROME || process.env.CHROME_PATH ||
      join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe');
    browser = await chromium.launch({ executablePath, headless: true, env: browserEnvironment(sandbox), downloadsPath: sandbox,
      args: ['--enable-automation','--disable-background-networking','--disable-component-update','--disable-breakpad',
        '--disable-crash-reporter','--disable-sync','--no-first-run','--no-default-browser-check','--no-proxy-server',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--disk-cache-dir=' + join(sandbox, 'cache')] });
    const cdp = await browser.newBrowserCDPSession();
    report.browserPid = (await cdp.send('SystemInfo.getProcessInfo')).processInfo.find(row => row.type === 'browser').id;
    const argv = (await cdp.send('Browser.getBrowserCommandLine')).arguments;
    const profile = realpathSync(argv.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length));
    assert.ok(profile.startsWith(sandbox + sep));
    report.profile = basename(profile);
    owner = await actor(browser, 'owner');
    const health = await owner.api('health');
    const expected = receipts().findLast(event => event.kind === 'listening' && event.port === configuredPort());
    assert.equal(health.pid, expected?.pid, 'Wrong host PID for requested instance');
    assert.equal(health.journalMode, 'wal');
    assert.equal(health.integrity, 'ok');
    report.hostPid = health.pid;
    await owner.open();
    const viewer = await actor(browser, 'viewer');
    await run({ owner, viewer, report, phase, until, receipts, sha });
    const end = await owner.api('health');
    assert.equal(end.pid, report.hostPid);
    assert.equal(end.integrity, 'ok');
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.external, []);
    report.status = 'PASS';
  } catch (error) {
    report.status = 'FAIL';
    report.failure = { at: report.phase, detail: diagnostic(error), line: error.stack?.match(/m33-history-[a-z]+\.mjs:\d+:\d+/)?.[0] };
    if (owner && !owner.page.isClosed()) await owner.shot('failure').catch(() => {});
    console.error(report.failure);
    process.exitCode = 1;
  } finally {
    try {
      await browser?.close();
      if (report.browserPid) {
        // Signal zero probes this browser's PID only, without terminating any process.
        await until(() => {
          try { process.kill(report.browserPid, 0); return false; }
          catch (error) { if (error.code === 'ESRCH') return true; throw error; }
        }, 'browser PID exit', 10);
        report.browserExited = true;
      }
      assert.ok(realpathSync(sandbox) === sandbox && dirname(sandbox) === temp && basename(sandbox).startsWith('m33-history-'));
      rmSync(sandbox, { recursive: true, force: true, maxRetries: 4, retryDelay: 500 });
      report.profileRemoved = !existsSync(sandbox);
      assert.ok(report.profileRemoved);
    } catch (error) {
      report.status = 'FAIL';
      report.cleanupError = diagnostic(error);
      process.exitCode = 1;
    }
    report.ended = new Date().toISOString();
    persist();
    console.log(instance, report.status, result);
  }
}
