// Node 24+. Run the actual ArkTS logic with synthetic inputs. No sockets,
// live files, device connections, real certificates, or external packages.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { compileFunction } from 'node:vm';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const ets = 'entry/src/main/ets/';
const source = ['Protocol', 'Fleet', 'Session', 'LocalIO'].map(name => read(ets + name + '.ets')
  .replace(/^import [^;]+;\s*/gm, '').replace(/^export /gm, '')).join('\n');
const load = compileFunction(stripTypeScriptTypes(source) +
  '\nreturn { parseFile, parseSession, checkRevoked, parseDesk, acceptsJson, byteCount, ' +
  'Screen, Session, LocalChannel, choosePair, SESSION_MS, ORIGIN, CATALOG, parseFleet, encodeTurn, draftError };',
  ['http', 'fileIo', 'picker', 'util', 'setTimeout', 'clearTimeout']);
const decoder = { TextDecoder: { create: (enc, options) => ({
  decodeToString: bytes => new TextDecoder(enc, options).decode(bytes)
}) } };
const api = load({}, {}, {}, decoder);
const token = () => randomBytes(32).toString('base64url');
const file = {
  v: 1, ca: '-----BEGIN CERTIFICATE-----\n' + randomBytes(64).toString('base64') + '\n-----END CERTIFICATE-----\n',
  pin: randomBytes(32).toString('base64'), ticket: token()
};
const bearer = token();
const view = (phase, extra = {}) => ({
  v: 1, project: '临时项目', topic: '工具验证', phase, messages: [], source: '', proof: '', ...extra
});
const ok = data => ({ status: 'ok', body: JSON.stringify(data) });
const auth = ok({ v: 1, session: bearer });
const state = (phase, extra) => ok(view(phase, extra));
const readView = obj => api.parseDesk(JSON.stringify(obj), bearer, file.pin);
const assertClean = screen => {
  const text = JSON.stringify(screen);
  for (const secret of [file.ticket, bearer, file.pin, 'BEGIN CERTIFICATE']) {
    assert.ok(!text.includes(secret), 'screen contains private data');
  }
};

test('配对文件只接收单份 CA、标准的公钥摘要和一次性票据，拒绝额外字段', () => {
  const raw = JSON.stringify(file);
  assert.ok(api.parseFile(raw).ticket === file.ticket);
  assert.ok(api.parseFile(raw.padEnd(8192)).pin === file.pin);
  assert.throws(() => api.parseFile(raw.padEnd(8193)));
  assert.throws(() => api.parseFile('{"v":1,' + raw.slice(1)));
  assert.throws(() => api.parseFile('{"\\u0076":1,' + raw.slice(1)));
  for (const bad of [
    { v: 2 }, { url: 'elsewhere' }, { ticket: token() + '=' }, { ticket: token().slice(1) },
    { ticket: token().slice(0, 42) + 'B' }, { pin: file.pin.slice(0, -1) }, { pin: token() + '_' },
    { ca: file.ca + file.ca }, { ca: 'no certificate' }, { ca: file.ca + '\n' }, { ca: null }
  ]) {
    assert.throws(() => api.parseFile(JSON.stringify({ ...file, ...bad })));
  }
  assert.ok(api.parseSession(auth.body, file.ticket) === bearer);
  assert.throws(() => api.parseSession(auth.body, bearer));
  assert.throws(() => api.parseSession('{"v":1,"session":"not-a-session"}', file.ticket));
  assert.throws(() => api.checkRevoked('{"v":1,"revoked":1}'));
});

test('按解码后的 UTF-8 字节数检查各类消息及表情', () => {
  assert.equal(api.byteCount('a测🧪'), 8);
  assert.throws(() => api.byteCount('\uD800'));
  const message = { role: 'user', text: '🧪'.repeat(1024) };
  const valid = view('done', { project: '🧪'.repeat(64), topic: 'x'.repeat(256), source: 's'.repeat(16384),
    proof: 'p'.repeat(256), messages: Array(8).fill(message) });
  assert.equal(readView(valid).messages.length, 8);
  for (const key of ['project', 'topic', 'source', 'proof']) {
    assert.throws(() => readView({ ...valid, [key]: valid[key] + 'a' }));
  }
  for (const messages of [[...valid.messages, message], [{ ...message, role: 'system' }],
    [{ ...message, text: message.text + 'a' }], [null], [{ ...message, hidden: true }], {}, null]) {
    assert.throws(() => readView(view('ready', { messages })));
  }
  for (const bad of [{ v: 0 }, { phase: 'unknown' }, { path: 'a' }, { source: 0 },
    { proof: '\u202E' }, { source: bearer }, { topic: file.pin }, { project: file.ca }]) {
    assert.throws(() => readView(view('done', bad)));
  }
  const content = state('done', { messages: [{ role: 'agent', text: 'a:b\\"c' }] }).body;
  const limit = content + ' '.repeat(65536 - Buffer.byteLength(content));
  assert.equal(api.parseDesk(limit, bearer, file.pin).phase, 'done');
  assert.throws(() => api.parseDesk(limit + ' ', bearer, file.pin));
});

test('严格校验 JSON 类型，拒绝 Cookie 及歧义响应头', () => {
  for (const type of ['application/json', ['application/json'], 'Application/Json; charset=UTF-8']) {
    assert.ok(api.acceptsJson({ 'Content-Type': type }));
  }
  for (const headers of [undefined, {}, { 'Content-Type': 'application/xhtml+json' },
    { 'Content-Type': 'application/json', 'content-type': 'application/json' },
    { 'Content-Type': ['application/json', 'text/plain'] }, { 'content-type': 'application/json; charset=utf-16' },
    { 'Set-Cookie': 'a=b', 'content-type': 'application/json' }]) {
    assert.equal(api.acceptsJson(headers), false);
  }
});

function setup(...replies) {
  let id = 0;
  let now = 0;
  const timers = new Map();
  const history = [];
  const actions = [];
  const testApi = load({}, {}, {}, decoder,
    (fn, ms) => { timers.set(++id, { fn, ms }); return id; }, key => timers.delete(key));
  const channel = {
    async send(route, identity, authorization, turn) {
      actions.push(route);
      if (turn !== undefined) turns.push(turn);
      assert.ok(identity.ca === file.ca && identity.pin === file.pin);
      assert.ok(authorization === (route === '/pair' ? file.ticket : bearer));
      assert.ok(!('ticket' in identity));
      if (!replies.length) throw Error('unexpected request');
      return replies.shift();
    },
    cancel() {}
  };
  const turns = [];
  const session = new testApi.Session(channel, () => now, next => {
    assertClean(next);
    history.push(next);
  });
  session.prepare(file);
  return {
    session, actions, timers, turns,
    get current() { return history.at(-1); },
    async fire(ms) {
      const found = [...timers].find(([, timer]) => timer.ms === ms);
      assert.ok(found, 'missing timer ' + ms);
      timers.delete(found[0]);
      now += ms;
      found[1].fn();
      await new Promise(resolve => setImmediate(resolve));
    }
  };
}

