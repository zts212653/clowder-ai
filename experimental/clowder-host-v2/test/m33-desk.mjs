// Development evidence. Run against one clean carriers Host; only the operator starts or stops it.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { browserEnvironment } from './m32-browser-env.mjs';

process.env.SPIKE_EVIDENCE ??= 'm33';
const { base, directory, instance, receipts, save, sha, until, verifyHost } = await import('./m32-harness.mjs');
assert.match(instance, /^m33-[\w-]+$/);
assert.equal(realpathSync('.'), resolve(import.meta.dirname,'..'));
const temp = realpathSync('.tmp');
assert.equal(temp, resolve('.tmp'));
const sandbox = mkdtempSync(join(temp,'m33-desk-'));
Object.assign(process.env, { TEMP:sandbox, TMP:sandbox, TMPDIR:sandbox, PLAYWRIGHT_BROWSERS_PATH:join(temp,'playwright') });
const dir = directory('desk/' + instance);
const output = join(dir,'result.json');
const nonce = randomBytes(6).toString('hex');
const report = { instance, nonce, status:'RUNNING', startedUTC:new Date().toISOString(), screens:[],
  checks:{}, clicks:[], pageErrors:[], external:[], viewport:{ width:1550, height:1220 } };
const persist = () => save(output,report);
const phase = name => { report.phase = name; persist(); console.log('desk',name); };
const passed = facts => { report.checks[report.phase] = { ...facts, status:'PASS' }; persist(); };
let browser, owner, page, userId, threadId, gate;
const $ = selector => page.locator(selector);
const taskRow = (id,state) => $('#task-board [data-task="' + id + '"]' + (state ? '[data-status="' + state + '"]' : ''));
const cardRow = (id,state,tab = page) => tab.locator('#task-board [data-approval="' + id + '"]' + (state ? '[data-status="' + state + '"]' : ''));
const itemRow = id => $('#inbox-dialog [data-inbox-item="' + id + '"]');
const progressRow = id => $('#task-board [data-record-id="' + id + '"]');
const action = type => '[data-action="' + type + '"]';
const threadButton = id => '#projects [data-thread="' + id + '"]';
const clientNames = { verify:'青岚', prepare:'暮雨', wait:'南星' };
const clients = { verify:'codex', prepare:'claude-code', wait:'kimi' };

async function capture(name, tab = page) {
  const file = name + '.png';
  await tab.screenshot({ path:join(dir,file), animations:'disabled', timeout:12000 });
  report.screens.push(file);
  return file;
}

async function api(path, data, expected = 200, context = owner, bearer) {
  const result = await context.request.fetch(base + '/api/' + path, { method:data ? 'POST' : 'GET', data,
    headers:bearer ? { Authorization:'Bearer ' + bearer } : undefined, maxRedirects:0, timeout:60000 });
  const response = await result.json();
  await result.dispose();
  assert.equal(result.status(),expected,path.split('?')[0] + ' returned ' + result.status());
  return response;
}
const command = (type,data,expected,context,bearer) =>
  api('commands',{ requestId:randomUUID(), type, threadId, ...data },expected,context,bearer);
const projection = () => api('projection?threadId=' + threadId);
const snapshot = async () => (await projection()).thread;
const currentTask = async id => (await snapshot()).council.tasks.find(t => t.id === id);
const mail = async predicate => (await projection()).inbox.items.find(predicate);
const turnLog = turnId => receipts().filter(event => event.turnId === turnId);

async function newContext() {
  const context = await browser.newContext({ viewport:report.viewport, locale:'zh-CN', colorScheme:'light', serviceWorkers:'block' });
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== base && !['blob:','data:'].includes(url.protocol)) {
      report.external.push(url.protocol);
      return route.abort('internetdisconnected');
    }
    // Delay only until both real clicks arrive. No response or request is replaced.
    if (gate && url.pathname === '/api/commands' && request.method() === 'POST' &&
        request.postDataJSON().approvalId === gate.id) {
      const waiting = gate;
      waiting.arrivals.push({ requestId:request.postDataJSON().requestId, at:Date.now() });
      if (waiting.arrivals.length === 2) waiting.release.resolve(Date.now());
      await waiting.release.promise;
    }
    return route.continue();
  });
  await context.routeWebSocket('**/*', socket => { report.external.push('websocket'); return socket.close(); });
  return context;
}

async function start(tab) {
  tab.setDefaultTimeout(16000);
  tab.on('pageerror', error => report.pageErrors.push(error.message.slice(0,180)));
  await tab.goto(base,{ waitUntil:'domcontentloaded', timeout:60000 });
  await tab.locator('#app:not([hidden])').waitFor({ timeout:45000 });
  await tab.locator('#connection.online').waitFor({ state:'attached' });
}

