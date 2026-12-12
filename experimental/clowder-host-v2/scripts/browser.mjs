import { webPort } from '../src/port.mjs';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const phase = process.argv[2];
assert.ok(['m1', 'm1-resume', 'm2'].includes(phase), 'Use node scripts/browser.mjs m1|m1-resume|m2');
const port = webPort();
const origin = 'http://127.0.0.1:' + port;
const root = resolve(import.meta.dirname, '..');
const temp = join(root, '.tmp');
const output = resolve(process.env.SPIKE_EVIDENCE || 'reports/evidence/' + phase);
assert.ok(output.startsWith(root + sep), 'Evidence must stay in the isolated checkout');
assert.equal(resolve(process.env.TEMP), temp, 'Source env.ps1 first');
assert.equal(resolve(process.env.TMP), temp);
mkdirSync(output, { recursive: true });
const scratch = mkdtempSync(join(temp, 'web-' + phase + '-'));
const stateFile = join(temp, 'browser-owner-' + port + '.json');
const previous = phase === 'm1-resume' ? JSON.parse(readFileSync(stateFile)) : null;
const marker = previous?.marker || 'WEB-' + randomBytes(6).toString('hex').toUpperCase();
const result = { phase, origin, marker, startedAt: Date.now(), shots: [], turns: [], errors: [], pass: false };
const save = () => writeFileSync(join(output, phase + '-browser.json'), JSON.stringify(result, null, 2) + '\n');

const browser = await chromium.launch({
  executablePath: process.env.SPIKE_CHROME,
  headless: true, downloadsPath: scratch,
  args: ['--enable-automation', '--disable-gpu', '--disable-breakpad', '--disable-background-networking', '--disable-crash-reporter', '--no-first-run'],
});
let page;

async function shot(name, target = page) {
  const file = phase + '-' + name + '.png';
  await target.screenshot({ path: join(output, file) });
  result.shots.push(file);
  save();
}

async function send(content, cancel = false) {
  await page.locator('#text').fill(content);
  const response = page.waitForResponse(r => r.url() === origin + '/api/teams/' + result.teamId + '/send');
  await page.locator('#send').click();
  const sent = await response;
  assert.equal(sent.status(), 200, 'Message submission failed');
  const turn = (await sent.json()).turns.at(-1);
  const receipt = { id: turn.id, relay: turn.relay, targets: turn.targets.map(t => t.memberId), at: Date.now() };
  result.turns.push(receipt);
  console.log('Sent', receipt);
  save();
  const selector = '.assistant[data-turn="' + turn.id + '"]';
  const replies = page.locator(selector);
  await replies.first().waitFor();
  if (cancel) {
    await page.locator(selector + '[data-status="running"]').waitFor();
    await shot('active');
    // Leave time for the real CLI child to launch, then stop through the UI.
    await page.waitForTimeout(1500);
    receipt.stopRequested = Date.now();
    await page.locator('#stop').click({ timeout: 6000 });
  }
  await page.waitForFunction(() => {
    const progress = document.querySelector('#progress');
    return !['', 'queued', 'running'].includes(progress.dataset.status) && document.querySelector('#stop').hidden;
  }, undefined, { timeout: cancel ? 15000 : 410000 });
  receipt.status = await page.locator('#progress').getAttribute('data-status');
  receipt.ended = Date.now();
  receipt.replies = await replies.evaluateAll(nodes => nodes.map(node => ({
    member: node.dataset.member, status: node.dataset.status, length: node.querySelector('p')?.textContent.length || 0,
  })));
  save();
  assert.equal(receipt.status, cancel ? 'canceled' : 'completed', await page.locator('#progress').innerText());
  assert.equal(receipt.replies.length, receipt.targets.length);
  assert.deepEqual(receipt.replies.map(row => row.member).sort(), [...receipt.targets].sort());
  return replies.locator('p').allTextContents();
}

async function createTeam() {
  await page.locator('#setup').waitFor();
  const providers = await (await page.request.get(origin + '/api/providers')).json();
  const primary = providers.find(p => p.id === 'codex' || p.name === 'Codex');
  assert.ok(primary?.available, 'Codex is unavailable');
  result.providers = [primary.id];
  if (phase === 'm2') {
    const secondary = providers.find(p => p.available && p.carrier === 'acp' &&
      (!process.env.SPIKE_ACP || p.id === process.env.SPIKE_ACP));
    assert.ok(secondary, 'No matching live ACP provider');
    result.providers.push(secondary.id);
  }
  await page.locator('#name').fill('协作 ' + marker);
  for (const box of await page.locator('#providers input[type=checkbox]:enabled').all()) {
    await box.setChecked(result.providers.includes(await box.inputValue()));
  }
  await shot('setup');
  await page.locator('#create').click();
  await page.locator('#chat').waitFor();
  result.teamId = await page.locator('#teams').inputValue();
  assert.ok(result.teamId);
  assert.equal(await page.locator('#team-title').innerText(), '协作 ' + marker);
  assert.equal(await page.locator('#targets input:checked').count(), result.providers.length);
  await shot('team');
}