test('显式连接，固定任务按序执行，工作时轮询并核实撤销结果', async () => {
  const pair = [{ role: 'user', text: '运行' }, { role: 'agent', text: '固定反馈' }];
  const env = setup(auth, state('ready'), state('writing'), state('written', { source: 'x', messages: pair }),
    state('reading', { source: 'x', messages: pair }),
    state('done', { proof: 'p', source: 'x', messages: pair.concat(pair) }), ok({ v: 1, revoked: true }));
  const s = env.session;
  assert.equal(env.current.mode, 'confirm');
  assert.deepEqual(env.actions, []);
  await Promise.all([s.connect(), s.connect()]);
  assert.equal(env.timers.size, 1);
  await s.run('/read');
  await Promise.all([s.run('/write'), s.run('/write')]);
  assert.equal(env.current.view.phase, 'writing');
  await s.run('/read');
  await env.fire(1800);
  assert.equal(env.current.view.source, 'x');
  assert.equal(env.timers.size, 1);
  await s.run('/write');
  await s.run('/read');
  await env.fire(1800);
  assert.equal(env.current.view.proof, 'p');
  assert.equal(env.current.view.messages.length, 4);
  await s.run('/read');
  await s.run('/revoke');
  assert.equal(env.current.mode, 'gate');
  assert.match(env.current.hint, /服务端已解除/);
  assert.equal(env.timers.size, 0);
  assert.deepEqual(env.actions, ['/pair', '/desk', '/write', '/desk', '/read', '/desk', '/revoke']);
});

test('409 只查询状态，不重复 POST，错误为终态', async () => {
  const env = setup(auth, state('ready'), { status: 'conflict' }, state('error'), state('ready'));
  await env.session.connect();
  await env.session.run('/write');
  assert.equal(env.current.view.phase, 'error');
  assert.equal(env.timers.size, 1);
  await env.session.run('/write');
  await env.session.run('/read');
  assert.deepEqual(env.actions, ['/pair', '/desk', '/write', '/desk']);
  await env.session.run('/desk');
  assert.equal(env.current.mode, 'locked', 'no phase rollback');
});

test('不确定是否提交时隐藏内容、停用操作，原会话仅 GET 恢复', async () => {
  const env = setup(auth, state('written', { source: 'private' }), { status: 'timeout' },
    { status: 'trust' }, state('done', { proof: 'recovered', source: 'private' }), { status: 'expired' });
  await env.session.connect();
  await env.session.run('/read');
  assert.equal(env.current.mode, 'locked');
  assert.equal(env.current.view.source, '');
  assert.match(env.current.hint, /只查询/);
  await env.session.run('/read');
  await env.session.run('/desk');
  assert.equal(env.current.mode, 'locked');
  await env.session.run('/desk');
  assert.equal(env.current.view.proof, 'recovered');
  await env.session.run('/desk');
  assert.equal(env.current.mode, 'gate');
  assert.equal(env.timers.size, 0);
  await env.session.run('/desk');
  assert.deepEqual(env.actions, ['/pair', '/desk', '/read', '/desk', '/desk', '/desk']);
});

test('异常响应和失效文件不显示数据，不重复用票', async () => {
  for (const response of [{ status: 'expired' }, { status: 'trust' }, { status: 'invalid' },
    ok({ v: 1, session: file.ticket }), { status: 'ok', body: 'not JSON' }]) {
    const env = setup(response);
    await env.session.connect();
    await env.session.connect();
    assert.equal(env.current.mode, 'gate');
    assert.deepEqual(env.actions, ['/pair']);
  }
  const env = setup(auth, state('written', { proof: bearer }));
  await env.session.connect();
  assert.equal(env.current.mode, 'locked');
});

test('迟到的响应不能重新打开隐藏窗口、覆盖状态或启动轮询', async () => {
  const deferred = Promise.withResolvers();
  const env = setup(auth, state('ready'), deferred.promise, state('written', { source: 'fresh' }));
  await env.session.connect();
  const waiting = env.session.run('/write');
  env.session.hide();
  await env.session.run('/desk');
  env.session.resume();
  assert.equal(env.current.mode, 'locked');
  assert.deepEqual(env.actions, ['/pair', '/desk', '/write']);
  await env.session.run('/desk');
  deferred.resolve(state('writing'));
  await waiting;
  assert.equal(env.current.view.source, 'fresh');
  assert.equal(env.timers.size, 1);
  env.session.leave();
  assert.equal(env.timers.size, 0);
});

test('请求超时或会话到期后隐藏内容，忽略迟到结果', async () => {
  const deferred = Promise.withResolvers();
  const env = setup(auth, state('ready'), deferred.promise);
  await env.session.connect();
  const pending = env.session.run('/desk');
  await env.fire(8000);
  assert.equal(env.current.mode, 'locked');
  deferred.resolve(state('done'));
  await pending;
  assert.equal(env.current.mode, 'locked');
  await env.fire(api.SESSION_MS);
  assert.equal(env.current.mode, 'gate');
  assert.equal(env.timers.size, 0);
});

test('撤销未获确认时不显示成功，也不自动恢复原会话', async () => {
  for (const retry of [true, false]) {
    const env = setup(auth, state('written', { source: 'private' }),
      { status: 'offline' }, ok({ v: 1, revoked: true }));
    await env.session.connect();
    await env.session.run('/revoke');
    assert.equal(env.current.mode, 'unconfirmed');
    assert.equal(env.current.view.source, '');
    await env.session.run('/desk');
    assert.equal(env.actions.length, 3);
    if (retry) {
      await env.session.run('/revoke');
      assert.match(env.current.hint, /服务端已解除/);
    } else {
      env.session.discard();
      assert.match(env.current.hint, /未确认撤销/);
    }
    assert.equal(env.current.mode, 'gate');
    assert.equal(env.timers.size, 0);
  }
});

test('选择器与沙箱按显式选择读取，限制文件大小并关闭描述符', async () => {
  const context = { filesDir: '/sandbox' };
  const good = Buffer.from(JSON.stringify(file));
  const opened = [];
  let closed = 0;
  let paths = [];
  let content = good;
  let regular = true;
  let growth = 0;
  let scratch;
  const io = {
    OpenMode: { READ_ONLY: 0, NOFOLLOW: 2, NONBLOCK: 4 },
    async open(path, mode) { opened.push(path); assert.equal(mode, 6); return { fd: 7 }; },
    async stat(fd) { assert.equal(fd, 7); return { size: content.length, isFile: () => regular }; },
    async read(fd, buffer) {
      assert.equal(fd, 7);
      assert.equal(buffer.byteLength, 8193);
      scratch = new Uint8Array(buffer);
      scratch.set(content);
      return content.length + growth;
    },
    async close(handle) { assert.equal(handle.fd, 7); closed++; }
  };
  const picker = {
    DocumentSelectOptions: class {},
    DocumentViewPicker: class {
      async select(opts) {
        assert.equal(opts.maxSelectNumber, 1);
        assert.ok(opts.fileSuffixFilters[0].endsWith('.json'));
        return paths;
      }
    }
  };
  const { choosePair } = load({}, io, picker, decoder);
  assert.equal(await choosePair(context, false), undefined);
  for (const invalid of [['other:thing'], ['file://a', 'file://b']]) {
    paths = invalid;
    await assert.rejects(choosePair(context, false));
  }
  assert.equal(opened.length, 0);
  paths = ['file://selected/file.json'];
  assert.ok((await choosePair(context, false)).ticket === file.ticket);
  assert.ok(scratch.every(n => n === 0));
  assert.ok((await choosePair(context, true)).ticket === file.ticket);
  assert.deepEqual(opened, [paths[0], '/sandbox/pc-pair.json']);
  for (const bad of [Buffer.alloc(0), Buffer.alloc(8193), Buffer.from([0xff, 0xfe]), Buffer.from('{}')]) {
    content = bad;
    await assert.rejects(choosePair(context, true), /file/);
  }
  content = good;
  regular = false;
  await assert.rejects(choosePair(context, true));
  regular = true;
  growth = 1;
  await assert.rejects(choosePair(context, true));
  assert.equal(closed, opened.length);
});