async function boot() {
  const executablePath = process.env.SPIKE_CHROME || process.env.CHROME_PATH ||
    join(process.env.ProgramFiles,'Google/Chrome/Application/chrome.exe');
  assert.ok(existsSync(executablePath),'Chrome not found');
  const { chromium } = await import('playwright-core');
  browser = await chromium.launch({ executablePath, headless:true, downloadsPath:sandbox, env:browserEnvironment(sandbox),
    args:['--enable-automation','--disable-background-networking','--disable-component-update','--disable-breakpad',
      '--disable-crash-reporter','--disable-sync','--no-first-run','--no-default-browser-check','--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--disk-cache-dir=' + join(sandbox,'cache')] });
  const cdp = await browser.newBrowserCDPSession();
  const argv = (await cdp.send('Browser.getBrowserCommandLine')).arguments;
  const profile = argv.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
  assert.ok(realpathSync(profile).startsWith(sandbox + sep),'Unexpected browser profile location');
  report.browserPid = (await cdp.send('SystemInfo.getProcessInfo')).processInfo.find(p => p.type === 'browser').id;
  owner = await newContext();
  report.hostPid = await verifyHost({ api });
  const empty = await api('projection');
  assert.deepEqual(empty.projects,[]);
  assert.deepEqual(empty.teams,[]);
  assert.deepEqual(empty.inbox.items,[]);
  userId = empty.userId;
  const available = await until(async () => {
    const providers = await api('providers');
    return Object.values(clients).every(id => providers.some(p => p.id === id && p.available)) && providers;
  },'three actual clients',110);
  const members = Object.entries(clients).map(([id,provider]) => {
    const { carrier, accountId } = available.find(p => p.id === provider);
    return { id, name:clientNames[id], provider, carrier, accountId };
  });
  const created = await command('project.create',{ name:'离线草稿验证 ' + nonce, threadName:'交付确认', members });
  threadId = created.threadId;
  report.project = created;
  page = await owner.newPage();
  await start(page);
  await $(threadButton(threadId) + '[aria-current=page]').waitFor();
  assert.deepEqual((await snapshot()).members.map(m => m.id),Object.keys(clients));
  passed({ clients, empty:true, isolated:true, screen:await capture('01-workspace') });
}

async function click(locator,type,path = 'commands',tab = page) {
  const [response] = await Promise.all([tab.waitForResponse(result => {
    const req = result.request();
    if (new URL(req.url()).pathname !== '/api/' + path || req.method() !== 'POST') return false;
    const body = req.postDataJSON();
    return (body.type || body.action) === type;
  },{ timeout:45000 }),locator.click()]);
  const input = response.request().postDataJSON();
  const result = await response.json();
  const status = response.status();
  report.clicks.push({ type, status, at:Date.now(), requestId:input.requestId, decision:input.decision,
    taskId:input.taskId || result.taskId, approvalId:input.approvalId || result.approvalId });
  if (!(gate && type === 'approval.decide')) assert.equal(status,200,type + ' ' + (result.error || status));
  return { result,input,status };
}
async function close(selector) {
  await $(selector + ' .bar button').click();
  await $(selector).waitFor({ state:'detached' });
}
async function board(tab = page) {
  await tab.locator('#tasks-open').click();
  await tab.locator('#task-board[open]').waitFor();
}
async function createTask(ownerId,text) {
  await $('#task-board [data-start="task.start"]').click();
  await $('#assignment-dialog [name=ownerId]').selectOption(ownerId);
  await $('#assignment-dialog [name=text]').fill(text);
  const { result } = await click($('#assignment-dialog ' + action('task.start')),'task.start');
  await $('#assignment-dialog').waitFor({ state:'detached' });
  await taskRow(result.taskId,'active').waitFor();
  assert.equal((await currentTask(result.taskId)).ownerId,ownerId);
  return result.taskId;
}
async function edit(taskId,type,fields) {
  await taskRow(taskId).locator(action(type)).click();
  for (const [key,value] of Object.entries(fields)) {
    const input = $('#action-dialog [name="' + key + '"]');
    if (key === 'ownerId') await input.selectOption(value);
    else await input.fill(String(value));
  }
  const receipt = await click($('#action-dialog ' + action(type)),type);
  await $('#action-dialog').waitFor({ state:'detached' });
  return receipt;
}
async function send(memberId,text) {
  const [preview] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/route-preview' && r.request().method() === 'POST'),
    $('#text').fill('@' + clientNames[memberId] + ' ' + text),
  ]);
  assert.deepEqual((await preview.json()).targets,[memberId]);
  const { result } = await click($('#send'),'message.send');
  assert.deepEqual(result.targets,[memberId]);
  return result;
}
async function completion(turnId,memberId) {
  const row = await until(async () => {
    const matches = (await snapshot()).messages.filter(m => m.turnId === turnId && m.role === 'assistant');
    assert.ok(matches.length <= 1,'unexpected duplicate delivery');
    return matches[0] && !['running','backoff'].includes(matches[0].status) && matches[0];
  },'member completion ' + memberId,210);
  assert.equal(row.status,'completed',row.error || 'missing reply');
  assert.equal(row.memberId,memberId);
  const events = turnLog(turnId);
  const prompts = events.filter(e => ['native.turn','acp.prompt-sent','native.prompt-sent'].includes(e.kind));
  assert.equal(prompts.length,1);
  assert.equal(prompts[0].deliveryId,row.id);
  assert.ok(events.some(e => e.kind === 'native.spawn' && e.provider === clients[memberId] &&
    e.pid === prompts[0].pid && e.pid !== report.hostPid));
  assert.equal(events.filter(e => e.kind === 'session.bound').length,1);
  return { id:row.id, turnId, memberId, sourceId:row.sourceId, digest:sha(row.text), pid:prompts[0].pid, prompts:prompts.length };
}