async function checkRelay() {
  await page.locator('#mode').selectOption('group');
  const group = 'GROUP-' + marker;
  const answers = await send('请勿使用工具或读取文件。仅回复以下校验短语，不增删字符：' + group);
  assert.equal(result.turns.at(-1).relay, false);
  assert.equal(answers.length, 2);
  assert.ok(answers.every(text => text.includes(group)), 'Both group members must echo the fresh marker');
  await shot('group');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#chat').waitFor();
  assert.equal(await page.locator('#mode').inputValue(), 'group');
  assert.equal(await page.locator('#targets input:checked').count(), 2);
  await shot('restored-group');
  await page.locator('#targets input').nth(1).uncheck();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#chat').waitFor();
  const recipients = await page.locator('#targets input:checked').evaluateAll(items => items.map(item => item.value));
  assert.deepEqual(recipients, [result.providers[0]]);
  assert.ok(await page.locator('#mode').isHidden());
  await shot('restored-single');
  await page.locator('#targets input').nth(1).check();
  assert.equal(await page.locator('#mode').inputValue(), 'group');
  await page.locator('#mode').selectOption('relay');
  const artifactMarker = 'ART-' + randomBytes(5).toString('hex').toUpperCase();
  const [first, second] = await send('这是两人接力任务，不要使用工具、读写文件或联网。' +
    '如果本条消息末尾没有附上前一位成员的实际回答，你就是第一位。请你独立想出8位随机十六进制字符，' +
    '只回复 RELAY- 加上这8个字符，不加空格，不写网页。' +
    '如果消息末尾附上了第一位的实际回答，你就是第二位。请仅输出一个完整的 html 围栏代码块，' +
    '页面标题和正文写上 ' + artifactMarker + '，正文还要原样显示第一位给出的完整接力码。');
  assert.equal(result.turns.at(-1).relay, true);
  const code = first.match(/\bRELAY-[0-9a-f]{8}\b/i)?.[0];
  assert.ok(code && second.includes(code), 'Second answer must contain the first member’s fresh code');
  result.relay = { artifactMarker, code };
  await shot('relay');
  const response = page.waitForResponse(r => r.url().includes('/artifacts/'));
  await page.locator('.assistant button').filter({ hasText: '打开作品' }).last().click();
  const artifact = await response;
  assert.equal(artifact.status(), 200);
  assert.match(artifact.headers()['content-security-policy'], /sandbox allow-scripts/);
  const frame = page.frameLocator('#frame iframe');
  await frame.locator('body').filter({ hasText: code }).waitFor();
  const visible = await frame.locator('body').innerText();
  assert.ok(visible.includes(artifactMarker) && visible.includes(code), 'Rendered work must show both markers');
  await shot('artifact');
  await page.locator('#close').click();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#works').waitFor();
  assert.equal(await page.locator('#teams').inputValue(), result.teamId);
  await page.locator('#works').selectOption({ index: 1 });
  await frame.locator('body').filter({ hasText: code }).waitFor();
  await page.locator('#close').click();
}