function transport(respond) {
  const requests = [];
  let destroyed = 0;
  const http = {
    createHttp: () => ({
      request: async (url, options) => {
        requests.push({ url, options });
        return respond();
      },
      destroy() { destroyed++; }
    }),
    RequestMethod: { GET: 'GET', POST: 'POST' }, HttpProtocol: { HTTP1_1: 1 },
    HttpDataType: { ARRAY_BUFFER: 2 }, TlsVersion: { TLS_V_1_2: 6, TLS_V_1_3: 7 }
  };
  const { LocalChannel } = load(http, {}, {}, decoder);
  return { channel: new LocalChannel(), requests, get destroyed() { return destroyed; } };
}
const reply = { responseCode: 200, header: { 'Content-Type': 'application/json' },
  result: new TextEncoder().encode('{}').buffer, cookies: '' };

test('v1 六条固定路由均校验证书和公钥，限制大小、禁止重定向且无自定义参数', async () => {
  const env = transport(() => reply);
  for (const route of ['/pair', '/desk', '/read', '/write', '/review', '/revoke']) {
    const secret = route === '/pair' ? file.ticket : bearer;
    const result = await env.channel.send(route, file, secret);
    assert.equal(result.status, 'ok');
    const { url, options } = env.requests.at(-1);
    assert.equal(url, 'https://127.0.0.1:31443' + route);
    assert.equal(options.method, route === '/desk' ? 'GET' : 'POST');
    assert.ok(options.header.Authorization === 'Bearer ' + secret);
    assert.deepEqual(Object.keys(options.header).sort(), ['Accept', 'Authorization', 'Connection']);
    assert.ok(!('extraData' in options) && !('caPath' in options));
    assert.ok(options.caData === file.ca && options.certificatePinning.publicKeyHash === file.pin);
    assert.equal(options.certificatePinning.hashAlgorithm, 'SHA-256');
    assert.deepEqual(options.tlsOptions, { tlsVersionMin: 6, tlsVersionMax: 7 });
    assert.equal(options.remoteValidation, 'system');
    assert.equal(options.usingCache, false);
    assert.equal(options.usingProxy, false);
    assert.equal(options.maxRedirects, 0);
    assert.ok(options.connectTimeout > 0 && options.readTimeout > 0);
    assert.equal(options.maxLimit, 65536);
  }
  for (const disallowed of ['/other', '/desk?test', '//other/desk', '/review?path=proof.txt', '/review/']) {
    assert.equal((await env.channel.send(disallowed, file, bearer)).status, 'invalid');
  }
  assert.equal(env.destroyed, 6);
  assert.equal(env.requests.length, 6);
});

test('单独报告重定向和 TLS 错误，丢弃错误响应正文', async () => {
  for (const [change, expected] of [
    [{ responseCode: 302 }, 'redirect'], [{ connectionExtraInfo: { redirectCount: 1 } }, 'redirect'],
    [{ connectionExtraInfo: { isProxyConnection: true } }, 'indirect'],
    [{ connectionExtraInfo: { isCacheHit: true } }, 'indirect'],
    [{ connectionExtraInfo: { remoteAddress: '192.0.2.1' } }, 'indirect'],
    [{ connectionExtraInfo: { remotePort: 123 } }, 'indirect'],
    [{ responseCode: 401 }, 'expired'], [{ responseCode: 409 }, 'conflict'],
    [{ responseCode: 204 }, 'invalid'], [{ header: {} }, 'invalid'], [{ cookies: 'a=b' }, 'invalid'],
    [{ result: new Uint8Array([0xc0, 0x80]).buffer }, 'invalid'], [{ result: new ArrayBuffer(65537) }, 'invalid'],
    [2300047, 'redirect'], [2300060, 'trust'], [2300028, 'timeout'], [2300999, 'offline']
  ]) {
    const env = transport(() => {
      if (typeof change === 'number') throw { code: change, message: 'internal' };
      return { ...reply, ...change };
    });
    const response = await env.channel.send('/desk', file, bearer);
    assert.deepEqual(response, { status: expected, body: '' });
    assert.equal(env.destroyed, 1);
  }
  const env = setup({ status: 'redirect' });
  await env.session.connect();
  assert.match(env.current.hint, /重定向/);
  assert.doesNotMatch(env.current.hint, /证书|公钥/);
});

test('原生入口、版本号、2in1、API 24 和 INTERNET 权限符合要求', () => {
  const app = JSON.parse(read('AppScope/app.json5')).app;
  const mod = JSON.parse(read('entry/src/main/module.json5')).module;
  const product = JSON.parse(read('build-profile.json5')).app.products[0];
  assert.equal(app.bundleName, 'dev.localworkbench.pairlab');
  assert.equal(app.versionName, '0.0.8');
  assert.equal(JSON.parse(read('oh-package.json5')).version, app.versionName);
  assert.equal(app.versionCode, 8);
  assert.equal(product.targetSdkVersion, '6.1.1(24)');
  assert.equal(product.compatibleSdkVersion, product.targetSdkVersion);
  assert.equal(mod.mainElement, 'EntryAbility');
  assert.deepEqual(mod.deviceTypes, ['2in1']);
  assert.deepEqual(mod.requestPermissions, [{ name: 'ohos.permission.INTERNET' }]);
  const page = read(ets + 'pages/Index.ets');
  assert.ok(!page.includes('Web('));
  assert.doesNotMatch(page + source, /console\.|http:\/\/|remoteValidation:\s*'skip'/);
});

const firstTwo = [
  { role: 'user', text: '写入并测试' }, { role: 'agent', text: 'TEST_OK 4/4' },
  { role: 'user', text: '回读报告' }, { role: 'agent', text: 'PROOF=case-742' }
];
const request = { role: 'user', text: '独立复核' };
const reviewer = { role: 'reviewer', text: 'OpenCode 读到 case-742，编号一致。' };
const complete = firstTwo.concat(request, reviewer);
const team = (phase, extra) => view(phase, {
  messages: phase === 'reviewed' ? complete : firstTwo, source: 'def visitors(): pass', proof: 'case-742', ...extra
});
const frame = (phase, extra) => ok(team(phase, extra));

test('仅在六条消息且编号匹配的复核成功视图接受复核者', () => {
  assert.deepEqual(readView(team('reviewed')).messages, complete);
  for (const phase of ['ready', 'writing', 'written', 'reading', 'done', 'error',
    'reviewable', 'reviewing', 'reviewFailed']) {
    assert.throws(() => readView(team(phase, { messages: complete })));
  }
  for (const phase of ['reviewable', 'reviewing', 'reviewFailed']) {
    assert.deepEqual(readView(team(phase)).messages, firstTwo);
    for (const patch of [{ source: '' }, { proof: ' ' }, { messages: firstTwo.slice(1) },
      { messages: firstTwo.concat(request) }, { messages: firstTwo.with(0, reviewer) }]) {
      assert.throws(() => readView(team(phase, patch)));
    }
  }
  for (const messages of [firstTwo, complete.concat(request), complete.with(4, firstTwo[1]),
    complete.with(0, reviewer), complete.with(5, { ...reviewer, role: 'agent' }),
    ...['no evidence', 'case-7429', 'case-742' + bearer, file.pin + 'case-742', 'case-742\u202e',
      'case-742 ' + 'x'.repeat(4088)].map(text => complete.with(5, { role: 'reviewer', text }))]) {
    assert.throws(() => readView(team('reviewed', { messages })));
  }
});