async function grantTool() {
  const grants = await api('grants?threadId=' + threadId);
  const tool = grants.catalog.find(item => item.name === 'text_fingerprint');
  assert.ok(tool,'missing controlled text_fingerprint fixture');
  await $('#grants-open').click();
  await $('#permissions [data-grant]').first().waitFor();
  await $('#grant-member').selectOption('verify');
  const card = '#permissions [data-grant="text_fingerprint"]';
  await click($(card + ':not([data-allowed])').filter({ hasText:tool.sha256 }).locator('button'),'publish','grants');
  await click($(card + '[data-allowed=false] button'),'grant','grants');
  await $(card + '[data-allowed=true]').waitFor();
  await close('#permissions');
  const stamp = await send('verify','只调用本轮提供的 MCP 工具 text_fingerprint 一次，参数 ' +
    JSON.stringify({ text:nonce }) + '。不使用命令、文件或其他工具。请只用一行回复，严格按「@我 指纹值」格式，去掉引号并用工具返回值替换指纹值。');
  const proof = await completion(stamp.turnId,'verify');
  const expected = sha(JSON.stringify({ content:[{ type:'text', text:sha(nonce) }] }));
  const result = turnLog(stamp.turnId).filter(e => e.kind === 'mcp.call' && e.ok && e.name === tool.name);
  assert.equal(result.length,1);
  assert.equal(result[0].resultSha256,expected);
  const mention = await mail(i => i.sourceId === proof.id && i.type === 'mention');
  assert.ok(mention && !mention.read && mention.text.includes('@我'),'missing real user mention');
  await $('#messages [data-message="' + proof.id + '"][data-status=completed]').waitFor();
  await $('#grants-open').click();
  await $('#permissions [data-grant]').first().waitFor();
  await $('#grant-member').selectOption('verify');
  await click($(card + '[data-allowed=true] button').first(),'revoke','grants');
  await $(card + '[data-allowed=false]').waitFor();
  await api('grants',{ threadId, action:'call', name:tool.name, kind:'tool', memberId:'verify',
    sha256:tool.sha256, args:{ text:nonce } },403);
  await close('#permissions');
  passed({ proof, mentionId:mention.id, tool:tool.name, resultSha256:expected, revokedStatus:403,
    screen:await capture('02-mention') });
  return { proof, mention };
}