async function checkVoucher() {
  const replies = await send('/PaaS-clowder-ai');
  assert.equal(replies.length, 2);
  assert.equal(result.turns.at(-1).relay, true);
  await shot('signatures');
  const response = page.waitForResponse(r => r.url().includes('/panel?threadId='));
  await page.locator('#panels button').filter({ hasText: 'PaaS' }).click();
  const panel = await response;
  assert.equal(panel.status(), 200);
  const csp = panel.headers()['content-security-policy'];
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /sandbox allow-scripts/);
  assert.equal(await page.locator('#frame iframe').getAttribute('sandbox'), 'allow-scripts');
  const frame = page.frameLocator('#frame iframe');
  await frame.locator('#download:enabled').waitFor();
  assert.equal(await frame.locator('.signature').count(), 2);
  const mode = await page.locator('html').getAttribute('data-theme');
  await frame.locator('html[data-theme="' + mode + '"]').waitFor({ state: 'attached' });
  const canvas = () => frame.locator('html').evaluate(el => getComputedStyle(el).getPropertyValue('--paas-canvas'));
  const before = await canvas();
  await shot('panel');
  await page.locator('#viewer-theme').click();
  const next = mode === 'light' ? 'dark' : 'light';
  await frame.locator('html[data-theme="' + next + '"]').waitFor({ state: 'attached' });
  assert.equal(await page.locator('html').getAttribute('data-theme'), next);
  const after = await canvas();
  assert.notEqual(before, after);
  result.panel = { csp, mode, next, before, after };
  await shot('panel-theme');
  await frame.locator('#next').click();
  await frame.locator('#batch').filter({ hasText: '第 2 / 5 批' }).waitFor();
  await frame.locator('#recipient').fill(marker);
  await frame.locator('#save').click();
  await frame.locator('#status').filter({ hasText: '已保存' }).waitFor();
  const [number, fingerprint] = await frame.locator('.voucher footer code').allTextContents();
  assert.match(number, /^PW-\d{4}-[0-9A-F]{8}$/);
  assert.match(fingerprint, /^[0-9A-F]{12}$/);
  const signatures = await frame.locator('.signature p').allTextContents();
  assert.ok(signatures.every(text => text.trim().length >= 2));
  const download = page.waitForEvent('download', { timeout: 20000 });
  await frame.locator('#download').click();
  const file = await download;
  assert.equal(file.suggestedFilename(), number + '.html');
  const path = join(output, file.suggestedFilename());
  await file.saveAs(path);
  assert.equal(await file.failure(), null);
  const bytes = readFileSync(path);
  assert.ok(bytes.length > 0);
  await shot('download');
  const offline = await browser.newContext({ javaScriptEnabled: false });
  const local = await offline.newPage();
  await offline.setOffline(true);
  await local.goto(pathToFileURL(path).href);
  assert.equal(await local.locator('.recipient').innerText(), marker);
  assert.equal(await local.locator('.signature').count(), 2);
  assert.deepEqual(await local.locator('.signature p').allTextContents(), signatures);
  assert.deepEqual(await local.locator('footer code').allTextContents(), [number, fingerprint]);
  assert.match(await local.locator('footer').innerText(), /2\/2 位成员联签/);
  result.download = { number, fingerprint, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    filename: file.suggestedFilename(), offline: true, signatures: signatures.length,
    edition: await local.locator('.voucher').getAttribute('data-edition') || 'standard' };
  await shot('offline', local);
  await offline.close();
}

try {
  const cdp = await browser.newBrowserCDPSession();
  result.chromePid = (await cdp.send('SystemInfo.getProcessInfo')).processInfo.find(row => row.type === 'browser').id;
  const args = (await cdp.send('Browser.getBrowserCommandLine')).arguments;
  result.profile = args.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
  console.log('Chrome PID', result.chromePid, 'profile', result.profile);
  save();
  assert.ok(resolve(result.profile).startsWith(temp + sep));
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1360, height: 900 } });

  page = await context.newPage();
  if (previous) await context.addCookies(previous.state.cookies);
  page.setDefaultTimeout(20000);
  page.on('pageerror', error => result.errors.push(error.message));
  page.setDefaultNavigationTimeout(60000);
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.locator('#connection.online').waitFor();
  result.hostPid = (await (await page.request.get(origin + '/api/health')).json()).pid;
  assert.ok(result.hostPid);
  if (previous) {
    result.teamId = previous.teamId;
    result.providers = previous.providers;
    result.previousHostPid = previous.hostPid;
    assert.notEqual(result.hostPid, previous.hostPid, 'Restart the server before this check');
    await page.locator('#chat').waitFor();
    assert.equal(await page.locator('#teams').inputValue(), previous.teamId);
    await page.locator('.assistant p').filter({ hasText: marker }).first().waitFor();
    await shot('history');
    const [reply] = await send('请仅原样复述本会话中第一条消息约定的校验短语，不要使用任何工具或查阅文件。');
    assert.ok(reply.includes(marker), 'Original native session did not recall the marker');
    await shot('recalled');
  } else {
    await createTeam();
    if (phase === 'm1') {
      const [reply] = await send('请记住本会话的校验短语。不要使用工具或读取文件。仅原样回复：' + marker);
      assert.ok(reply.includes(marker));
      await shot('single');
      await send('仅在对话里写一篇三千字的春季游记，请勿调用工具或读写文件。', true);
      await shot('stopped');
      writeFileSync(stateFile, JSON.stringify({ marker, hostPid: result.hostPid, teamId: result.teamId,
        providers: result.providers, state: await context.storageState() }));
    } else {
      writeFileSync(join(temp, 'm2-state-' + port + '.json'), JSON.stringify({teamId:result.teamId,cookies:await context.cookies()}));
      await checkRelay();
      await checkVoucher();
    }
  }
  assert.deepEqual(result.errors, []);
  result.pass = true;
} catch (error) {
  result.failure = error.message; save(); console.error(result.failure);
  if (page && !page.isClosed()) await shot('failure').catch(() => {});
  throw error;
} finally {
  await browser.close();
  result.finishedAt = Date.now();
  result.disconnected = !browser.isConnected();
  save();
  console.log(phase, 'browser finished', { pass: result.pass, output, disconnected: result.disconnected });
}