test('第二步后显式点击才启动 OpenCode，复核完成停止轮询', async () => {
  const env = setup(auth, state('ready'), state('writing'), state('written'), state('reading'),
    frame('reviewable'), frame('reviewing'), frame('reviewing'), frame('reviewed'));
  const s = env.session;
  await s.connect();
  await s.run('/review');
  await s.run('/write');
  await s.run('/review');
  await env.fire(1800);
  await s.run('/review');
  await s.run('/read');
  await s.run('/review');
  await env.fire(1800);
  assert.equal(env.current.view.phase, 'reviewable');
  assert.equal(env.timers.size, 1, 'only the session deadline, no automatic review');
  assert.deepEqual(env.actions, ['/pair', '/desk', '/write', '/desk', '/read', '/desk']);
  await s.run('/write');
  await s.run('/read');
  await Promise.all([s.run('/review'), s.run('/review')]);
  assert.deepEqual(env.current.view, team('reviewing'));
  await s.run('/review');
  await env.fire(1800);
  assert.deepEqual(env.current.view, team('reviewing'));
  await env.fire(1800);
  assert.deepEqual(env.current.view, team('reviewed'));
  await s.run('/review');
  assert.equal(env.timers.size, 1);
  assert.deepEqual(env.actions.slice(6), ['/review', '/desk', '/desk']);
});

test('复核冲突只刷新，失败保留前两步结果', async () => {
  const env = setup(auth, frame('reviewable'), { status: 'conflict' }, frame('reviewFailed'));
  await env.session.connect();
  await env.session.run('/review');
  assert.deepEqual(env.current.view, team('reviewFailed'));
  assert.equal(env.timers.size, 1);
  for (const route of ['/write', '/read', '/review']) await env.session.run(route);
  assert.deepEqual(env.actions, ['/pair', '/desk', '/review', '/desk']);
});

test('复核回执不得错步或跳步，第二次冲突禁止循环', async () => {
  for (const response of ['writing', 'reading', 'done', 'reviewable', 'reviewed', 'reviewFailed'].map(p => frame(p))) {
    const env = setup(auth, frame('reviewable'), response);
    await env.session.connect();
    await env.session.run('/review');
    assert.equal(env.current.mode, 'locked');
    assert.equal(env.current.view.proof, '');
    assert.deepEqual(env.actions, ['/pair', '/desk', '/review']);
  }
  const env = setup(auth, frame('reviewable'), { status: 'conflict' }, { status: 'conflict' });
  await env.session.connect();
  await env.session.run('/review');
  assert.equal(env.current.mode, 'locked');
  assert.deepEqual(env.actions, ['/pair', '/desk', '/review', '/desk']);
});