async function progress(proof) {
  const eventId = 'release-' + nonce;
  const waitText = '等候校验事件 ' + nonce;
  await board();
  const taskId = await createTask('wait','验证文本任务，只需给出一行确认，无需再请求审批或调用工具。');
  await edit(taskId,'task.wait',{ text:waitText, dueAt:900, eventId });
  await taskRow(taskId,'waiting').waitFor();
  const waiting = await currentTask(taskId);
  assert.equal(waiting.eventId,eventId);
  assert.equal(waiting.ownerId,'wait');
  await close('#task-board');
  const active = await send('prepare','请为离线编辑后同步的应用编写40条不同的测试用例，每条写明前提、操作和判定，至少40字。直接分行输出，不使用工具。');
  await board();
  await $('#task-view').selectOption('progress');
  await $('#task-board [data-record-id][data-member=prepare][data-status=running]').waitFor();
  const expected = { verify:'completed', prepare:'running', wait:'waiting' };
  const lanes = await $('#task-board [data-record-id]').evaluateAll(rows => rows.map(row => {
    const box = row.getBoundingClientRect();
    const panel = row.closest('.sheet-body').getBoundingClientRect();
    return { id:row.dataset.recordId, memberId:row.dataset.member, status:row.dataset.status,
      title:row.querySelector('.job-description b').innerText, y:box.top, height:box.height,
      shown:box.top >= panel.top - 1 && box.bottom <= panel.bottom + 1 && box.left >= 0 && box.right <= innerWidth };
  }));
  assert.equal(lanes.length,3);
  assert.deepEqual(Object.fromEntries(lanes.map(l => [l.memberId,l.status])),expected);
  assert.ok(lanes.every(l => l.shown && l.title.includes(clientNames[l.memberId])),'three lanes must actually fit the viewport');
  const screen = await capture('03-three-states');
  const truth = (await snapshot()).progress;
  for (const lane of lanes) {
    const actual = truth.find(p => p.id === lane.id);
    assert.equal(actual.status,lane.status);
    assert.equal(actual.memberId,lane.memberId);
  }
  const runner = truth.find(p => p.memberId === 'prepare');
  assert.equal(runner.turnId,active.turnId);
  await until(() => turnLog(active.turnId).some(e => e.kind === 'native.spawn' && e.pid !== report.hostPid &&
    e.provider === clients.prepare && e.deliveryId === runner.id),'actual running member',25);
  await click(progressRow(runner.id).locator(action('turn.stop')),'turn.stop');
  await $('#task-board [data-record-id="' + runner.id + '"][data-status=canceled]').waitFor();
  const stopped = await mail(i => i.type === 'stop' && i.sourceId === runner.id);
  assert.ok(stopped?.text.includes('停止'));
  const record = progressRow(proof.id);
  await record.locator('summary').click();
  const observed = truth.find(p => p.id === proof.id).events.filter(e => e.type.startsWith('tool.'));
  assert.ok(observed.some(e => e.type === 'tool.start') && observed.some(e => e.type === 'tool.result'));
  const lines = await record.locator('[data-type^="tool."]').allInnerTexts();
  assert.equal(lines.length,observed.length);
  observed.forEach((event,index) => {
    assert.ok(lines[index].includes(event.type));
    if (event.name) assert.ok(lines[index].includes(event.name));
  });
  await record.locator('[data-type="tool.start"]').first().scrollIntoViewIfNeeded();
  const tools = await capture('04-tool-trace');
  await record.locator('summary').click();
  const hold = progressRow(taskId);
  await hold.locator('summary').click();
  assert.ok((await hold.locator('.job-trace').innerText()).includes(waitText));
  await hold.scrollIntoViewIfNeeded();
  const reason = await capture('05-wait-trace');
  const baseline = (await snapshot()).progress.map(p => [p.id,p.status,p.attempts.length]);
  await owner.setOffline(true);
  await $('#connection:not(.online)').waitFor({ state:'attached' });
  const [refresh] = await Promise.all([page.waitForResponse(r => r.url() === base + '/api/projection?threadId=' + threadId),
    owner.setOffline(false)]);
  await $('#connection.online').waitFor({ state:'attached' });
  assert.deepEqual((await refresh.json()).thread.progress.map(p => [p.id,p.status,p.attempts.length]),baseline);
  assert.equal(await $('#task-board [data-record-id]').count(),3);
  assert.deepEqual((await snapshot()).progress.map(p => [p.id,p.status,p.attempts.length]),baseline);
  assert.equal(turnLog(proof.turnId).filter(e => e.kind === 'mcp.call' && e.ok).length,1);
  passed({ lanes, screen, tools, reason, stoppedId:stopped.id, reconnect:baseline,
    events:observed.map(({ type,name }) => ({ type,name })) });

  phase('C22-signal-resume');
  await $('#task-view').selectOption('tasks');
  await command('task.signal',{ taskId, revision:waiting.revision, eventId:'other' },409);
  const signaled = await edit(taskId,'task.signal',{ text:'本次验证完成，只回复“确认 ' + nonce + '”，不再等待，不要输出协作指令。' });
  assert.equal(signaled.input.eventId,eventId);
  await command('task.signal',{ taskId, revision:waiting.revision, eventId },409);
  const resumed = await completion(signaled.result.turnId,'wait');
  await taskRow(taskId,'completed').waitFor();
  const trace = taskRow(taskId).locator('details');
  await trace.locator('summary').click();
  assert.ok((await trace.innerText()).includes(waitText));
  const item = await mail(i => i.type === 'resume' && i.taskId === taskId);
  assert.equal(item.sourceId,signaled.result.messageId);
  assert.equal(item.threadId,threadId);
  assert.equal((await currentTask(taskId)).history.filter(h => h.type === 'task.signal').length,1);
  await trace.scrollIntoViewIfNeeded();
  passed({ taskId, eventId, wrongEvent:409, staleReplay:409, resumed, receipt:item.id, screen:await capture('06-resumed') });
}