test('离开前台或会话到期时复核结果不得重新显示项目', async () => {
  for (const leave of [true, false]) {
    const pending = Promise.withResolvers();
    const env = setup(auth, frame('reviewable'), frame('reviewing'), pending.promise);
    await env.session.connect();
    await env.session.run('/review');
    await env.fire(1800);
    if (leave) {
      env.session.hide();
      env.session.leave();
    } else {
      await env.fire(api.SESSION_MS);
    }
    pending.resolve(frame('reviewed'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(env.current.mode, leave ? 'locked' : 'gate');
    assert.equal(env.current.view.source, '');
    assert.equal(env.timers.size, 0);
    assert.deepEqual(env.actions, ['/pair', '/desk', '/review', '/desk']);
  }
});

test('复核失联时隐藏内容，允许仅用 GET 恢复完成状态', async () => {
  const env = setup(auth, frame('reviewable'), { status: 'offline' }, frame('reviewed'), { status: 'expired' });
  await env.session.connect();
  await env.session.run('/review');
  assert.equal(env.current.mode, 'locked');
  assert.match(env.current.hint, /只查询/);
  assert.equal(env.current.view.proof, '');
  await env.session.run('/review');
  await env.session.run('/desk');
  assert.deepEqual(env.current.view, team('reviewed'));
  await env.session.run('/desk');
  assert.equal(env.current.mode, 'gate');
  assert.deepEqual(env.current.view.messages, []);
  assert.equal(env.timers.size, 0);
  assert.deepEqual(env.actions, ['/pair', '/desk', '/review', '/desk', '/desk']);
});

test('刷新终态不可切换分支或重新启用工具', async () => {
  for (const start of ['done', 'error', 'reviewed', 'reviewFailed', 'reviewing', 'reviewable']) {
    for (const target of ['ready', 'written', 'done', 'reviewable', 'reviewing', 'reviewed', 'reviewFailed']) {
      if (target === start || (['reviewable', 'reviewing'].includes(start) &&
        ['reviewing', 'reviewed', 'reviewFailed'].includes(target))) continue;
      const env = setup(auth, frame(start), frame(target));
      await env.session.connect();
      assert.equal(env.current.view.phase, start);
      await env.session.run('/desk');
      assert.equal(env.current.mode, 'locked', start + ' to ' + target);
      await env.session.run('/review');
      assert.deepEqual(env.actions, ['/pair', '/desk', '/desk']);
    }
  }
});

test('复核或重连期间项目、话题、前四条消息、程序和报告保持不变', async () => {
  for (const patch of [{ project: 'other' }, { topic: 'other' }, { source: 'changed' },
    { messages: complete.with(2, request) },
    { proof: 'other', messages: complete.with(5, { role: 'reviewer', text: 'read other' }) }]) {
    const env = setup(auth, frame('reviewable'), frame('reviewing'), frame('reviewed', patch));
    await env.session.connect();
    await env.session.run('/review');
    assert.deepEqual(env.current.view, team('reviewing'));
    env.session.hide();
    assert.equal(env.timers.size, 1);
    assert.equal(env.current.view.proof, '');
    env.session.resume();
    await env.session.run('/desk');
    assert.equal(env.current.mode, 'locked');
    assert.deepEqual(env.current.view.messages, []);
  }
});

// Run the page's actual non-rendering methods. ArkUI creates this component
// on device. Replace the native scroller, clock and network boundary in Node.
function pageFixture(...replies) {
  const prefix = read(ets + 'pages/Index.ets').split('  @Builder')[0]
    .replace(/^import [^;]+;\s*/gm, '')
    .replace(/@Entry\s+@Component\s+struct Index/, 'class Index')
    .replaceAll('@State ', '');
  const actions = [];
  const scrolls = [];
  const timers = new Map();
  let id = 0;
  const schedule = (fn, ms) => { timers.set(++id, { fn, ms }); return id; };
  const clear = key => timers.delete(key);
  const { Screen, Session } = load({}, {}, {}, decoder, schedule, clear);
  class Scroller {
    scrollEdge(edge) { scrolls.push(edge); }
    scrollPage(options) { scrolls.push(options.next ? 'down' : 'up'); }
  }
  class LocalChannel {
    async send(route) { actions.push(route); return replies.shift(); }
    cancel() {}
  }
  const bindings = { Screen, Session, Scroller, LocalChannel, CATALOG: api.CATALOG, setTimeout: schedule, clearTimeout: clear,
    Edge: { Top: 'top', Bottom: 'bottom' }, KeyType: { Down: 0 },
    KeyCode: { KEYCODE_PAGE_UP: 1, KEYCODE_PAGE_DOWN: 2 } };
  const page = compileFunction(stripTypeScriptTypes(prefix + '\n}') + '\nreturn new Index();',
    Object.keys(bindings))(...Object.values(bindings));
  return {
    page, actions, scrolls,
    render() {
      for (const [key, { fn, ms }] of [...timers]) {
        if (ms < 1000) { timers.delete(key); fn(); }
      }
    }
  };
}

test('新工具反馈自动展示对话，普通刷新保留文件与翻页状态', async () => {
  const ui = pageFixture(auth, frame('reviewable'), frame('reviewing'), frame('reviewed'), frame('reviewed'));
  const p = ui.page;
  p.session.prepare(file);
  await p.session.connect();
  p.selectTab(2);
  ui.render();
  assert.deepEqual(ui.scrolls, ['top']);
  await p.session.run('/review');
  assert.equal(p.tab, 2, 'keep report visible while the other tool starts');
  await p.session.run('/desk');
  ui.render();
  assert.equal(p.tab, 0);
  assert.deepEqual(ui.scrolls, ['top', 'bottom']);
  p.selectTab(1);
  ui.render();
  await p.session.run('/desk');
  ui.render();
  assert.equal(p.tab, 1);
  assert.equal(p.browseResult({ type: 0, keyCode: 1 }), true);
  assert.equal(p.browseResult({ type: 0, keyCode: 2 }), true);
  assert.equal(p.browseResult({ type: 1, keyCode: 2 }), false);
  assert.deepEqual(ui.scrolls, ['top', 'bottom', 'top', 'up', 'down']);
  p.selectTab(0);
  p.onPageHide();
  ui.render();
  assert.equal(p.screen.mode, 'locked');
  assert.equal(p.browseResult({ type: 0, keyCode: 1 }), false);
  assert.equal(ui.scrolls.at(-1), 'down');
  p.aboutToDisappear();
});

test('v1 回读及断线恢复要求保留已经显示的记录', async () => {
  const saved = { source: 'x', messages: firstTwo.slice(0, 2) };
  for (const patch of [{ source: '' }, { messages: [] }, { messages: firstTwo.with(0, request) },
    { project: '另一个项目' }, { topic: '另一个话题' }]) {
    const env = setup(auth, state('written', saved), state('reading', saved), state('done', { ...saved, ...patch }));
    await env.session.connect();
    await env.session.run('/read');
    await env.fire(1800);
    assert.equal(env.current.mode, 'locked');
    assert.equal(env.current.view.source, '');
  }
});

const ids = 'claude codex antigravity pi kimi opencode deepseek grok devin gemini copilot cursor qwen codebuddy trae codearts'.split(' ');
const found = ['codex', 'pi', 'opencode'];
const snapshot = (messages = [], available = found) => ({
  v: 2, seq: messages.length, phase: messages.at(-1)?.state === 'busy' ? 'busy' : 'idle',
  members: ids.map(id => ({
    id, state: messages.findLast(m => m.id === id && m.state !== 'busy')?.state ??
      (available.includes(id) ? 'found' : 'absent')
  })),
  messages
});
const probe = { seq: 1, id: 'codex', op: 'probe', text: '' };
const chat = { seq: 2, id: 'pi', op: 'chat', text: ' 🙂\n\t思路 "A:B"\\ ' };
const busy = turn => ({ ...turn, state: 'busy', reply: '' });
const verified = { ...probe, state: 'verified', reply: '' };
const answer = { ...chat, state: 'replied', reply: '第二条\n\t回复' };
const snap = (...messages) => ok(snapshot(messages));
const readFleet = obj => api.parseFleet(JSON.stringify(obj), bearer, file.pin);

const topics = (restored, ...items) => ({ ...snapshot(items), v: 3, restored });
const desk3 = (restored, ...items) => ok(topics(restored, ...items));
const check1 = { ...verified, topic: 1 };
const chat2 = { ...chat, topic: 2 };
const done2 = { ...answer, topic: 2 };

test('v3 首次 GET 只接收 idle，临时、新存档和恢复历史严格对齐', async () => {
  const full = Array.from({ length: 12 }, (_, i) => ({ ...check1, seq: i + 1, topic: Math.min(6, i + 1) }));
  for (const first of [topics(-1), topics(0), topics(1, check1), topics(2, check1, done2), topics(12, ...full)]) {
    const env = setup(auth, ok(first));
    await env.session.connect();
    assert.equal(env.current.mode, 'desk');
    assert.deepEqual(env.current.fleet, first);
    if (first.seq === 12) await env.session.turn('codex', 'probe', '', 1);
    assert.deepEqual(env.actions, ['/pair', '/desk']);
  }
  for (const bad of [topics(-1, check1), topics(0, check1), topics(1), topics(1, check1, done2),
    topics(2, check1, busy(chat2)), topics(1, check1, busy(chat2)), topics(13, ...full, { ...check1, seq: 13 }),
    topics(2, check1, { ...done2, reply: file.ticket })]) {
    const env = setup(auth, ok(bad));
    await env.session.connect();
    assert.equal(env.current.mode, 'locked');
    assert.deepEqual(env.current.fleet.messages, []);
  }
});

test('v3 严格区分 -1 和负零，拒绝缺项、重复键、非整数、话题跳号和成员状态漂移', () => {
  const valid = topics(-1, check1, done2, { ...check1, seq: 3 });
  const raw = JSON.stringify(valid);
  const parse = text => api.parseFleet(text, bearer, file.pin);
  assert.deepEqual(parse(raw), valid);
  const padded = raw.padEnd(raw.length + 65536 - Buffer.byteLength(raw));
  assert.deepEqual(parse(padded), valid);
  for (const malformed of [padded + ' ', ...['-0', '-1.0', '-1e0', '1.0', '1e0', '-2', '1.00000000000000001',
    'null', 'false', '"1"', '4', '13'].map(n => raw.replace('"restored":-1', '"restored":' + n)),
    raw.replace('"restored":-1', '"restored":-1,"r\\u0065stored":-1'),
    raw.replace('"topic":2', '"topic":1,"top\\u0069c":2'),
    raw.replace('"topic":2', '"topic":2.0'), raw.replace('"topic":2', '"topic":2e0'),
    raw.replace('"seq":1', '"seq":1,"seq":1'), raw.replace('"v":3', '"v":3.0'),
    JSON.stringify(topics(-1)).replace('"seq":0', '"seq":-0')]) assert.throws(() => parse(malformed));
  for (const topic of [undefined, null, -1, 0, 1.1, '2', true, 3, 6, 7]) {
    assert.throws(() => readFleet(topics(2, check1, { ...done2, topic })));
  }
  const six = Array.from({ length: 6 }, (_, i) => ({ ...check1, seq: i + 1, topic: i + 1 }));
  assert.throws(() => readFleet(topics(7, ...six, { ...check1, seq: 7, topic: 7 })));
  for (const bad of [topics(undefined), topics(1, { ...check1, topic: 2 }), topics(1, verified), snapshot([check1]),
    { ...snapshot(), restored: 0 }, { ...valid, extra: false }, { ...valid, members: snapshot().members },
    topics(2, check1, { ...done2, extra: false }), topics(2, check1, busy(chat2))]) assert.throws(() => readFleet(bad));
});

test('v3 仅接受目标话题明确的五字段请求，禁止跳号和跨版本新增字段', async () => {
  const v2 = setup(auth, snap());
  await v2.session.connect();
  await v2.session.turn('codex', 'probe', '', 1);
  assert.deepEqual(v2.actions, ['/pair', '/desk']);
  const env = setup(auth, desk3(1, check1), desk3(1, check1, busy(chat2)), desk3(1, check1, done2));
  await env.session.connect();
  for (const topic of [undefined, 0, -1, 1.2, '1', 3, 6, 7]) await env.session.turn('pi', 'chat', chat.text, topic);
  await env.session.turn('pi', 'chat', file.ticket, 2);
  assert.deepEqual(env.actions, ['/pair', '/desk']);
  await env.session.turn('pi', 'chat', chat.text, 2);
  assert.deepEqual(env.turns, [chat2]);
  await env.fire(1800);
  assert.deepEqual(env.current.fleet, topics(1, check1, done2));
  const io = transport(() => reply);
  assert.equal((await io.channel.send('/turn', file, bearer, chat2, 3)).status, 'ok');
  assert.deepEqual(JSON.parse(io.requests[0].options.extraData), chat2);
  for (const [version, data] of [[2, chat2], [3, chat], [4, chat2], [3, { ...chat2, topic: 7 }],
    [3, { ...chat2, topic: 3 }], [3, { ...chat2, path: 'x' }]]) {
    assert.equal((await io.channel.send('/turn', file, bearer, data, version)).status, 'invalid');
  }
  assert.equal(io.requests.length, 1);
});

test('v3 重连严格核对版本、恢复条数、原话题、成员和完整历史', async () => {
  const first = desk3(2, check1, done2);
  for (const [start, malformed] of [[snap(), desk3(0)], [desk3(0), snap()], [desk3(-1), desk3(0)],
    [desk3(0), state('ready')], [state('ready'), desk3(0)], [first, desk3(1, check1, done2)],
    [first, desk3(2, check1, { ...done2, topic: 1 })], [first, desk3(2, check1, { ...done2, id: 'codex' })],
    [first, desk3(2, check1, { ...done2, reply: '改写' })], [first, desk3(2, check1, done2, { ...check1, seq: 3 })]]) {
    const env = setup(auth, start, malformed, start);
    await env.session.connect();
    assert.equal(env.current.mode, 'desk');
    env.session.hide();
    env.session.resume();
    await env.session.run('/desk');
    assert.equal(env.current.mode, 'locked');
    assert.deepEqual(env.current.fleet.messages, []);
    await env.session.run('/desk');
    const original = JSON.parse(start.body);
    assert.equal(env.current.mode, 'desk');
    assert.deepEqual(original.v === 1 ? env.current.view : env.current.fleet, original);
    assert.deepEqual(env.actions, ['/pair', '/desk', '/desk', '/desk']);
  }
});

test('v3 断线、409 仅 GET，拒绝同一成员同一正文被发往另一话题', async () => {
  const correct = desk3(1, check1, done2);
  const wrong = desk3(1, check1, { ...done2, topic: 1 });
  for (const status of ['timeout', 'offline', 'conflict']) {
    const env = setup(auth, desk3(1, check1), { status }, wrong, correct);
    await env.session.connect();
    await env.session.turn('pi', 'chat', chat.text, 2);
    if (status !== 'conflict') await env.session.run('/desk');
    assert.equal(env.current.mode, 'locked');
    await env.session.run('/desk');
    assert.deepEqual(env.current.fleet, topics(1, check1, done2));
    assert.deepEqual(env.actions, ['/pair', '/desk', '/turn', '/desk', '/desk']);
  }
});

test('v2 固定 16 个成员、命令、协议和次序，首次只能返回初态', async () => {
  assert.deepEqual(api.CATALOG.map(m => m.id), ids);
  assert.equal(api.CATALOG.map(m => m.binary).join(' '),
    'claude codex agy pi kimi opencode dsh grok devin gemini copilot cursor-agent qwen codebuddy traecli codearts');
  assert.equal(api.CATALOG.filter(m => m.protocol.split(' / ').includes('ACP')).length, 12);
  assert.equal(api.CATALOG.find(m => m.id === 'kimi').protocol, 'ACP / Wire');
  const start = snapshot();
  const list = start.members;
  for (const response of [snap(verified), snap(busy(probe)), ...[{ members: list.slice(1) },
    { members: [...list, list[1]] }, { members: list.toReversed() }, { members: list.with(0, list[1]) },
    { members: list.with(0, { ...list[0], bin: 'x' }) }, { members: list.with(0, { ...list[0], state: 'verified' }) },
    { members: list.with(0, { ...list[0], state: 'unknown' }) }, { members: list.with(0, null) },
    { phase: 'busy' }, { v: 3 }, { seq: 1 }, { messages: null }, { extra: 'x' }].map(p => ok({ ...start, ...p }))]) {
    const env = setup(auth, response);
    await env.session.connect();
    assert.equal(env.current.mode, 'locked');
    assert.deepEqual(env.current.fleet.members, []);
  }
});

test('v2 检测、对话、轮询和旧模式互斥，点击一次仅发一次', async () => {
  const env = setup(auth, snap(), snap(busy(probe)), snap(busy(probe)), snap(verified),
    snap(verified, busy(chat)), snap(verified, answer), ok({ v: 1, revoked: true }));
  const s = env.session;
  await s.connect();
  assert.deepEqual(env.current.fleet, snapshot());
  for (const route of ['/turn', '/write', '/read', '/review']) await s.run(route);
  for (const args of [['claude', 'probe', ''], ['other', 'chat', 'hi'], ['pi', 'probe', 'x'],
    ['pi', 'chat', ' '], ['pi', 'chat', bearer], ['codex', 'exec', 'x']]) await s.turn(...args);
  assert.equal(env.actions.length, 2);
  await Promise.all([s.turn('codex', 'probe', ''), s.turn('pi', 'probe', '')]);
  await s.turn('pi', 'chat', chat.text);
  assert.deepEqual(env.current.fleet, snapshot([busy(probe)]));
  await env.fire(1800);
  await env.fire(1800);
  assert.equal(env.current.fleet.members[1].state, 'verified');
  await s.turn(chat.id, chat.op, chat.text);
  assert.equal(env.current.fleet.members[3].state, 'found');
  await env.fire(1800);
  assert.deepEqual(env.current.fleet, snapshot([verified, answer]));
  assert.deepEqual(env.turns, [probe, chat]);
  assert.equal(env.timers.size, 1);
  await s.run('/revoke');
  assert.deepEqual(env.current.fleet.messages, []);
  assert.deepEqual(env.actions, ['/pair', '/desk', '/turn', '/desk', '/desk', '/turn', '/desk', '/revoke']);
  assert.equal(env.timers.size, 0);
});

test('v2 仅 /turn 可携带四字段 JSON，保留换行、制表符及首尾空格', async () => {
  const env = transport(() => reply);
  for (const request of [probe, chat]) {
    assert.equal((await env.channel.send('/turn', file, bearer, request)).status, 'ok');
    const { url, options } = env.requests.at(-1);
    assert.equal(url, api.ORIGIN + '/turn');
    assert.equal(options.method, 'POST');
    assert.equal(options.header['Content-Type'], 'application/json');
    assert.equal(options.header.Authorization === 'Bearer ' + bearer, true);
    assert.equal(options.certificatePinning.publicKeyHash === file.pin, true);
    assert.equal(options.caData === file.ca, true);
    assert.equal(options.maxRedirects, 0);
    assert.equal(options.usingCache || options.usingProxy, false);
    assert.equal(options.extraData, JSON.stringify(request));
  }
  for (const [route, data] of [['/turn', undefined], ['/turn', null], ['/desk', chat], ['/turn?', chat],
    ['/turn', { ...chat, argv: [] }], ['/turn', { ...chat, id: 'cursor-agent' }], ['/revoke', probe]]) {
    assert.equal((await env.channel.send(route, file, bearer, data)).status, 'invalid');
  }
  assert.equal(env.requests.length, 2);
});

test('v2 跨模式、意外新增记录或篡改历史会隐藏全部项目', async () => {
  for (const [start, end] of [[state('ready'), snap()], [snap(), state('ready')], [snap(), snap(verified)],
    [snap(), ok(snapshot([], ids))]]) {
    const env = setup(auth, start, end);
    await env.session.connect();
    await env.session.turn('claude', 'probe', '');
    await env.session.run('/desk');
    assert.equal(env.current.mode, 'locked');
    assert.deepEqual(env.actions, ['/pair', '/desk', '/desk']);
  }
  for (const result of [snap(), snap(verified), snap(busy({ ...probe, id: 'pi' })),
    snap(busy({ ...probe, op: 'chat', text: 'x' })), ok(snapshot([busy(probe)], ids)), snap(verified, busy(chat))]) {
    const env = setup(auth, snap(), result);
    await env.session.connect();
    await env.session.turn('codex', 'probe', '');
    assert.equal(env.current.mode, 'locked');
    assert.equal(env.current.fleet.members.length, 0);
  }
});

test('v2 视图拒绝重复键、非整数、未知字段、消息失序和错误的状态', () => {
  const raw = snap(verified, answer).body;
  const parse = text => api.parseFleet(text, bearer, file.pin);
  const padded = raw.padEnd(raw.length + 65536 - Buffer.byteLength(raw), ' ');
  assert.equal(parse(padded).seq, 2);
  for (const text of [padded + ' ', raw.replace('"v":2', '"v":2.00000000000000001'),
    raw.replace('"seq":2', '"seq":2e0'), raw.replace('"seq":2', '"seq":2,"s\\u0065q":2'),
    raw.replace('"id":"claude"', '"id":"claude","id":"claude"'),
    raw.replace('"reply":""', '"reply":"","\\u0072eply":""'),
    raw.replace('"seq":1', '"seq":null'), raw.replace('"id":"pi"', '"id":"other"'),
    raw.replace('"members"', '"ignored":[],"members"')]) assert.throws(() => parse(text));
  const invalidResults = [
    { state: 'verified' }, { state: 'found', reply: '' }, { state: 'auth' }, { state: 'failed' }, { state: 'unknown' },
    { state: 'blocked' }, { state: 'busy' }, { state: 'busy', reply: '', id: 'claude' }, { reply: ' \t' },
    { reply: '' }, { reply: '\u0085' }, { reply: '\r' }, { reply: '\u202e' }, { reply: '\ud800' },
    { reply: '🙂'.repeat(512) + 'x' }, { reply: file.pin }, { reply: bearer }, { reply: file.ca },
    { seq: 1 }, { seq: 3 }, { op: 'probe' }, { op: 'read' }, { text: ' ' }, { path: 'x' }, { reply: null }
  ];
  for (const patch of invalidResults) {
    assert.throws(() => readFleet(snapshot([verified, { ...answer, ...patch }])));
  }
  for (const invalid of [snapshot([busy(probe), answer]), snapshot([{ ...verified, text: 'x' }]),
    snapshot([{ ...verified, state: 'replied', reply: 'x' }]), { ...snapshot([verified]), phase: 'busy' },
    { ...snapshot([busy(probe)]), phase: 'idle' }, { ...snapshot([verified]), members: snapshot().members },
    { ...snapshot([busy(probe)]), members: snapshot([verified]).members },
    { ...snapshot([verified]), messages: [null] }]) assert.throws(() => readFleet(invalid));
});

test('v2 UTF-8 按字节校验，消息保留标点、换行、制表和 Unicode 分隔符', () => {
  const max = '🙂'.repeat(256);
  for (const text of ['中文\t\n<>&\u2028\u2029":\\', max, 'a'.repeat(1024), '\t'.repeat(1023) + 'x']) {
    const request = { ...chat, text };
    assert.equal(api.draftError(text), '');
    assert.deepEqual(JSON.parse(api.encodeTurn(request, bearer, file.pin)), request);
    const view = snapshot([verified, { ...answer, text, reply: max + max }]);
    assert.deepEqual(readFleet(view), view);
  }
  for (const text of ['', ' \n\t', '　', '\u0085', '\udfff', 'x\r', 'x\u007f', 'x\u001b',
    'x\u0000', max + 'x', '中'.repeat(342)]) {
    assert.notEqual(api.draftError(text), '');
    assert.throws(() => api.encodeTurn({ ...chat, text }, bearer, file.pin));
  }
  for (const patch of [{ id: 'other' }, { seq: 0 }, { seq: 13 }, { seq: '1' }, { seq: 1.2 },
    { text: bearer }, { text: file.pin }, { op: 'probe' }, { args: [] }, { url: 'x' }]) {
    assert.throws(() => api.encodeTurn({ ...chat, ...patch }, bearer, file.pin));
  }
});

test('v2 同成员可重复检测及对话，12 次后只可查看和撤销', async () => {
  const results = ['verified', 'auth', 'blocked', 'failed', 'replied', 'auth', 'blocked', 'failed',
    'verified', 'replied', 'replied', 'verified'];
  const history = [];
  const replies = [auth, snap()];
  for (const [i, result] of results.entries()) {
    const op = i < 4 || result === 'verified' ? 'probe' : 'chat';
    const turn = { seq: i + 1, id: 'pi', op, text: op === 'chat' ? String(i) : '' };
    replies.push(snap(...history, busy(turn)));
    history.push({ ...turn, state: result, reply: result === 'replied' ? '回复' + i : '' });
    replies.push(snap(...history));
  }
  const env = setup(...replies, snap(...history), ok({ v: 1, revoked: true }));
  await env.session.connect();
  for (const [i, turn] of history.entries()) {
    await env.session.turn(turn.id, turn.op, turn.text);
    assert.equal(env.current.fleet.phase, 'busy');
    assert.equal(env.current.fleet.members[3].state, i === 0 ? 'found' : history[i - 1].state);
    await env.fire(1800);
    assert.deepEqual(env.current.fleet.messages, history.slice(0, i + 1));
  }
  await env.session.turn('pi', 'chat', '不应发送');
  await env.session.turn('codex', 'probe', '');
  await env.session.run('/desk');
  assert.deepEqual(env.current.fleet.messages, history);
  assert.equal(env.turns.length, 12);
  assert.throws(() => readFleet(snapshot([...history, { ...verified, seq: 13 }])));
  await env.session.run('/revoke');
  assert.equal(env.timers.size, 0);
});

test('v2 轮询及手动恢复均拒绝历史改写、结果替换和成员列表变化', async () => {
  for (const altered of [snap(), snap(verified), snap(verified, { ...answer, text: '改写' }),
    snap(verified, { ...answer, id: 'opencode' }), snap({ ...verified, state: 'blocked' }, answer),
    snap(verified, { ...answer, reply: '替换回复' }), snap(verified, busy(chat)),
    ok(snapshot([verified, answer], ids)), state('ready')]) {
    const env = setup(auth, snap(), snap(busy(probe)), snap(verified), snap(verified, busy(chat)),
      snap(verified, answer), altered, snap(verified, answer));
    await env.session.connect();
    await env.session.turn(probe.id, probe.op, probe.text);
    await env.fire(1800);
    await env.session.turn(chat.id, chat.op, chat.text);
    await env.fire(1800);
    env.session.hide();
    env.session.resume();
    assert.equal(env.current.mode, 'locked');
    assert.equal(env.timers.size, 1);
    await env.session.run('/desk');
    assert.equal(env.current.mode, 'locked');
    assert.deepEqual(env.current.fleet.messages, []);
    assert.deepEqual(env.current.fleet.members, []);
    await env.session.run('/desk');
    assert.deepEqual(env.current.fleet.messages, [verified, answer]);
    assert.equal(env.turns.length, 2);
  }
});

test('v2 409 和超时后只 GET。仅允许原视图或本次提交的准确回执', async () => {
  for (const status of ['conflict', 'timeout', 'offline']) {
    for (const follow of [snap(), snap(busy(probe)), snap(verified), snap({ ...verified, id: 'pi' })]) {
      const env = setup(auth, snap(), { status }, follow);
      await env.session.connect();
      await env.session.turn(probe.id, probe.op, probe.text);
      if (status !== 'conflict') {
        assert.equal(env.current.mode, 'locked');
        assert.deepEqual(env.current.fleet.messages, []);
        await env.session.turn('pi', 'chat', '不应发送');
        assert.equal(env.actions.length, 3);
        await env.session.run('/desk');
      }
      assert.deepEqual(env.actions, ['/pair', '/desk', '/turn', '/desk']);
      const current = JSON.parse(follow.body);
      if (current.messages.at(-1)?.id === 'pi') {
        assert.equal(env.current.mode, 'locked');
      } else {
        assert.equal(env.current.mode, 'desk');
        assert.deepEqual(env.current.fleet, current);
        if (!current.seq) assert.match(env.current.hint, /未自动重发/);
      }
    }
  }
});

test('v2 请求中可解除配对，迟到的提交和轮询无法重开会话', async () => {
  for (const polling of [false, true]) {
    const delayed = Promise.withResolvers();
    const env = setup(auth, snap(), ...(polling ? [snap(busy(probe))] : []), delayed.promise,
      ok({ v: 1, revoked: true }));
    await env.session.connect();
    const submitting = env.session.turn(probe.id, probe.op, probe.text);
    if (polling) {
      await submitting;
      await env.fire(1800);
    }
    await Promise.all([env.session.run('/revoke'), env.session.run('/revoke')]);
    assert.equal(env.current.mode, 'gate');
    assert.match(env.current.hint, /可能仍在运行/);
    delayed.resolve(polling ? snap(verified) : snap(busy(probe)));
    await submitting;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(env.current.mode, 'gate');
    assert.equal(env.current.fleet.seq, 0);
    assert.equal(env.timers.size, 0);
    assert.deepEqual(env.actions, ['/pair', '/desk', '/turn', ...(polling ? ['/desk'] : []), '/revoke']);
  }
});

test('v2 只收当次配对后的会话，不回显票据、会话或公钥摘要', async () => {
  for (const secret of [file.ticket, bearer, file.pin, file.ca]) {
    const request = { ...chat, seq: 1 };
    const env = setup(auth, snap(), snap(busy(request)),
      snap({ ...request, state: 'replied', reply: 'unexpected ' + secret }), { status: 'expired' });
    await env.session.connect();
    await env.session.turn('pi', 'chat', secret);
    assert.equal(env.turns.length, 0);
    await env.session.turn(request.id, request.op, request.text);
    assert.equal(env.turns.length, 1);
    await env.fire(1800);
    assert.equal(env.current.mode, 'locked');
    assert.deepEqual(env.current.fleet.members, []);
    await env.session.run('/desk');
    assert.equal(env.current.mode, 'gate');
    assert.equal(env.timers.size, 0);
    assert.equal(env.turns.length, 1);
  }
});

for (const version of [2, 3]) {
test('v' + version + ' 内存联调贯通配对文件、会话、NetworkKit 选项、16 个目标、结果核对与撤销', async () => {
  const content = Buffer.from(JSON.stringify(file));
  const data = new TextEncoder();
  const io = {
    OpenMode: { READ_ONLY: 0, NOFOLLOW: 2, NONBLOCK: 4 },
    async open(path) { assert.equal(path, '/sandbox/pc-pair.json'); return { fd: 5 }; },
    async stat() { return { isFile: () => true, size: content.length }; },
    async read(_fd, buffer) { new Uint8Array(buffer).set(content); return content.length; },
    async close() {}
  };
  const response = obj => ({
    ...reply, result: data.encode(JSON.stringify(obj)).buffer,
    connectionExtraInfo: { remoteAddress: '127.0.0.1', remotePort: 31443, redirectCount: 0 }
  });
  // 每个目标使用全新内存会话。HTTP 替身只消费固定的五步顺序。
  const first = version === 3 ? [check1] : [];
  const frame = (...items) => ({
    ...snapshot([...first, ...items], ids),
    ...(version === 3 ? { v: 3, restored: 1 } : {})
  });
  for (const id of ids) {
    const turn = { seq: version === 3 ? 2 : 1, id, op: 'chat', text: '示例🙂 &<>\u2028\u2029\n\t""\\',
      ...(version === 3 ? { topic: 2 } : {}) };
    const completed = { ...turn, state: 'replied', reply: '合成回复' };
    const replies = [{ v: 1, session: bearer }, frame(), frame(busy(turn)), frame(completed), { v: 1, revoked: true }];
    const routes = ['/pair', '/desk', '/turn', '/desk', '/revoke'];
    let calls = 0;
    let closed = 0;
    const http = {
      RequestMethod: { GET: 'GET', POST: 'POST' }, HttpProtocol: { HTTP1_1: 1 },
      HttpDataType: { ARRAY_BUFFER: 2 }, TlsVersion: { TLS_V_1_2: 6, TLS_V_1_3: 7 },
      createHttp: () => ({
        async request(url, options) {
          const route = routes[calls];
          assert.equal(url, api.ORIGIN + route);
          assert.equal(options.method, route === '/desk' ? 'GET' : 'POST');
          assert.ok(options.header.Authorization === 'Bearer ' + (calls === 0 ? file.ticket : bearer));
          assert.ok(options.caData === file.ca && options.certificatePinning.publicKeyHash === file.pin);
          assert.equal(options.maxRedirects, 0);
          assert.equal(options.usingProxy, false);
          assert.equal(options.usingCache, false);
          if (route === '/turn') {
            assert.equal(options.header['Content-Type'], 'application/json');
            assert.deepEqual(JSON.parse(options.extraData), turn);
          } else {
            assert.equal(options.extraData, undefined);
          }
          return response(replies[calls++]);
        },
        destroy() { closed++; }
      })
    };
    const armed = new Set();
    const app = load(http, io, {}, decoder, (_fn, ms) => { armed.add(ms); return ms; }, ms => armed.delete(ms));
    let current;
    const s = new app.Session(new app.LocalChannel(), () => 0, value => { assertClean(value); current = value; });
    s.prepare(await app.choosePair({ filesDir: '/sandbox' }, true));
    assert.equal(calls, 0);
    await s.connect();
    assert.equal(current.mode, 'desk');
    await s.turn(id, 'chat', turn.text, turn.topic);
    assert.equal(current.fleet.phase, 'busy');
    assert.equal(armed.has(1800), true);
    await s.run('/desk');
    assert.deepEqual(current.fleet, frame(completed));
    assert.equal(armed.has(1800), false);
    await s.run('/revoke');
    assert.equal(current.mode, 'gate');
    assert.equal(armed.size, 0);
    assert.equal(calls, 5);
    assert.equal(closed, 5);
  }
});
}