async function waitAndTake() {
  const taskId = await createTask('verify','将草稿验收交给下一位成员');
  await edit(taskId,'task.transfer',{ ownerId:'prepare', text:'请验证冲突处理' });
  assert.equal((await currentTask(taskId)).ownerId,'prepare');
  await edit(taskId,'task.return',{ text:'先确认本地修订' });
  assert.equal((await currentTask(taskId)).ownerId,'verify');
  await edit(taskId,'task.transfer',{ ownerId:'wait', text:'等待同步' });
  const wait = await edit(taskId,'task.wait',{ text:'等待源端修订', dueAt:5, eventId:'sync-' + nonce });
  await taskRow(taskId,'waiting').waitFor();
  const before = (await snapshot()).messages.length;
  await page.reload({ waitUntil:'domcontentloaded' });
  await $('#connection.online').waitFor({ state:'attached' });
  await board();
  await taskRow(taskId,'blocked').waitFor({ timeout:20000 });
  const blocked = await currentTask(taskId);
  assert.ok(Date.now() >= wait.input.dueAt);
  assert.equal(blocked.ownerId,'verify');
  assert.equal(blocked.history.filter(item => item.type === 'task.timeout').length,1);
  assert.equal((await snapshot()).messages.length,before);
  assert.ok((await taskRow(taskId).locator('b').first().innerText()).includes(clientNames.verify));
  await taskRow(taskId).locator('summary').click();
  await taskRow(taskId).scrollIntoViewIfNeeded();
  const timeout = await capture('07-returned');
  await close('#task-board');
  const reminder = await mail(i => i.taskId === taskId && i.pending);
  assert.equal(reminder.takeoverRevision,blocked.revision);
  await $('#inbox-open').click();
  await $('#inbox-dialog select').selectOption('pending');
  await itemRow(reminder.id).waitFor();
  const inbox = await capture('08-takeover-pending');
  const takeover = await click(itemRow(reminder.id).locator(action('task.takeover')),'task.takeover');
  assert.equal(takeover.input.revision,blocked.revision);
  const taken = await currentTask(taskId);
  assert.equal(taken.ownerId,userId);
  assert.equal(taken.ownerType,'user');
  await close('#inbox-dialog');
  await board();
  await taskRow(taskId,'active').waitFor();
  const assigned = await capture('09-taken');
  await click(taskRow(taskId).locator(action('task.complete')),'task.complete');
  await taskRow(taskId,'completed').waitFor();
  assert.ok(!(await mail(i => i.taskId === taskId && i.pending)));
  passed({ taskId, timeout, inbox, assigned, events:taken.history.map(h => h.type), noImplicitDispatch:true });
}


async function authority(card) {
  const decision = { approvalId:card.id, revision:card.revision, decision:'approve' };
  const guest = await newContext();
  const { userId:grantee } = await api('projection',undefined,200,guest);
  assert.notEqual(grantee,userId);
  await command('access.grant',{ grantee, role:'reader' });
  const viewer = await guest.newPage();
  await start(viewer);
  await viewer.locator('#read-only').waitFor();
  assert.ok(await viewer.locator('#tasks-open').isHidden());
  const result = await api('projection?threadId=' + threadId,undefined,200,guest);
  assert.equal(result.thread.role,'reader');
  assert.equal(result.thread.council,undefined);
  assert.equal(result.inbox.items.length,0);
  assert.ok(!JSON.stringify(result).includes(card.text));
  await command('approval.decide',decision,403,guest);
  const readOnly = await capture('10-read-only',viewer);
  await command('access.revoke',{ grantee });
  await viewer.locator('#chat').waitFor({ state:'hidden' });
  await viewer.locator(threadButton(threadId)).waitFor({ state:'detached' });
  await api('projection?threadId=' + threadId,undefined,403,guest);
  await command('approval.decide',decision,403,guest);
  const revoked = await capture('11-revoked',viewer);
  await guest.close();

  const grant = await api('delegations',{ scope:'command',threadId });
  await command('approval.decide',decision,403,owner,grant.token);
  await api('delegations',{ revoke:grant.id });
  await command('note.save',{ text:'失效委托不应写入' },403,owner,grant.token);
  await command('approval.decide',decision,403,owner,grant.token);
  await command('approval.decide',{ ...decision, revision:card.revision + 1 },409);
  const pending = (await snapshot()).council.approvals.find(item => item.id === card.id);
  assert.deepEqual(pending,card);
  passed({ readOnly, revoked, wrongUser:403, revokedReader:403, delegated:403, revokedToken:403, staleVersion:409 });
}

async function bothTabs(id) {
  const peer = await owner.newPage();
  await start(peer);
  await board(peer);
  await cardRow(id,'pending',peer).waitFor();
  const barrier = { id, arrivals:[], release:Promise.withResolvers() };
  gate = barrier;
  const guard = setTimeout(() => barrier.release.resolve(null),10000);
  try {
    const clicks = await Promise.all([page,peer].map(tab =>
      click(cardRow(id,'pending',tab).locator('[data-decision=approve]'),'approval.decide','commands',tab)));
    assert.equal(barrier.arrivals.length,2);
    const releasedAt = await barrier.release.promise;
    assert.ok(releasedAt && barrier.arrivals.every(a => a.at <= releasedAt),'both clicks must precede release');
    assert.equal(new Set(barrier.arrivals.map(a => a.requestId)).size,2);
    assert.deepEqual(clicks.map(entry => entry.status).sort(),[200,409]);
    for (const tab of [page,peer]) await cardRow(id,'approved',tab).waitFor();
    const winner = clicks.find(entry => entry.status === 200);
    assert.deepEqual(await api('commands',winner.input),winner.result);
    return { ...winner, releasedAt, arrivals:barrier.arrivals, outcomes:clicks.map(entry => entry.status) };
  } finally {
    gate = null;
    clearTimeout(guard);
    barrier.release.resolve();
    await peer.close();
  }
}

async function decisions() {
  const expected = { approve:'approved', modify:'modified', reject:'rejected', withdraw:'withdrawn', expire:'expired' };
  const facts = [];
  for (const [decision,status] of Object.entries(expected)) {
    phase('C23-' + decision);
    const taskId = await createTask('verify','确认文本 ' + decision + '。收到批准只需用一句话答复，无需调用工具、等待或再次申请。');
    const proposed = '方案 ' + decision + ' · ' + nonce + '。确认后只回复“已确认”，不要添加协作指令。';
    const proposedEdit = '只保留两份草稿 ' + nonce + '。请只回复“两份”，无需工具或协作标签。';
    const { result:{ approvalId } } = await edit(taskId,'approval.request',{ text:proposed, expiresAt:decision === 'expire' ? 5 : 300 });
    const card = (await snapshot()).council.approvals.find(item => item.id === approvalId);
    assert.equal(card.status,'pending');
    assert.equal(card.requestedBy,'verify');
    assert.equal(card.taskId,taskId);
    assert.equal(card.text,proposed);
    const visible = cardRow(card.id,'pending');
    await visible.waitFor();
    assert.equal(await visible.locator('[data-decision]').count(),4);
    assert.ok((await visible.innerText()).includes(proposed));
    const requested = await mail(i => i.approvalId === card.id && i.type === 'approval');
    assert.ok(requested.pending);
    assert.equal(requested.sourceId,card.sourceId);
    const before = (await snapshot()).messages.length;
    let accepted;
    if (decision === 'approve') {
      phase('C23-permission');
      await visible.scrollIntoViewIfNeeded();
      report.pendingScreen = await capture('12-approval-pending');
      await authority(card);
      phase('C23-approve');
      accepted = await bothTabs(card.id);
    } else if (decision === 'modify') {
      await visible.locator('[data-decision=modify]').click();
      assert.equal(await $('#action-dialog [name=text]').inputValue(),proposed);
      await $('#action-dialog [name=text]').fill(proposedEdit);
      report.modifiedScreen = await capture('13-edit-proposal');
      accepted = await click($('#action-dialog ' + action('approval.decide')),'approval.decide');
      await $('#action-dialog').waitFor({ state:'detached' });
    } else if (decision !== 'expire') {
      await click(visible.locator('[data-decision=' + decision + ']'),'approval.decide');
    }
    const closed = cardRow(card.id,status);
    await closed.waitFor({ timeout:24000 });
    assert.equal(await closed.locator('[data-decision]').count(),0);
    await closed.scrollIntoViewIfNeeded();
    const screen = await capture('14-' + status);
    const data = await projection();
    const final = data.thread.council.approvals.find(item => item.id === card.id);
    assert.equal(final.status,status);
    assert.equal(final.revision,card.revision + 1);
    assert.equal(final.receipt.decision,decision);
    assert.equal(final.receipt.userId,decision === 'expire' ? null : userId);
    if(final.receipt.userId) {
      const actor=closed.locator('p[title]');
      assert.equal(await actor.getAttribute('title'),userId);
      assert.match(await actor.innerText(),/我/);
      assert.ok(!(await closed.innerText()).includes(userId));
    }
    assert.equal(final.receipt.sourceId,card.sourceId);
    assert.equal(final.text,proposed);
    if (decision === 'expire') assert.ok(final.receipt.at >= card.expiresAt);
    if (decision === 'modify') {
      assert.equal(final.receipt.text,proposedEdit);
      assert.ok((await closed.innerText()).includes(proposedEdit));
    }
    const inbox = data.inbox.items.filter(item => item.approvalId === card.id);
    const receiptsForCard = inbox.filter(i => i.type === 'receipt');
    assert.equal(receiptsForCard.length,1);
    assert.ok(inbox.every(item => item.approvalStatus === status));
    assert.ok(inbox.find(i => i.id === requested.id).read && !inbox.find(i => i.id === requested.id).pending);
    await command('approval.decide',{ approvalId:card.id, revision:card.revision, decision:'approve' },409);
    const proof = { approvalId:card.id, taskId, outcome:status, decision, receiptId:receiptsForCard[0].id,
      revision:final.revision, at:final.receipt.at, expiresAt:card.expiresAt, screen, staleReplay:409 };
    if (accepted) {
      assert.equal(accepted.input.revision,card.revision);
      proof.response = await completion(accepted.result.turnId,'verify');
      assert.equal(proof.response.sourceId,accepted.result.messageId);
      const history = (await snapshot()).messages;
      assert.equal(history.length,before + 2);
      if (decision === 'modify') assert.ok(history.find(m => m.id === accepted.result.messageId).text.includes(proposedEdit));
      assert.equal((await currentTask(taskId)).status,'completed');
      if (decision === 'approve') Object.assign(proof,{ releasedAt:accepted.releasedAt, arrivals:accepted.arrivals, outcomes:accepted.outcomes, replayReturnedSameReceipt:true });
    } else {
      assert.equal(data.thread.messages.length,before);
      assert.equal((await currentTask(taskId)).ownerId,'verify');
      await click(taskRow(taskId,'blocked').locator(action('task.stop')),'task.stop');
      await taskRow(taskId,'stopped').waitFor();
    }
    facts.push(proof);
    passed(proof);
  }
  await $('#task-view').selectOption('approvals');
  assert.equal(await $('#task-board [data-approval]').count(),facts.length);
  await $('#task-board [data-approval]').first().scrollIntoViewIfNeeded();
  report.allDecisions = await capture('15-decisions');
  await close('#task-board');
  return facts;
}

async function inboxJourney(mention,choices) {
  const before = (await projection()).inbox;
  for (const type of ['mention','pending','approval','resume','stop','receipt']) {
    assert.ok(before.items.some(i => i.type === type && i.threadId === threadId && i.sourceId),'missing linked ' + type);
  }
  assert.equal(before.pending,0);
  await $('#inbox-open').click();
  const original = itemRow(mention.id);
  await original.scrollIntoViewIfNeeded();
  assert.ok((await original.innerText()).includes('@我'));
  await click(original.locator(action('inbox.read')),'inbox.read');
  await $('#inbox-dialog [data-inbox-item="' + mention.id + '"][data-read=true]').waitFor();
  const read = (await projection()).inbox;
  assert.equal(read.unread,before.unread - 1);
  await click(original.locator(action('inbox.mute')),'inbox.mute');
  await $('#inbox-open[data-unread="0"]').waitFor();
  assert.equal((await projection()).inbox.unread,0);
  await close('#inbox-dialog');
  await board();
  await $('#task-board [data-action="inbox.mute"][aria-pressed=true]').waitFor();
  const quietId = await createTask('wait','静音期间的回执 ' + nonce);
  await click(taskRow(quietId).locator(action('task.stop')),'task.stop');
  await taskRow(quietId,'stopped').waitFor();
  const quiet = await mail(item => item.taskId === quietId && item.type === 'stop');
  assert.ok(quiet.muted && quiet.silent);
  assert.equal((await projection()).inbox.unread,0);
  await close('#task-board');
  await page.reload({ waitUntil:'domcontentloaded' });
  await $('#connection.online').waitFor({ state:'attached' });
  await $('#inbox-open[data-unread="0"]').waitFor();
  await $('#inbox-open').click();
  assert.equal(await original.getAttribute('data-read'),'true');
  assert.equal(await original.locator(action('inbox.read')).count(),0);
  const muted = await capture('16-muted-reopen');
  await click(itemRow(quiet.id).locator(action('inbox.mute')),'inbox.mute');
  await $('#inbox-open[data-unread="' + read.unread + '"]').waitFor();
  const restored = await mail(item => item.id === quiet.id);
  assert.ok(!restored.muted && restored.silent);
  await close('#inbox-dialog');
  await $('#new-thread').click();
  await $('#thread-name').fill('收件箱跳转测试');
  const { result:other } = await click($('#thread-form [data-primary]'),'thread.create');
  await $(threadButton(other.threadId) + '[aria-current=page]').waitFor();
  await $('#inbox-open').click();
  await original.locator(action('inbox.open')).click();
  await $(threadButton(threadId) + '[aria-current=page]').waitFor();
  await $('#inbox-dialog').waitFor({ state:'detached' });
  const target = $('#messages [data-message="' + mention.sourceId + '"]');
  await target.waitFor();
  assert.ok((await target.innerText()).includes('@我'));
  await page.waitForFunction(id => {
    const row = document.querySelector('#messages [data-message="' + id + '"]').getBoundingClientRect();
    const box = document.querySelector('#messages').getBoundingClientRect();
    return row.bottom > box.top && row.top < box.bottom;
  },mention.sourceId);
  const located = await capture('17-open-original');
  await $('#inbox-open').click();
  for (const choice of choices) {
    const row = itemRow(choice.receiptId);
    await row.waitFor();
    const item = await mail(i => i.id === choice.receiptId);
    assert.equal(item.approvalStatus,choice.outcome);
    assert.ok((await row.innerText()).includes(item.text));
  }
  const modified = choices.find(c => c.decision === 'modify');
  await itemRow(modified.receiptId).locator(action('inbox.open')).click();
  const receipt = cardRow(modified.approvalId,'modified');
  await receipt.waitFor();
  assert.ok((await receipt.innerText()).includes('只保留两份草稿'));
  const reopened = await capture('18-open-receipt');
  await close('#task-board');
  passed({ types:[...new Set(before.items.map(i => i.type))], before:before.unread, afterRead:read.unread, muted,
    readAfterReopen:true, mutedCount:0, quietItem:quiet.id, located, reopened, originalId:mention.sourceId, other:other.threadId });
}

try {
  phase('workspace');
  await boot();
  phase('C27-controlled-tool');
  const { proof, mention } = await grantTool();
  phase('C27-three-states');
  await progress(proof);
  phase('C22-return-timeout-takeover');
  await waitAndTake();
  const choices = await decisions();
  phase('C28-R11-inbox');
  await inboxJourney(mention,choices);
  const result = await projection();
  assert.equal(result.inbox.pending,0);
  assert.equal(result.thread.queue.items.length,0);
  assert.ok(result.thread.council.tasks.every(task => ['completed','stopped'].includes(task.status)));
  assert.ok(result.thread.progress.every(row => ['completed','canceled'].includes(row.status)));
  assert.equal(result.thread.council.approvals.length,5);
  assert.equal((await api('health')).integrity,'ok');
  assert.deepEqual(report.pageErrors,[]);
  assert.deepEqual(report.external,[]);
  report.summary = { tasks:result.thread.council.tasks.length, approvals:result.thread.council.approvals.length,
    progress:result.thread.progress.length, inbox:result.inbox.items.length, unread:result.inbox.unread,
    pending:result.inbox.pending, integrity:'ok' };
  report.status = 'PASS';
} catch (error) {
  report.status = 'FAIL';
  report.failure = { phase:report.phase, message:error.message.slice(0,600), line:error.stack?.split('\n').find(line => line.includes('m33-desk.mjs')) };
  if (page && !page.isClosed()) await capture('failure').catch(() => {});
  console.error('desk',report.failure);
  process.exitCode = 1;
} finally {
  if (report.status === 'FAIL' && owner && threadId) {
    await owner.setOffline(false).catch(() => {});
    const thread = await snapshot().catch(() => null);
    if (thread) {
      report.lastState = { queue:thread.queue.items.length,
        progress:thread.progress.map(({ id,memberId,status }) => ({ id,memberId,status })),
        tasks:thread.council.tasks.map(({ id,ownerType,status,stage,revision }) => ({ id,ownerType,status,stage,revision })) };
      if (thread.canStop) await command('turn.stop',{}).catch(() => { report.stopFailed = true; });
    }
  }
  try {
    await browser?.close();
    const resolved = realpathSync(sandbox);
    assert.ok(resolved === sandbox && dirname(resolved) === temp && resolved.startsWith(join(temp,'m33-desk-')));
    rmSync(resolved,{ recursive:true, force:true, maxRetries:3, retryDelay:500 });
    report.profileRemoved = !existsSync(sandbox);
    assert.ok(report.profileRemoved);
  } catch (error) {
    report.status = 'FAIL';
    report.cleanupError = error.message.slice(0,240);
    process.exitCode = 1;
  }
  report.endedUTC = new Date().toISOString();
  persist();
  console.log('desk',instance,report.status,output);
}
